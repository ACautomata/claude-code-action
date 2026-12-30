import { describe, expect, test } from "bun:test";
import { runPrepareReview } from "../../src/review/prepare-review";
import { runPublishReview } from "../../src/review/publish-review";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultPr,
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  makeIssueCommentEvent,
  makeLedger,
  makeStickyBody,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

function baseEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    GITHUB_REPOSITORY: "owner/repo",
    REVIEW_MODE: "observe",
    REVIEW_MAX_ROUNDS: "3",
    REVIEW_MAX_NITS: "5",
    REVIEW_POST_INLINE: "true",
    REVIEW_SUBSCRIPTION_LABEL: "claude-review:auto",
    REVIEW_MAX_TURNS: "30",
    REVIEW_MAX_BUDGET_USD: "",
    TRIGGER_PHRASE: "@claude",
    ALLOWED_BOTS: "",
    ALLOW_FORK_PRS: "false",
    USER_CLAUDE_ARGS: "",
    ...overrides,
  };
}

function openImportant(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: "a".repeat(64),
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
    ...overrides,
  };
}

const SAMPLE_DIFF_HASH = "sample-diff-hash";

function fakePr(overrides: Parameters<typeof defaultPr>[0] = {}) {
  const pr = defaultPr(overrides);
  return {
    number: pr.pullNumber,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    baseSha: pr.baseSha,
    title: pr.title,
    body: pr.body,
    isDraft: pr.isDraft,
    authorLogin: pr.authorLogin,
    authorType: pr.authorType,
    headRepoIsFork: pr.isFork,
    labels: pr.labels,
  };
}

async function runFlow(options: {
  event?: ReturnType<typeof makeEventPayload>;
  github?: InMemoryGitHubPort;
  git?: InMemoryGitPort;
  env?: Record<string, string>;
  structured?: string;
}) {
  const github = options.github ?? new InMemoryGitHubPort();
  const git = options.git ?? new InMemoryGitPort();
  const store = new MemoryStateStore();
  const env = options.env ?? baseEnv();
  const event = options.event ?? makeEventPayload();
  const prepare = await runPrepareReview({
    github,
    git,
    store,
    env,
    event,
  });
  const stateAfterPrepare = store.state
    ? (JSON.parse(JSON.stringify(store.state)) as typeof store.state)
    : null;
  const publish = await runPublishReview({
    github,
    store,
    env: {
      REVIEW_MODE: prepare.outputs.review_mode,
      STRUCTURED_OUTPUT:
        prepare.outputs.should_run === "true"
          ? (options.structured ??
            JSON.stringify({ findings: [], verifications: [] }))
          : "",
      REVIEW_RUN_CONCLUSION: "success",
    },
  });
  store.state = stateAfterPrepare;
  return {
    github,
    git,
    store,
    env,
    event,
    prepare: { ...prepare, store },
    publish,
  };
}

function existingLedger(overrides: Partial<Ledger> = {}): Ledger {
  return makeLedger({
    round: 1,
    status: "active",
    last_reviewed_head_sha: "old-head",
    last_reviewed_change_hash: "old-change",
    findings: [openImportant()],
    ...overrides,
  });
}

describe("pull_request trigger matrix in the prepare/publish flow", () => {
  test("opened review does not add the subscription label", async () => {
    const { prepare, publish, github } = await runFlow({});
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.outputs.prompt.length).toBeGreaterThan(0);
    expect(publish.outputs.review_verdict).toBe("pass");
    expect(github.writeMethods()).not.toContain("addLabel");
    expect(github.writeMethods()).not.toContain("removeLabel");
    expect(github.labels.size).toBe(0);
  });

  test("ready_for_review does not add the subscription label", async () => {
    const github = new InMemoryGitHubPort({
      pr: fakePr({ eventAction: "ready_for_review" }),
    });
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "ready_for_review" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(publish.outputs.review_verdict).toBe("pass");
    expect(github.writeMethods()).not.toContain("addLabel");
  });

  test("reopened review does not add the subscription label", async () => {
    const github = new InMemoryGitHubPort({
      pr: fakePr({ eventAction: "reopened" }),
    });
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "reopened" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "reopened",
    });
    expect(publish.outputs.review_verdict).toBe("pass");
    expect(github.writeMethods()).not.toContain("addLabel");
    expect(github.writeMethods()).not.toContain("removeLabel");
  });

  test("draft PRs skip, preserve the ledger and write nothing", async () => {
    const ledger = existingLedger({ round: 2 });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ isDraft: true }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({ github });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.outputs.prompt).toBe("");
    expect(prepare.outputs.claude_args).toBe("");
    expect(prepare.store.state?.gate.reason).toBe("draft");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(publish.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });

  test("unsubscribed synchronize pushes skip with zero writes and keep the ledger", async () => {
    const ledger = existingLedger();
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "new-head",
        labels: [],
        eventAction: "synchronize",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const stickyBefore = github.comments[0]!.body;
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("unsubscribed");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(publish.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(stickyBefore);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });

  test("subscribed synchronize pushes run incremental review", async () => {
    const ledger = existingLedger();
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "new-head",
        labels: ["claude-review:auto"],
        eventAction: "synchronize",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.outputs.prompt).toContain("Incremental re-review");
    expect(prepare.store.state?.gate.reason).toBe("run-incremental");
    expect(prepare.store.state?.gate.trigger).toBe("synchronize");
  });

  test("subscribed synchronize with the same head skips as same-head", async () => {
    const ledger = existingLedger({ last_reviewed_head_sha: "head-sha" });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "head-sha",
        labels: ["claude-review:auto"],
        eventAction: "synchronize",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("same-head");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });

  test("empty commit or clean rebase with the same diff hash skips as no-change", async () => {
    const diffHash = (await import("../../src/review/diff")).parseUnifiedDiff(
      SAMPLE_DIFF,
    ).changeHash;
    const ledger = existingLedger({
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: diffHash,
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "rebased-head",
        labels: ["claude-review:auto"],
        eventAction: "synchronize",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("no-change");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });

  test("real diff changes run when a prior hash is recorded", async () => {
    const ledger = existingLedger({
      last_reviewed_change_hash: SAMPLE_DIFF_HASH,
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "new-head",
        labels: ["claude-review:auto"],
        eventAction: "synchronize",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate.reason).toBe("run-incremental");
  });

  test("synchronize skips when the ledger status is unsubscribed or converged", async () => {
    for (const status of ["unsubscribed", "converged"] as const) {
      const ledger = existingLedger({ status });
      const github = new InMemoryGitHubPort({
        pr: fakePr({
          headSha: "new-head",
          labels: ["claude-review:auto"],
          eventAction: "synchronize",
        }),
      });
      github.addStickyComment(makeStickyBody(ledger));
      const { prepare, publish } = await runFlow({
        github,
        event: makeEventPayload({ action: "synchronize" }),
      });
      expect(prepare.outputs.should_run).toBe("false");
      expect(prepare.store.state?.gate.reason).toBe(status);
      expect(publish.outputs.review_verdict).toBe("skipped");
      expect(github.writes).toEqual([]);
      expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
    }
  });

  test("synchronize skips when the ledger status is escalated", async () => {
    const ledger = existingLedger({ status: "escalated", round: 3 });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "new-head",
        labels: ["claude-review:auto"],
        eventAction: "synchronize",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("escalated");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(publish.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });

  test("synchronize with an open Important thread state change is not skipped", async () => {
    const diffHash = (await import("../../src/review/diff")).parseUnifiedDiff(
      SAMPLE_DIFF,
    ).changeHash;
    const ledger = existingLedger({
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: diffHash,
      findings: [
        openImportant({
          thread_id: "PRRT_1",
          last_seen_thread_comment_count: 1,
        }),
      ],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "new-head",
        labels: ["claude-review:auto"],
        eventAction: "synchronize",
      }),
      threads: [
        {
          id: "PRRT_1",
          isResolved: true,
          isOutdated: false,
          path: "src/app.ts",
          line: 3,
          startedByUs: true,
          comments: [
            {
              id: "c1",
              databaseId: 1,
              authorLogin: "github-actions[bot]",
              authorType: "Bot",
              body: "finding",
              isOurMarker: true,
            },
          ],
        },
      ],
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare } = await runFlow({
      github,
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate.reason).toBe("run-incremental");
    expect(prepare.store.state?.gate.hasOpenImportantStateChange).toBe(true);
  });
});

describe("non-command events stay out of review mode", () => {
  test("issue comments on non-PR issues skip as not-pr", async () => {
    const { prepare, publish, github } = await runFlow({
      event: makeIssueCommentEvent({
        body: "@claude review",
        issue: { number: 7 },
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("not-pr");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("non-command issue comments skip as not-command", async () => {
    const { prepare, publish, github } = await runFlow({
      event: makeIssueCommentEvent({ body: "just discussing @claude" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("not-command");
    expect(prepare.outputs.prompt).toBe("");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("commands respect a custom trigger_phrase", async () => {
    const github = new InMemoryGitHubPort();
    const { prepare } = await runFlow({
      github,
      env: baseEnv({ TRIGGER_PHRASE: "@reviewer" }),
      event: makeIssueCommentEvent({ body: "@reviewer review" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate.trigger).toBe("command_review");

    const ignoredGithub = new InMemoryGitHubPort();
    const ignored = await runFlow({
      github: ignoredGithub,
      env: baseEnv({ TRIGGER_PHRASE: "@reviewer" }),
      event: makeIssueCommentEvent({ body: "@claude review" }),
    });
    expect(ignored.prepare.outputs.should_run).toBe("false");
    expect(ignored.prepare.store.state?.gate.reason).toBe("not-command");
    expect(ignoredGithub.writes).toEqual([]);
  });

  test("edited issue comments are unsupported", async () => {
    const { prepare, github } = await runFlow({
      event: makeIssueCommentEvent({
        action: "edited",
        body: "@claude review",
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("unsupported-event");
    expect(github.writes).toEqual([]);
  });

  test("inline review comments and review bodies never parse commands", async () => {
    for (const name of ["pull_request_review_comment", "pull_request_review"]) {
      const event = {
        ...makeEventPayload(),
        name,
        payload: {
          ...makeEventPayload().payload,
          comment: { body: "@claude review" },
          review: { body: "@claude review always" },
        },
      };
      const { prepare, publish, github } = await runFlow({ event });
      expect(prepare.outputs.should_run).toBe("false");
      expect(prepare.store.state?.gate.reason).toBe("unsupported-event");
      expect(publish.outputs.review_verdict).toBe("skipped");
      expect(github.writes).toEqual([]);
    }
  });
});

describe("ready_for_review same-state skips in the full flow", () => {
  test("ready_for_review on the already reviewed head skips and preserves the ledger", async () => {
    const ledger = existingLedger({
      round: 1,
      last_reviewed_head_sha: "head-sha",
      last_reviewed_change_hash: "sample-diff-hash",
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "head-sha",
        labels: [],
        eventAction: "ready_for_review",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const before = github.comments[0]!.body;
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "ready_for_review" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.outputs.prompt).toBe("");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: false,
      reason: "same-head",
      trigger: "ready_for_review",
    });
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(publish.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(before);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });

  test("ready_for_review with a new head but unchanged diff hash skips as no-change", async () => {
    const diffHash = (await import("../../src/review/diff")).parseUnifiedDiff(
      SAMPLE_DIFF,
    ).changeHash;
    const ledger = existingLedger({
      round: 1,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: diffHash,
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({
        headSha: "rebased-head",
        labels: [],
        eventAction: "ready_for_review",
      }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeEventPayload({ action: "ready_for_review" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: false,
      reason: "no-change",
      trigger: "ready_for_review",
    });
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
  });
});
