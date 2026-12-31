import { describe, expect, test } from "bun:test";
import { emptyLedger, parseLedgerFromComment } from "../../src/review/ledger";
import { runPublishReview } from "../../src/review/publish-review";
import type { ReviewState } from "../../src/review/state";
import type { Ledger } from "../../src/review/types";
import { computeDisposition } from "../../src/review/verdict";
import {
  defaultConfig,
  defaultGate,
  InMemoryGitHubPort,
  makeLedger,
  makeRawFinding,
  makeState,
  makeStickyBody,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

function structured(findings: unknown[]): string {
  return JSON.stringify({ findings, verifications: [] });
}

function setup(options: {
  state?: ReviewState;
  github?: InMemoryGitHubPort;
  env?: Record<string, string | undefined>;
}) {
  const store = new MemoryStateStore();
  const state = options.state ?? makeState();
  store.state = JSON.parse(JSON.stringify(state)) as ReviewState;
  const github = options.github ?? new InMemoryGitHubPort();
  const env: Record<string, string | undefined> = {
    REVIEW_MODE: state.config.mode,
    STRUCTURED_OUTPUT: structured([makeRawFinding()]),
    REVIEW_RUN_CONCLUSION: "success",
    ...options.env,
  };
  return { store, github, env };
}

function writesNamed(github: InMemoryGitHubPort, method: string) {
  return github.writes.filter((write) => write.method === method);
}

describe("publish review flow", () => {
  test("posts one Important inline review and a sticky comment with the ledger", async () => {
    const { store, github, env } = setup({});
    const result = await runPublishReview({ github, store, env });

    expect(result.outputs.review_verdict).toBe("fail");
    expect(result.outputs.review_round).toBe("1");
    expect(result.outputs.review_important_count).toBe("1");
    expect(result.outputs.review_nit_count).toBe("0");
    expect(result.outputs.review_suppressed_count).toBe("0");
    expect(result.exitCode).toBe(0);
    expect(store.removed).toBe(true);

    const reviews = writesNamed(github, "createPullRequestReview");
    expect(reviews).toHaveLength(1);
    const review = reviews[0]!.args[0];
    expect(review.commitId).toBe("head-sha");
    expect(review.comments).toHaveLength(1);
    expect(review.comments[0].path).toBe("src/app.ts");
    expect(review.comments[0].line).toBe(3);

    const stickyWrites = writesNamed(github, "createIssueComment");
    expect(stickyWrites).toHaveLength(1);
    const body = stickyWrites[0]!.args[1] as string;
    expect(body).toContain("<!-- claude-review-summary:v1 -->");
    const parsed = parseLedgerFromComment(body);
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.ledger.round).toBe(1);
    expect(parsed.ledger.findings).toHaveLength(1);
    expect(parsed.ledger.findings[0]!.status).toBe("open");
    expect(JSON.parse(result.outputs.review_ledger).round).toBe(1);
    expect(result.summary).toContain("`fail`");
  });

  test("enforce mode exits non-zero for open Important findings", async () => {
    const state = makeState({ config: defaultConfig({ mode: "enforce" }) });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("fail");
    expect(result.exitCode).toBe(1);
  });

  test("observe mode exits zero even with open Important findings", async () => {
    const { store, github, env } = setup({});
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("fail");
    expect(result.exitCode).toBe(0);
  });

  test("two Important findings post one batch review with two comments", async () => {
    const { store, github, env } = setup({
      env: {
        STRUCTURED_OUTPUT: structured([
          makeRawFinding(),
          makeRawFinding({
            file: "src/other.ts",
            line_start: 1,
            category: "security",
            evidence: "other file issue",
          }),
        ]),
      },
    });
    // Add the other file to the PR diff index so the second comment has an anchor.
    const state = (await store.read())!;
    state.fullDiffIndex = {
      ...(state.fullDiffIndex ?? { files: {}, changeHash: "" }),
      files: {
        ...(state.fullDiffIndex?.files ?? {}),
        "src/other.ts": {
          status: "modified",
          added: [1],
          removed: [],
          hunks: [{ oldStart: 1, oldCount: 2, newStart: 1, newCount: 3 }],
          newLines: { "1": "export const other = 1;" },
        },
      },
    };
    store.state = state;
    const result = await runPublishReview({ github, store, env });
    const reviews = writesNamed(github, "createPullRequestReview");
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.args[0].comments).toHaveLength(2);
    expect(result.outputs.review_important_count).toBe("2");
  });

  test("post_inline=false creates no review threads and lists findings in the summary", async () => {
    const state = makeState({
      config: defaultConfig({ postInline: false }),
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(writesNamed(github, "createPullRequestReview")).toHaveLength(0);
    const sticky = writesNamed(github, "createIssueComment");
    expect(sticky).toHaveLength(1);
    expect(sticky[0]!.args[1]).toContain("src/app.ts:3");
    expect(result.outputs.review_verdict).toBe("fail");
  });

  test("nits are capped in the summary and never posted inline", async () => {
    const state = makeState({ config: defaultConfig({ maxNits: 1 }) });
    const { store, github, env } = setup({
      state,
      env: {
        STRUCTURED_OUTPUT: structured([
          makeRawFinding({
            severity: "Nit",
            category: "style",
            line_start: 2,
            evidence: "nit one",
          }),
          makeRawFinding({
            severity: "Nit",
            category: "maintainability",
            line_start: 3,
            evidence: "nit two",
          }),
        ]),
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(writesNamed(github, "createPullRequestReview")).toHaveLength(0);
    expect(result.outputs.review_nit_count).toBe("1");
    expect(result.outputs.review_verdict).toBe("pass");
    const sticky = writesNamed(github, "createIssueComment")[0]!
      .args[1] as string;
    expect(sticky).toContain("nit one");
    expect(sticky).not.toContain("nit two");
  });

  test("Pre-existing findings are counted only", async () => {
    const { store, github, env } = setup({
      env: {
        STRUCTURED_OUTPUT: structured([
          makeRawFinding({ severity: "Pre-existing", category: "performance" }),
        ]),
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(writesNamed(github, "createPullRequestReview")).toHaveLength(0);
    expect(result.outputs.review_important_count).toBe("0");
    expect(result.outputs.review_verdict).toBe("pass");
    const sticky = writesNamed(github, "createIssueComment")[0]!
      .args[1] as string;
    expect(sticky).toContain("Pre-existing | 1");
  });

  test("an existing sticky comment is updated in place instead of creating a new one", async () => {
    const github = new InMemoryGitHubPort();
    github.addStickyComment(makeStickyBody(emptyLedger()), 42);
    const { store, env } = setup({
      github,
      state: makeState({ ledgerBefore: emptyLedger() }),
    });
    const result = await runPublishReview({ github, store, env });
    expect(writesNamed(github, "createIssueComment")).toHaveLength(0);
    const updates = writesNamed(github, "updateIssueComment");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args[0]).toBe(42);
    const body = updates[0]!.args[1] as string;
    expect(parseLedgerFromComment(body).ledger.round).toBe(1);
    expect(result.outputs.review_verdict).toBe("fail");
  });

  describe("error handling never treats missing output as zero findings", () => {
    const errorCases: Array<[string, Record<string, string>]> = [
      ["empty structured_output", { STRUCTURED_OUTPUT: "" }],
      ["missing structured_output", { STRUCTURED_OUTPUT: "" }],
      ["malformed JSON", { STRUCTURED_OUTPUT: "{bad json" }],
      [
        "schema mismatch",
        {
          STRUCTURED_OUTPUT: JSON.stringify({
            findings: [{ ...makeRawFinding(), extra: true }],
            verifications: [],
          }),
        },
      ],
      ["run conclusion failure", { REVIEW_RUN_CONCLUSION: "failure" }],
    ];

    for (const [name, envOverrides] of errorCases) {
      test(`marks ${name} as error with exit 1 and zero writes in observe mode`, async () => {
        const { store, github, env } = setup({ env: envOverrides });
        const result = await runPublishReview({ github, store, env });
        expect(result.outputs.review_verdict).toBe("error");
        expect(result.outputs.review_ledger).toBe(
          JSON.stringify(emptyLedger()),
        );
        expect(result.exitCode).toBe(1);
        expect(github.writes).toEqual([]);
        expect(result.summary).toContain("`error`");
      });

      test(`marks ${name} as error with exit 1 in enforce mode`, async () => {
        const state = makeState({
          config: defaultConfig({ mode: "enforce" }),
        });
        const { store, github, env } = setup({ state, env: envOverrides });
        const result = await runPublishReview({ github, store, env });
        expect(result.outputs.review_verdict).toBe("error");
        expect(result.exitCode).toBe(1);
        expect(github.writes).toEqual([]);
      });
    }
  });

  test("missing or non-success run conclusion is an error even if structured output is present", async () => {
    for (const runConclusion of ["", "cancelled"]) {
      const { store, github, env } = setup({
        env: { REVIEW_RUN_CONCLUSION: runConclusion },
      });
      const result = await runPublishReview({ github, store, env });
      expect(result.outputs.review_verdict).toBe("error");
      expect(result.exitCode).toBe(1);
      expect(github.writes).toEqual([]);
      expect(result.summary).toContain(runConclusion || "missing");
    }
  });

  test("undefined run conclusion is an error in both modes even if structured output is present", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const state = makeState({ config: defaultConfig({ mode }) });
      const { store, github, env } = setup({
        state,
        env: { REVIEW_RUN_CONCLUSION: undefined },
      });
      const result = await runPublishReview({ github, store, env });
      expect(result.outputs.review_verdict).toBe("error");
      expect(result.exitCode).toBe(1);
      expect(github.writes).toEqual([]);
      expect(result.summary).toContain("missing");
    }
  });

  test("shouldRun=false skip stays exit 0 even when run conclusion is undefined", async () => {
    const state = makeState({
      gate: defaultGate({ shouldRun: false, reason: "draft" }),
    });
    const { store, github, env } = setup({
      state,
      env: { REVIEW_RUN_CONCLUSION: undefined },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
  });

  test("fatal config error exits 1 even in observe mode with zero writes", async () => {
    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "config-error",
        error: "review_max_rounds must be an integer >= 1",
      }),
      ledgerBefore: makeLedger({ round: 1 }),
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("error");
    expect(result.exitCode).toBe(1);
    expect(github.writes).toEqual([]);
    expect(JSON.parse(result.outputs.review_ledger).round).toBe(1);
    expect(result.summary).toContain("configuration error");
  });

  test("fatal config error exits 1 in enforce mode as well", async () => {
    const state = makeState({
      config: defaultConfig({ mode: "enforce" }),
      gate: defaultGate({
        shouldRun: false,
        reason: "config-error",
        reviewMode: "enforce",
        error: "review_max_nits must be an integer >= 0",
      }),
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(result.exitCode).toBe(1);
    expect(github.writes).toEqual([]);
  });

  test("prepare error state is a runtime error with zero writes", async () => {
    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "error",
        error: "Unable to fetch the pull request diff",
      }),
    });
    const observe = setup({ state });
    const observeResult = await runPublishReview({
      github: observe.github,
      store: observe.store,
      env: observe.env,
    });
    expect(observeResult.outputs.review_verdict).toBe("error");
    expect(observeResult.exitCode).toBe(1);
    expect(observe.github.writes).toEqual([]);

    const enforceState = makeState({
      config: defaultConfig({ mode: "enforce" }),
      gate: defaultGate({
        shouldRun: false,
        reason: "error",
        reviewMode: "enforce",
        error: "diff failed",
      }),
    });
    const enforce = setup({ state: enforceState });
    const enforceResult = await runPublishReview({
      github: enforce.github,
      store: enforce.store,
      env: enforce.env,
    });
    expect(enforceResult.exitCode).toBe(1);
    expect(enforce.github.writes).toEqual([]);
  });

  test("skip states preserve the ledger and make zero writes", async () => {
    const ledger: Ledger = makeLedger({
      round: 2,
      status: "active",
      findings: [
        {
          fingerprint: "b".repeat(64),
          file: "src/app.ts",
          category: "correctness",
          severity: "Important",
          status: "open",
          first_seen_round: 1,
          last_seen_round: 2,
          fix_attempts: 1,
          followup_replies: 0,
          line_start: 3,
        },
      ],
    });
    const state = makeState({
      gate: defaultGate({ shouldRun: false, reason: "draft" }),
      ledgerBefore: ledger,
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.outputs.review_round).toBe("2");
    expect(result.outputs.review_important_count).toBe("1");
    expect(result.outputs.review_ledger).toBe(JSON.stringify(ledger));
    expect(result.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(result.summary).toContain("draft");
  });

  test("stale head skips with zero writes and does not overwrite the ledger", async () => {
    const ledger = makeLedger({ round: 1 });
    const state = makeState({ ledgerBefore: ledger });
    const github = new InMemoryGitHubPort();
    github.pr = { ...github.pr!, headSha: "moved-sha" };
    const { store, env } = setup({ state, github });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.outputs.review_ledger).toBe(JSON.stringify(ledger));
    expect(result.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(result.summary).toContain(
      "Review expired: head moved from head-sha to moved-sha",
    );
  });

  test("a concurrently changed sticky ledger is treated as stale", async () => {
    const state = makeState({ ledgerBefore: emptyLedger() });
    const github = new InMemoryGitHubPort();
    github.addStickyComment(
      makeStickyBody(makeLedger({ round: 3, last_reviewed_head_sha: "other" })),
      42,
    );
    const { store, env } = setup({ state, github });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(result.summary).toContain(
      "sticky Review Ledger changed concurrently",
    );
  });

  test("a missing state is an error and writes nothing", async () => {
    const store = new MemoryStateStore();
    const github = new InMemoryGitHubPort();
    const observe = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: structured([makeRawFinding()]),
      },
    });
    expect(observe.outputs.review_verdict).toBe("error");
    expect(observe.exitCode).toBe(1);
    expect(github.writes).toEqual([]);
    expect(JSON.parse(observe.outputs.review_ledger)).toEqual(emptyLedger());

    const enforceStore = new MemoryStateStore();
    const enforceGithub = new InMemoryGitHubPort();
    const enforce = await runPublishReview({
      github: enforceGithub,
      store: enforceStore,
      env: {
        REVIEW_MODE: "enforce",
        STRUCTURED_OUTPUT: structured([makeRawFinding()]),
      },
    });
    expect(enforce.outputs.review_verdict).toBe("error");
    expect(enforce.exitCode).toBe(1);
    expect(enforceGithub.writes).toEqual([]);
  });

  test("cannot verify head: error with zero writes", async () => {
    const github = new InMemoryGitHubPort({ pr: null });
    const { store, env } = setup({ github });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("error");
    expect(result.exitCode).toBe(1);
    expect(github.writes).toEqual([]);
    expect(result.summary).toContain("Could not verify the pull request head");
  });

  test("duplicate findings report suppressed count and a single inline comment", async () => {
    const { store, github, env } = setup({
      env: {
        STRUCTURED_OUTPUT: structured([makeRawFinding(), makeRawFinding()]),
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_important_count).toBe("1");
    expect(result.outputs.review_suppressed_count).toBe("1");
    expect(
      writesNamed(github, "createPullRequestReview")[0]!.args[0].comments,
    ).toHaveLength(1);
  });

  test("a finding outside the diff stays in the summary without an inline review", async () => {
    const { store, github, env } = setup({
      env: {
        STRUCTURED_OUTPUT: structured([
          makeRawFinding({ line_start: 99, line_end: 99 }),
        ]),
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(writesNamed(github, "createPullRequestReview")).toHaveLength(0);
    expect(result.outputs.review_verdict).toBe("fail");
    const sticky = writesNamed(github, "createIssueComment")[0]!
      .args[1] as string;
    expect(sticky).toContain("src/app.ts:99");
  });
});

describe("verdict and exit code matrix", () => {
  const rows: Array<{
    name: string;
    input: Parameters<typeof computeDisposition>[0];
    verdict: string;
    exit: 0 | 1;
  }> = [
    {
      name: "observe pass",
      input: {
        mode: "observe",
        round: 1,
        importantCount: 0,
        nitCount: 2,
        suppressedCount: 0,
        status: "converged",
        outcome: "review",
      },
      verdict: "pass",
      exit: 0,
    },
    {
      name: "enforce pass",
      input: {
        mode: "enforce",
        round: 1,
        importantCount: 0,
        nitCount: 0,
        suppressedCount: 0,
        status: "converged",
        outcome: "review",
      },
      verdict: "pass",
      exit: 0,
    },
    {
      name: "observe fail",
      input: {
        mode: "observe",
        round: 1,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "review",
      },
      verdict: "fail",
      exit: 0,
    },
    {
      name: "enforce fail",
      input: {
        mode: "enforce",
        round: 1,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "review",
      },
      verdict: "fail",
      exit: 1,
    },
    {
      name: "observe skipped",
      input: {
        mode: "observe",
        round: 1,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "skipped",
      },
      verdict: "skipped",
      exit: 0,
    },
    {
      name: "enforce skipped",
      input: {
        mode: "enforce",
        round: 1,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "skipped",
      },
      verdict: "skipped",
      exit: 0,
    },
    {
      name: "observe error",
      input: {
        mode: "observe",
        round: 1,
        importantCount: 0,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "error",
      },
      verdict: "error",
      exit: 1,
    },
    {
      name: "enforce error",
      input: {
        mode: "enforce",
        round: 1,
        importantCount: 0,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "error",
      },
      verdict: "error",
      exit: 1,
    },
    {
      name: "observe config error",
      input: {
        mode: "observe",
        round: 0,
        importantCount: 0,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "config-error",
      },
      verdict: "error",
      exit: 1,
    },
    {
      name: "enforce config error",
      input: {
        mode: "enforce",
        round: 0,
        importantCount: 0,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        outcome: "config-error",
      },
      verdict: "error",
      exit: 1,
    },
    {
      name: "observe escalated with open Important",
      input: {
        mode: "observe",
        round: 3,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "escalated",
        outcome: "escalated",
      },
      verdict: "escalated",
      exit: 0,
    },
    {
      name: "enforce escalated with open Important",
      input: {
        mode: "enforce",
        round: 3,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "escalated",
        outcome: "escalated",
      },
      verdict: "escalated",
      exit: 1,
    },
    {
      name: "enforce escalated without open Important",
      input: {
        mode: "enforce",
        round: 3,
        importantCount: 0,
        nitCount: 0,
        suppressedCount: 0,
        status: "escalated",
        outcome: "escalated",
      },
      verdict: "escalated",
      exit: 0,
    },
    {
      name: "stale is skipped",
      input: {
        mode: "enforce",
        round: 2,
        importantCount: 1,
        nitCount: 0,
        suppressedCount: 0,
        status: "active",
        stale: true,
      },
      verdict: "skipped",
      exit: 0,
    },
  ];

  test.each(rows)(
    "$name → $verdict / exit $exit",
    ({ input, verdict, exit }) => {
      const disposition = computeDisposition(input);
      expect(disposition.verdict).toBe(verdict as typeof disposition.verdict);
      expect(disposition.exitCode).toBe(exit);
    },
  );
});

// Keep the diff fixture referenced so the publish tests and reducer tests share it.
void SAMPLE_DIFF;
