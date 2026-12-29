import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { findingMarker } from "../../src/review/formatter";
import { parseLedgerFromComment } from "../../src/review/ledger";
import type { ReviewThreadSnapshot } from "../../src/review/ports";
import { runPublishReview } from "../../src/review/publish-review";
import { reduceReview } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type {
  LedgerFinding,
  ReviewOutcome,
  Verification,
} from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  InMemoryGitHubPort,
  makeLedger,
  makeOutcome,
  makeRawFinding,
  makeState,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

const fp = "a".repeat(64);
const diff = parseUnifiedDiff(SAMPLE_DIFF);

function ledgerFinding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: fp,
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
    line_end: 3,
    root_cause_class: "missing-null-check",
    anchor_hash: "b".repeat(64),
    summary: "value.foo() dereferences maybe()",
    thread_id: "PRRT_own",
    thread_comment_id: 501,
    ...overrides,
  };
}

function ownThread(
  options: {
    id?: string;
    resolved?: boolean;
    authorReply?: string | null;
    startedByUs?: boolean;
    marker?: boolean;
    includeThreadIdComment?: boolean;
  } = {},
): ReviewThreadSnapshot {
  const comments: ReviewThreadSnapshot["comments"] = [];
  if (options.marker !== false) {
    comments.push({
      id: "PRRC_1",
      databaseId: 501,
      authorLogin: "github-actions[bot]",
      authorType: "Bot",
      body: `Some review text\n\n${findingMarker(fp)}`,
      isOurMarker: true,
    });
  } else {
    comments.push({
      id: "PRRC_1",
      databaseId: 501,
      authorLogin: "bob",
      authorType: "User",
      body: "A human review comment",
      isOurMarker: false,
    });
  }
  if (options.authorReply) {
    comments.push({
      id: "PRRC_2",
      databaseId: 502,
      authorLogin: "alice",
      authorType: "User",
      body: options.authorReply,
      isOurMarker: false,
    });
  }
  return {
    id: options.id ?? "PRRT_own",
    isResolved: options.resolved ?? false,
    isOutdated: false,
    path: "src/app.ts",
    line: 3,
    startedByUs: options.startedByUs ?? true,
    comments,
  };
}

function verification(overrides: Partial<Verification> = {}): Verification {
  return {
    fingerprint: fp,
    verdict: "FIXED",
    evidence: "value is now null-checked at src/app.ts:3",
    remainingInstances: [],
    ...overrides,
  };
}

function incrementalInput(
  outcome: ReviewOutcome | null,
  overrides: Partial<ReduceInput> = {},
  findingOverrides: Partial<LedgerFinding> = {},
  thread?: ReviewThreadSnapshot,
): ReduceInput {
  const ledger = makeLedger({
    round: 1,
    last_reviewed_head_sha: "old-head",
    last_reviewed_change_hash: "old-change-hash",
    findings: [ledgerFinding(findingOverrides)],
  });
  return {
    ledger,
    pr: defaultPr({ headSha: "new-head", eventAction: "synchronize" }),
    config: defaultConfig(),
    gate: defaultGate({
      reason: "run-incremental",
      trigger: "synchronize",
      headSha: "new-head",
      changeHash: diff.changeHash,
    }),
    outcome: outcome ?? { findings: [], verifications: [] },
    fullDiff: diff,
    fixDiff: diff,
    existingThreads: [thread ?? ownThread()],
    ...overrides,
  };
}

function outcomeWith(verifications: Verification[]): ReviewOutcome {
  return { findings: [], verifications };
}

function actionsOfType(
  actions: ReturnType<typeof reduceReview>["actions"],
  type: string,
) {
  return actions.filter((action) => action.type === type);
}

describe("closed-set verification flow", () => {
  test("FIXED marks the finding fixed, resolves only our own thread and converges", () => {
    const reduction = reduceReview(
      incrementalInput(outcomeWith([verification()])),
    );
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.status).toBe("fixed");
    expect(finding.last_seen_round).toBe(2);
    expect(reduction.nextLedger.round).toBe(2);
    expect(reduction.nextLedger.last_reviewed_head_sha).toBe("new-head");

    const resolves = actionsOfType(reduction.actions, "resolve-thread");
    expect(resolves).toHaveLength(1);
    if (resolves[0]!.type !== "resolve-thread")
      throw new Error("expected resolve-thread");
    expect(resolves[0]!.threadId).toBe("PRRT_own");
    expect(resolves[0]!.fingerprint).toBe(fp);

    expect(actionsOfType(reduction.actions, "create-review")).toHaveLength(0);
    const actionTypes = reduction.actions.map((action) => action.type);
    expect(actionTypes.indexOf("resolve-thread")).toBeLessThan(
      actionTypes.indexOf("upsert-sticky"),
    );
    expect(reduction.disposition).toMatchObject({
      verdict: "pass",
      round: 2,
      importantCount: 0,
      exitCode: 0,
    });
  });

  test("never resolves a thread created by someone else even if the ledger points at it", () => {
    const foreignThread = ownThread({
      id: "PRRT_other",
      startedByUs: false,
      marker: false,
    });
    foreignThread.comments.push({
      id: "PRRC_3",
      databaseId: 503,
      authorLogin: "bob",
      authorType: "User",
      body: "human thread",
      isOurMarker: false,
    });
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([verification()]),
        {},
        { thread_id: "PRRT_other", thread_comment_id: 503 },
        foreignThread,
      ),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("fixed");
    expect(actionsOfType(reduction.actions, "resolve-thread")).toHaveLength(0);
  });

  test("does not resolve a thread that is already resolved", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([verification()]),
        {},
        {},
        ownThread({ resolved: true }),
      ),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("fixed");
    expect(actionsOfType(reduction.actions, "resolve-thread")).toHaveLength(0);
  });

  test("DISMISSED_BY_REPLY marks the finding dismissed and resolves our thread", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([
          verification({
            verdict: "DISMISSED_BY_REPLY",
            evidence: "author explained the invariant",
          }),
        ]),
        {},
        {},
        ownThread({ authorReply: "this is always non-null" }),
      ),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("dismissed");
    expect(reduction.nextLedger.findings[0]!.last_seen_round).toBe(2);
    expect(actionsOfType(reduction.actions, "resolve-thread")[0]).toMatchObject(
      { threadId: "PRRT_own" },
    );
    expect(reduction.disposition.verdict).toBe("pass");
  });

  test("NOT_FIXED keeps the finding open, increments fix_attempts, merges remaining instances and posts no inline", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([
          verification({
            verdict: "NOT_FIXED",
            remainingInstances: [
              { file: "src/other.ts", lineStart: 4, lineEnd: 5 },
            ],
          }),
        ]),
      ),
    );
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.status).toBe("open");
    expect(finding.fix_attempts).toBe(1);
    expect(finding.last_seen_round).toBe(2);
    expect(finding.instances).toEqual([
      { file: "src/other.ts", lineStart: 4, lineEnd: 5 },
    ]);
    expect(actionsOfType(reduction.actions, "resolve-thread")).toHaveLength(0);
    expect(actionsOfType(reduction.actions, "create-review")).toHaveLength(0);
    expect(reduction.disposition).toMatchObject({
      verdict: "fail",
      importantCount: 1,
      round: 2,
    });
  });

  test("a missing verification is conservatively treated as NOT_FIXED", () => {
    const reduction = reduceReview(incrementalInput(outcomeWith([])));
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.status).toBe("open");
    expect(finding.fix_attempts).toBe(1);
    expect(finding.last_seen_round).toBe(2);
    expect(actionsOfType(reduction.actions, "resolve-thread")).toHaveLength(0);
    expect(reduction.disposition.verdict).toBe("fail");
  });

  test("follow-up reply is posted once after an author reply and increments followup_replies", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([
          verification({
            verdict: "NOT_FIXED",
            followupReply: "The parser can still return null on empty input.",
          }),
        ]),
        {},
        {},
        ownThread({ authorReply: "maybe() is guaranteed non-null here" }),
      ),
    );
    const replies = actionsOfType(reduction.actions, "reply-to-thread");
    expect(replies).toHaveLength(1);
    if (replies[0]!.type !== "reply-to-thread")
      throw new Error("expected reply-to-thread");
    expect(replies[0]!.threadId).toBe("PRRT_own");
    expect(replies[0]!.threadCommentId).toBe(501);
    expect(replies[0]!.body).toContain(
      "The parser can still return null on empty input.",
    );
    expect(reduction.nextLedger.findings[0]!.followup_replies).toBe(1);
    // Reply happens before any resolve/sticky action.
    const types = reduction.actions.map((action) => action.type);
    expect(types.indexOf("reply-to-thread")).toBeLessThan(
      types.indexOf("upsert-sticky"),
    );
  });

  test("no second follow-up is posted once followup_replies reached 1", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([
          verification({
            verdict: "NOT_FIXED",
            followupReply: "I disagree again, here is another argument.",
          }),
        ]),
        {},
        { followup_replies: 1 },
        ownThread({ authorReply: "I still think this is fine" }),
      ),
    );
    expect(actionsOfType(reduction.actions, "reply-to-thread")).toHaveLength(0);
    expect(reduction.nextLedger.findings[0]!.followup_replies).toBe(1);
  });

  test("does not reply when the thread has no author reply", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([
          verification({
            verdict: "NOT_FIXED",
            followupReply: "Unprompted reply should not be sent.",
          }),
        ]),
        {},
        {},
        ownThread(),
      ),
    );
    expect(actionsOfType(reduction.actions, "reply-to-thread")).toHaveLength(0);
    expect(reduction.nextLedger.findings[0]!.followup_replies).toBe(0);
  });

  test("discovers our thread by finding marker when thread_id was not recorded", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([verification()]),
        {},
        { thread_id: undefined, thread_comment_id: undefined },
        ownThread(),
      ),
    );
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.thread_id).toBe("PRRT_own");
    expect(finding.thread_comment_id).toBe(501);
    expect(finding.last_seen_thread_comment_count).toBe(1);
    expect(actionsOfType(reduction.actions, "resolve-thread")[0]).toMatchObject(
      { threadId: "PRRT_own" },
    );
  });

  test("records the author reply count on synced threads", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([verification({ verdict: "NOT_FIXED" })]),
        {},
        {},
        ownThread({ authorReply: "author reply" }),
      ),
    );
    expect(
      reduction.nextLedger.findings[0]!.last_seen_thread_comment_count,
    ).toBe(2);
  });
});

describe("closed-set publish flow", () => {
  function structured(verifications: Verification[]): string {
    return JSON.stringify({
      findings: [],
      verifications: verifications.map((verification) => ({
        fingerprint: verification.fingerprint,
        verdict: verification.verdict,
        evidence: verification.evidence,
        remaining_instances: verification.remainingInstances.map(
          (instance) => ({
            file: instance.file,
            line_start: instance.lineStart,
            line_end: instance.lineEnd,
          }),
        ),
        ...(verification.followupReply !== undefined
          ? { followup_reply: verification.followupReply }
          : {}),
      })),
    });
  }

  function stateWith(ledgerFindingOverrides: Partial<LedgerFinding> = {}) {
    const state = makeState({
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-sha",
        changeHash: diff.changeHash,
      }),
      pr: defaultPr({ eventAction: "synchronize" }),
      ledgerBefore: makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
        findings: [ledgerFinding(ledgerFindingOverrides)],
      }),
      fixDiffIndex: diff,
    });
    return state;
  }

  test("FIXED resolves our thread through the GitHub port and updates outputs", async () => {
    const github = new InMemoryGitHubPort({ threads: [ownThread()] });
    github.pr = { ...github.pr!, headSha: "head-sha" };
    const store = new MemoryStateStore();
    store.state = stateWith();
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: structured([verification()]),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });

    const resolves = github.writes.filter(
      (write) => write.method === "resolveReviewThread",
    );
    expect(resolves).toHaveLength(1);
    expect(resolves[0]!.args[0]).toBe("PRRT_own");
    expect(
      github.writes.filter(
        (write) => write.method === "createPullRequestReview",
      ),
    ).toHaveLength(0);

    expect(result.outputs.review_verdict).toBe("pass");
    expect(result.outputs.review_round).toBe("2");
    expect(result.outputs.review_important_count).toBe("0");
    const sticky = github.writes.find(
      (write) => write.method === "createIssueComment",
    );
    expect(sticky).toBeDefined();
    const parsed = parseLedgerFromComment(sticky!.args[1] as string);
    expect(parsed.ledger.round).toBe(2);
    expect(parsed.ledger.findings[0]!.status).toBe("fixed");
    expect(result.summary).toContain("`pass`");
  });

  test("does not touch someone else's thread through the publish flow", async () => {
    const foreign: ReviewThreadSnapshot = ownThread({
      id: "PRRT_human",
      startedByUs: false,
      marker: false,
    });
    const github = new InMemoryGitHubPort({ threads: [foreign] });
    github.pr = { ...github.pr!, headSha: "head-sha" };
    const store = new MemoryStateStore();
    store.state = stateWith({
      thread_id: "PRRT_human",
      thread_comment_id: 501,
    });
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: structured([verification()]),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    expect(
      github.writes.filter((write) => write.method === "resolveReviewThread"),
    ).toHaveLength(0);
    expect(result.outputs.review_important_count).toBe("0");
  });

  test("an author-resolved thread is dismissed without a resolve write and enforce passes", async () => {
    const github = new InMemoryGitHubPort({
      threads: [ownThread({ resolved: true })],
    });
    github.pr = { ...github.pr!, headSha: "head-sha" };
    const store = new MemoryStateStore();
    const state = stateWith();
    state.config = defaultConfig({ mode: "enforce" });
    store.state = state;
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "enforce",
        STRUCTURED_OUTPUT: structured([]),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    expect(
      github.writes.filter((write) => write.method === "resolveReviewThread"),
    ).toHaveLength(0);
    expect(result.outputs.review_verdict).toBe("pass");
    expect(result.outputs.review_important_count).toBe("0");
    expect(result.exitCode).toBe(0);
    const sticky = github.writes.find(
      (write) => write.method === "createIssueComment",
    );
    expect(sticky).toBeDefined();
    const parsed = parseLedgerFromComment(sticky!.args[1] as string);
    expect(parsed.ledger.findings[0]!.status).toBe("dismissed");
    expect(parsed.ledger.dismissed_total).toBe(1);
  });

  test("follow-up reply is written once and blocked by followup_replies=1", async () => {
    const runWith = async (followupReplies: number) => {
      const github = new InMemoryGitHubPort({
        threads: [ownThread({ authorReply: "author believes it is safe" })],
      });
      github.pr = { ...github.pr!, headSha: "head-sha" };
      const store = new MemoryStateStore();
      store.state = stateWith({ followup_replies: followupReplies });
      const result = await runPublishReview({
        github,
        store,
        env: {
          REVIEW_MODE: "observe",
          STRUCTURED_OUTPUT: structured([
            verification({
              verdict: "NOT_FIXED",
              followupReply: "One more note about the empty input path.",
            }),
          ]),
          REVIEW_RUN_CONCLUSION: "success",
        },
      });
      return { github, result };
    };

    const first = await runWith(0);
    const replyWrites = first.github.writes.filter(
      (write) => write.method === "replyToReviewComment",
    );
    expect(replyWrites).toHaveLength(1);
    expect(replyWrites[0]!.args[0]).toBe(501);
    expect(replyWrites[0]!.args[1]).toContain("One more note");
    const ledgerJson = JSON.parse(first.result.outputs.review_ledger);
    expect(ledgerJson.findings[0].followup_replies).toBe(1);

    const second = await runWith(1);
    expect(
      second.github.writes.filter(
        (write) => write.method === "replyToReviewComment",
      ),
    ).toHaveLength(0);
  });
});

describe("author manually resolved threads", () => {
  test("marks the open Important finding dismissed without resolving again", () => {
    const reduction = reduceReview(
      incrementalInput(outcomeWith([]), {}, {}, ownThread({ resolved: true })),
    );
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.status).toBe("dismissed");
    expect(finding.thread_id).toBe("PRRT_own");
    expect(finding.summary).toBe("value.foo() dereferences maybe()");
    expect(finding.last_seen_round).toBe(2);
    expect(reduction.nextLedger.dismissed_total).toBe(1);
    expect(reduction.nextLedger.status).toBe("converged");
    expect(actionsOfType(reduction.actions, "resolve-thread")).toHaveLength(0);
    expect(actionsOfType(reduction.actions, "reply-to-thread")).toHaveLength(0);
    expect(reduction.disposition).toMatchObject({
      verdict: "pass",
      importantCount: 0,
      exitCode: 0,
    });
  });

  test("enforce mode passes after the author resolves our thread", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([]),
        { config: defaultConfig({ mode: "enforce" }) },
        {},
        ownThread({ resolved: true }),
      ),
    );
    expect(reduction.disposition).toMatchObject({
      verdict: "pass",
      importantCount: 0,
      exitCode: 0,
    });
  });

  test("does not dismiss on a foreign resolved thread", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([]),
        {},
        { thread_id: "PRRT_human", thread_comment_id: 503 },
        ownThread({
          id: "PRRT_human",
          resolved: true,
          startedByUs: false,
          marker: false,
        }),
      ),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("open");
  });

  test("a verified fix is more precise than manual resolution", () => {
    const reduction = reduceReview(
      incrementalInput(
        outcomeWith([verification()]),
        {},
        {},
        ownThread({ resolved: true }),
      ),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("fixed");
    expect(reduction.nextLedger.fixed_total).toBe(1);
    expect(reduction.nextLedger.dismissed_total).toBe(0);
    expect(actionsOfType(reduction.actions, "resolve-thread")).toHaveLength(0);
  });

  test("a regression with a changed anchor inside the fix diff reopens a dismissed finding", () => {
    const resolvedRound = reduceReview(
      incrementalInput(outcomeWith([]), {}, {}, ownThread({ resolved: true })),
    );
    expect(resolvedRound.nextLedger.findings[0]!.status).toBe("dismissed");
    const regression = reduceReview({
      ledger: resolvedRound.nextLedger,
      pr: defaultPr({ headSha: "head-3", eventAction: "synchronize" }),
      config: defaultConfig({ maxRounds: 5 }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-3",
        changeHash: diff.changeHash,
      }),
      outcome: makeOutcome(
        [
          makeRawFinding({
            file: "src/app.ts",
            line_start: 2,
            line_end: 2,
            evidence: "regression reintroduced the null dereference",
          }),
        ],
        { diff },
      ),
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [ownThread({ resolved: true })],
    });
    const reopened = regression.nextLedger.findings[0]!;
    expect(reopened.status).toBe("open");
    expect(reopened.last_seen_round).toBe(3);
    expect(actionsOfType(regression.actions, "create-review")).toHaveLength(1);
    expect(regression.disposition.verdict).toBe("fail");
  });
});
