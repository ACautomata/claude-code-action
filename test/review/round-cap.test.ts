import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { parseLedgerFromComment } from "../../src/review/ledger";
import { reduceReview } from "../../src/review/reducer";
import { runPublishReview } from "../../src/review/publish-review";
import { decideRun } from "../../src/review/skip";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  InMemoryGitHubPort,
  makeLedger,
  makeOutcome,
  makeRawFinding,
  makeState,
  makeStickyBody,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

const diff = parseUnifiedDiff(SAMPLE_DIFF);
const OPEN_FP = "a".repeat(64);

function openFinding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: OPEN_FP,
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 2,
    fix_attempts: 1,
    followup_replies: 0,
    line_start: 3,
    root_cause_class: "missing-null-check",
    summary: "value.foo() dereferences maybe() without a null check",
    ...overrides,
  };
}

function ledgerAtRound(round: number, overrides: Partial<Ledger> = {}): Ledger {
  return makeLedger({
    round,
    status: "active",
    last_reviewed_head_sha: `head-${round}`,
    last_reviewed_change_hash: `change-${round}`,
    findings: [openFinding()],
    ...overrides,
  });
}

function incrementalRound(
  ledger: Ledger,
  options: {
    mode?: "observe" | "enforce";
    maxRounds?: number;
    verdict?: "NOT_FIXED" | "FIXED";
    findings?: ReturnType<typeof makeRawFinding>[];
    labels?: string[];
  } = {},
) {
  const round = ledger.round + 1;
  return reduceReview({
    ledger,
    pr: defaultPr({
      headSha: `head-${round}`,
      eventAction: "synchronize",
      labels: options.labels ?? ["claude-review:auto"],
    }),
    config: defaultConfig({
      mode: options.mode ?? "observe",
      maxRounds: options.maxRounds ?? 3,
    }),
    gate: defaultGate({
      reason: "run-incremental",
      trigger: "synchronize",
      headSha: `head-${round}`,
      changeHash: dirChangeHash(round),
    }),
    outcome: {
      findings: [],
      verifications: [
        {
          fingerprint: OPEN_FP,
          verdict: options.verdict ?? "NOT_FIXED",
          evidence: "still present",
          remainingInstances: [],
        },
      ],
    },
    fullDiff: diff,
    fixDiff: diff,
    existingThreads: [],
  });
}

function dirChangeHash(round: number): string {
  const base = parseUnifiedDiff(SAMPLE_DIFF).changeHash;
  return round === 2 ? base : `${base}-${round}`;
}

function withNewFindings(
  ledger: Ledger,
  findings: ReturnType<typeof makeRawFinding>[],
  options: {
    mode?: "observe" | "enforce";
    verdict?: "NOT_FIXED" | "FIXED";
  } = {},
) {
  return reduceReview({
    ledger,
    pr: defaultPr({
      headSha: "head-3",
      eventAction: "synchronize",
      labels: ["claude-review:auto"],
    }),
    config: defaultConfig({ mode: options.mode ?? "observe", maxRounds: 3 }),
    gate: defaultGate({
      reason: "run-incremental",
      trigger: "synchronize",
      headSha: "head-3",
      changeHash: "change-3",
    }),
    outcome: {
      findings: makeOutcome(findings, { diff }).findings,
      verifications: [
        {
          fingerprint: OPEN_FP,
          verdict: options.verdict ?? "NOT_FIXED",
          evidence: "still present",
          remainingInstances: [],
        },
      ],
    },
    fullDiff: diff,
    fixDiff: diff,
    existingThreads: [],
  });
}

function publishEnv(
  structured: unknown,
  mode: "observe" | "enforce" = "observe",
) {
  return {
    REVIEW_MODE: mode,
    STRUCTURED_OUTPUT: JSON.stringify(structured),
    REVIEW_RUN_CONCLUSION: "success",
  };
}

async function publishWithState(options: {
  state: ReturnType<typeof makeState>;
  github?: InMemoryGitHubPort;
  structured?: unknown;
}) {
  const store = new MemoryStateStore();
  store.state = JSON.parse(JSON.stringify(options.state));
  const github =
    options.github ??
    new InMemoryGitHubPort({
      pr: {
        number: options.state.pr.pullNumber,
        headSha: options.state.pr.headSha,
        baseRef: options.state.pr.baseRef,
        baseSha: options.state.pr.baseSha,
        title: options.state.pr.title,
        body: options.state.pr.body,
        isDraft: options.state.pr.isDraft,
        authorLogin: options.state.pr.authorLogin,
        authorType: options.state.pr.authorType,
        headRepoIsFork: options.state.pr.isFork,
        labels: options.state.pr.labels,
      },
    });
  const result = await runPublishReview({
    github,
    store,
    env: publishEnv(
      options.structured ?? {
        findings: [],
        verifications: [
          {
            fingerprint: OPEN_FP,
            verdict: "NOT_FIXED",
            evidence: "still present",
          },
        ],
      },
      options.state.config.mode,
    ),
  });
  return { github, store, result };
}

describe("round cap escalation", () => {
  test("round 2 re-review stays active and does not escalate", () => {
    const reduction = incrementalRound(ledgerAtRound(1));
    expect(reduction.nextLedger.round).toBe(2);
    expect(reduction.nextLedger.status).toBe("active");
    expect(reduction.disposition).toMatchObject({
      verdict: "fail",
      exitCode: 0,
      importantCount: 1,
      round: 2,
    });
    expect(
      reduction.actions.filter((action) => action.type === "remove-label"),
    ).toHaveLength(0);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    );
    if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).not.toContain("step back and reconsider the approach");
    expect(sticky.ledger.status).toBe("active");
  });

  test("round 3 with an open Important escalates, unsubscribes and explains why", () => {
    const reduction = incrementalRound(ledgerAtRound(2));
    expect(reduction.nextLedger.round).toBe(3);
    expect(reduction.nextLedger.status).toBe("escalated");
    expect(
      reduction.actions.filter((action) => action.type === "remove-label"),
    ).toEqual([{ type: "remove-label", label: "claude-review:auto" }]);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    );
    if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).toContain("step back and reconsider the approach");
    expect(sticky.body).toContain("退一步重新考虑整体方案 / 转人工 review");
    expect(sticky.body).toContain("src/app.ts:3");
    expect(sticky.body).toContain(
      "value.foo() dereferences maybe() without a null check",
    );
    for (const round of [1, 2, 3]) {
      expect(sticky.body).toContain(`Round ${round}`);
    }
    expect(parseLedgerFromComment(sticky.body).ledger.status).toBe("escalated");
    expect(reduction.disposition).toMatchObject({
      verdict: "escalated",
      exitCode: 0,
      status: "escalated",
      importantCount: 1,
      round: 3,
    });
  });

  test("enforce mode exits non-zero on escalated open Important, never on Nit or Pre-existing", () => {
    const escalated = incrementalRound(ledgerAtRound(2), { mode: "enforce" });
    expect(escalated.disposition).toMatchObject({
      verdict: "escalated",
      exitCode: 1,
      importantCount: 1,
    });

    const nitOnly = withNewFindings(
      ledgerAtRound(2),
      [
        makeRawFinding({
          category: "style",
          severity: "Nit",
          line_start: 4,
          evidence: "rename this variable",
        }),
      ],
      { mode: "enforce", verdict: "FIXED" },
    );
    expect(nitOnly.nextLedger.status).toBe("converged");
    expect(nitOnly.disposition).toMatchObject({
      verdict: "pass",
      exitCode: 0,
      importantCount: 0,
    });
    expect(
      nitOnly.actions.filter((action) => action.type === "remove-label"),
    ).toHaveLength(0);
    const sticky = nitOnly.actions.find(
      (action) => action.type === "upsert-sticky",
    );
    if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).not.toContain("step back and reconsider the approach");
  });

  test("round 3 escalation does not append new Nit inline comments", () => {
    const reduction = withNewFindings(
      ledgerAtRound(2),
      [
        makeRawFinding({
          line_start: 3,
          evidence: "new important regression",
        }),
        makeRawFinding({
          category: "style",
          severity: "Nit",
          line_start: 4,
          evidence: "nit that must stay out of inline comments",
        }),
      ],
      { verdict: "NOT_FIXED" },
    );
    expect(reduction.nextLedger.status).toBe("escalated");
    const reviews = reduction.actions.filter(
      (action) => action.type === "create-review",
    );
    for (const review of reviews) {
      if (review.type !== "create-review") continue;
      for (const comment of review.comments) {
        expect(comment.body).not.toContain("Nit");
        expect(comment.body).not.toContain("nit that must stay out");
      }
    }
  });

  test("round 3 with zero open Important converges and passes in both modes", () => {
    for (const mode of ["observe", "enforce"] as const) {
      const reduction = withNewFindings(ledgerAtRound(2), [], {
        mode,
        verdict: "FIXED",
      });
      expect(reduction.nextLedger.status).toBe("converged");
      expect(reduction.disposition).toMatchObject({
        verdict: "pass",
        exitCode: 0,
        importantCount: 0,
        round: 3,
      });
      expect(
        reduction.actions.filter((action) => action.type === "remove-label"),
      ).toHaveLength(0);
      const sticky = reduction.actions.find(
        (action) => action.type === "upsert-sticky",
      );
      if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
      expect(sticky.body).not.toContain(
        "step back and reconsider the approach",
      );
    }
  });

  test("publish escalates on round 3, removes the label and updates the sticky summary", async () => {
    const ledger = ledgerAtRound(2, {
      findings: [openFinding()],
    });
    const state = makeState({
      config: defaultConfig({ mode: "observe" }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-3",
        changeHash: "change-3",
      }),
      pr: defaultPr({
        headSha: "head-3",
        eventName: "pull_request",
        eventAction: "synchronize",
        labels: ["claude-review:auto"],
      }),
      ledgerBefore: ledger,
      fixDiffIndex: diff,
    });
    const github = new InMemoryGitHubPort({
      pr: {
        number: 7,
        headSha: "head-3",
        baseRef: "main",
        baseSha: "base-sha",
        title: "Add feature",
        body: "Implements the thing.",
        isDraft: false,
        authorLogin: "alice",
        authorType: "User",
        headRepoIsFork: false,
        labels: ["claude-review:auto"],
      },
      comments: [
        {
          id: 42,
          body: makeStickyBody(ledger),
          authorLogin: "github-actions[bot]",
          authorType: "Bot",
        },
      ],
    });
    const { result } = await publishWithState({ state, github });
    expect(result.outputs.review_verdict).toBe("escalated");
    expect(result.outputs.review_round).toBe("3");
    expect(result.outputs.review_important_count).toBe("1");
    expect(result.exitCode).toBe(0);
    expect(github.writeMethods()).toEqual([
      "removeLabel",
      "updateIssueComment",
    ]);
    expect(github.writeMethods()).not.toContain("createPullRequestReview");
    const body = github.writes[1]!.args[1] as string;
    expect(body).toContain("step back and reconsider the approach");
    expect(body).toContain("退一步重新考虑整体方案 / 转人工 review");
    expect(body).toContain("src/app.ts:3");
    expect(body).toContain("Round 1");
    expect(body).toContain("Round 3");
    expect(parseLedgerFromComment(body).ledger.status).toBe("escalated");
  });

  test("publish enforce escalation exits 1 while observe exits 0", async () => {
    const ledger = ledgerAtRound(2);
    for (const mode of ["observe", "enforce"] as const) {
      const state = makeState({
        config: defaultConfig({ mode }),
        gate: defaultGate({
          reason: "run-incremental",
          trigger: "synchronize",
          headSha: "head-3",
          changeHash: "change-3",
        }),
        pr: defaultPr({
          headSha: "head-3",
          labels: ["claude-review:auto"],
        }),
        ledgerBefore: ledger,
        fixDiffIndex: diff,
      });
      const { result } = await publishWithState({ state });
      expect(result.outputs.review_verdict).toBe("escalated");
      expect(result.exitCode).toBe(mode === "enforce" ? 1 : 0);
    }
  });

  test("escalated ledger skips later pushes and writes nothing", async () => {
    const ledger = ledgerAtRound(3, { status: "escalated" });
    const decision = decideRun({
      config: defaultConfig(),
      pr: defaultPr({ labels: ["claude-review:auto"] }),
      ledger,
      changeHash: "new-change",
      rulesBranch: "main",
      allowForkPrs: false,
      eventName: "pull_request",
      eventAction: "synchronize",
    });
    expect(decision).toMatchObject({ shouldRun: false, reason: "escalated" });
    expect(decision.escalationOnly).toBeUndefined();

    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "escalated",
        trigger: "synchronize",
      }),
      ledgerBefore: ledger,
    });
    const github = new InMemoryGitHubPort();
    const { result } = await publishWithState({ state, github });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("legacy round-over-cap push escalates without running Claude", async () => {
    const ledger = ledgerAtRound(3, { status: "active" });
    const decision = decideRun({
      config: defaultConfig(),
      pr: defaultPr({
        headSha: "new-head",
        labels: ["claude-review:auto"],
      }),
      ledger,
      changeHash: "new-change",
      rulesBranch: "main",
      allowForkPrs: false,
      eventName: "pull_request",
      eventAction: "synchronize",
    });
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "escalated",
      escalationOnly: true,
      removeSubscriptionLabel: true,
    });

    const state = makeState({
      config: defaultConfig({ mode: "enforce" }),
      gate: defaultGate({
        shouldRun: false,
        reason: "escalated",
        trigger: "synchronize",
        escalationOnly: true,
        removeSubscriptionLabel: true,
        headSha: "new-head",
      }),
      pr: defaultPr({
        headSha: "new-head",
        labels: ["claude-review:auto"],
      }),
      ledgerBefore: ledger,
    });
    const github = new InMemoryGitHubPort({
      pr: {
        number: 7,
        headSha: "new-head",
        baseRef: "main",
        baseSha: "base-sha",
        title: "Add feature",
        body: "Implements the thing.",
        isDraft: false,
        authorLogin: "alice",
        authorType: "User",
        headRepoIsFork: false,
        labels: ["claude-review:auto"],
      },
      comments: [
        {
          id: 42,
          body: makeStickyBody(ledger),
          authorLogin: "github-actions[bot]",
          authorType: "Bot",
        },
      ],
    });
    const { result } = await publishWithState({ state, github });
    expect(result.outputs.review_verdict).toBe("escalated");
    expect(result.exitCode).toBe(1);
    expect(github.writeMethods()).toEqual([
      "removeLabel",
      "updateIssueComment",
    ]);
    expect(github.writeMethods()).not.toContain("createPullRequestReview");
    const body = github.writes[1]!.args[1] as string;
    expect(body).toContain("step back and reconsider the approach");
    expect(body).toContain("src/app.ts:3");
    expect(parseLedgerFromComment(body).ledger.status).toBe("escalated");
  });

  test("manual @claude review after escalation restores a fresh 3-round budget", () => {
    const ledger = ledgerAtRound(3, { status: "escalated" });
    const pr = defaultPr({ headSha: "head-3", labels: ["claude-review:auto"] });
    const decision = decideRun({
      config: defaultConfig(),
      pr,
      ledger,
      changeHash: "new-change",
      rulesBranch: "main",
      allowForkPrs: false,
      eventName: "issue_comment",
      eventAction: "created",
      command: { kind: "review" },
      commentAuthor: { login: "alice", type: "User" },
      commentPermission: { permission: "write" },
    });
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      resetBudget: true,
    });

    // Round 1 of the reset budget, then incremental rounds 2 and 3 escalate
    // again only when the third round still has an open Important.
    const round1 = reduceReview({
      ledger,
      pr: defaultPr({ headSha: "head-3", eventAction: "issue_comment" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-full",
        trigger: "command_review",
        command: { kind: "review" },
        resetBudget: true,
        headSha: "head-3",
        changeHash: "change-3",
      }),
      outcome: makeOutcome(
        [makeRawFinding({ line_start: 3, evidence: "value.foo() dangling" })],
        { diff },
      ),
      fullDiff: diff,
      fixDiff: null,
      existingThreads: [],
    });
    expect(round1.nextLedger.round).toBe(1);
    expect(round1.nextLedger.status).toBe("active");

    const round2 = incrementalRound(round1.nextLedger);
    expect(round2.nextLedger.round).toBe(2);
    expect(round2.nextLedger.status).toBe("active");
    const round3 = incrementalRound(round2.nextLedger);
    expect(round3.nextLedger.round).toBe(3);
    expect(round3.nextLedger.status).toBe("escalated");
  });

  test("A→B→A oscillation defers the finding and escalates to a human without failing enforce mode", () => {
    const oldFp = "b".repeat(64);
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "head-1",
      last_reviewed_change_hash: "change-1",
      findings: [
        openFinding({
          fingerprint: oldFp,
          status: "fixed",
          first_seen_round: 1,
          last_seen_round: 1,
          summary: "previous fix was applied",
        }),
      ],
    });
    const outcome = makeOutcome(
      [
        makeRawFinding({
          line_start: 3,
          evidence: "revert the previous fix",
          oscillation_of: oldFp,
        }),
      ],
      { diff },
    );
    const reduction = reduceReview({
      ledger,
      pr: defaultPr({
        headSha: "head-2",
        eventAction: "synchronize",
        labels: ["claude-review:auto"],
      }),
      config: defaultConfig({ mode: "enforce", maxRounds: 3 }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-2",
        changeHash: "change-2",
      }),
      outcome,
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [],
    });
    const deferred = reduction.nextLedger.findings.find(
      (entry) => entry.fingerprint !== oldFp,
    );
    expect(deferred).toMatchObject({
      status: "deferred",
      deferred_reason: "oscillation",
    });
    expect(reduction.nextLedger.status).toBe("escalated");
    expect(reduction.disposition).toMatchObject({
      verdict: "escalated",
      exitCode: 0,
      importantCount: 0,
    });
    expect(
      reduction.actions.filter((action) => action.type === "remove-label"),
    ).toHaveLength(1);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    );
    if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).toContain("Oscillation");
    expect(sticky.body).toContain("src/app.ts:3");
    expect(sticky.body).toContain("deferred: oscillation");
    expect(sticky.body).toContain("step back and reconsider the approach");
  });

  test("publish escalates an oscillation round with zero open Important and exits 0 in enforce mode", async () => {
    const oldFp = "b".repeat(64);
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "head-2",
      last_reviewed_change_hash: "change-1",
      findings: [
        openFinding({
          fingerprint: oldFp,
          status: "fixed",
          first_seen_round: 1,
          last_seen_round: 1,
          line_start: 2,
          anchor_hash: "c".repeat(64),
          summary: "previous fix was applied",
        }),
      ],
    });
    const state = makeState({
      config: defaultConfig({ mode: "enforce", maxRounds: 3 }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-2",
        changeHash: "change-2",
      }),
      pr: defaultPr({
        headSha: "head-2",
        eventName: "pull_request",
        eventAction: "synchronize",
        labels: ["claude-review:auto"],
      }),
      ledgerBefore: ledger,
      fixDiffIndex: diff,
    });
    const github = new InMemoryGitHubPort({
      pr: {
        number: 7,
        headSha: "head-2",
        baseRef: "main",
        baseSha: "base-sha",
        title: "Add feature",
        body: "Implements the thing.",
        isDraft: false,
        authorLogin: "alice",
        authorType: "User",
        headRepoIsFork: false,
        labels: ["claude-review:auto"],
      },
      comments: [
        {
          id: 42,
          body: makeStickyBody(ledger),
          authorLogin: "github-actions[bot]",
          authorType: "Bot",
        },
      ],
    });
    const { result } = await publishWithState({
      state,
      github,
      structured: {
        findings: [
          {
            file: "src/app.ts",
            line_start: 3,
            line_end: 3,
            category: "correctness",
            severity: "Important",
            confidence: 0.9,
            evidence: "revert the previous null-check fix",
            root_cause_class: "missing-null-check",
            oscillation_of: oldFp,
          },
        ],
        verifications: [],
      },
    });
    expect(result.outputs.review_verdict).toBe("escalated");
    expect(result.outputs.review_important_count).toBe("0");
    expect(result.exitCode).toBe(0);
    expect(github.writeMethods()).toEqual([
      "removeLabel",
      "updateIssueComment",
    ]);
    const body = github.writes[1]!.args[1] as string;
    expect(body).toContain("Oscillation detected");
    expect(body).toContain("deferred: oscillation");
    expect(body).toContain("step back and reconsider the approach");
    const parsed = parseLedgerFromComment(body).ledger;
    expect(parsed.status).toBe("escalated");
    expect(
      parsed.findings.find((entry) => entry.fingerprint !== oldFp),
    ).toMatchObject({ status: "deferred", deferred_reason: "oscillation" });
  });
});
