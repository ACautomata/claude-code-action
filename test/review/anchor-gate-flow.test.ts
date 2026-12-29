import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { anchorHash, computeFingerprint } from "../../src/review/fingerprint";
import { runPublishReview } from "../../src/review/publish-review";
import { reduceReview, toReviewOutcome } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type { RawFinding } from "../../src/review/schema";
import type { DiffIndex, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  InMemoryGitHubPort,
  makeLedger,
  makeRawFinding,
  makeState,
  MemoryStateStore,
  OTHER_FILE_DIFF,
  SAMPLE_DIFF,
} from "./fakes";

const UNTOUCHED_DIFF = `diff --git a/src/untouched.ts b/src/untouched.ts
index 1111111..2222222 100644
--- a/src/untouched.ts
+++ b/src/untouched.ts
@@ -1,2 +1,3 @@
+export const added = 1;
 export const keep = 2;
 export const end = 3;
`;

const REMOVAL_DIFF = `diff --git a/src/removed.ts b/src/removed.ts
index 1111111..2222222 100644
--- a/src/removed.ts
+++ b/src/removed.ts
@@ -1,2 +1,2 @@
-old line
+new line
 keep
`;

const sampleDiff = parseUnifiedDiff(SAMPLE_DIFF);
const combinedDiff = parseUnifiedDiff(
  `${SAMPLE_DIFF}${OTHER_FILE_DIFF}${UNTOUCHED_DIFF}`,
);

function incrementalInput(options: {
  rawFindings?: RawFinding[];
  rawVerifications?: Array<{
    fingerprint: string;
    verdict: "FIXED" | "NOT_FIXED" | "DISMISSED_BY_REPLY";
    evidence: string;
  }>;
  ledger?: ReduceInput["ledger"];
  fullDiff?: DiffIndex;
  fixDiff?: DiffIndex | null;
}): ReduceInput {
  const fullDiff = options.fullDiff ?? combinedDiff;
  const fixDiff = options.fixDiff === undefined ? sampleDiff : options.fixDiff;
  const outcome = toReviewOutcome(
    {
      findings: options.rawFindings ?? [],
      verifications: options.rawVerifications ?? [],
    },
    fullDiff,
  );
  return {
    ledger:
      options.ledger ??
      makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
      }),
    pr: defaultPr({ headSha: "new-head", eventAction: "synchronize" }),
    config: defaultConfig(),
    gate: defaultGate({
      reason: "run-incremental",
      trigger: "synchronize",
      headSha: "new-head",
      changeHash: fullDiff.changeHash,
    }),
    outcome,
    fullDiff,
    fixDiff,
    existingThreads: [],
  };
}

function createReview(reduction: ReturnType<typeof reduceReview>) {
  const review = reduction.actions.find(
    (action) => action.type === "create-review",
  );
  return review && review.type === "create-review" ? review : undefined;
}

function stickyBody(reduction: ReturnType<typeof reduceReview>): string {
  const sticky = reduction.actions.find(
    (action) => action.type === "upsert-sticky",
  );
  if (!sticky || sticky.type !== "upsert-sticky") {
    throw new Error("expected sticky action");
  }
  return sticky.body;
}

function existingOpenFinding(
  overrides: Partial<LedgerFinding> = {},
): LedgerFinding {
  const fp = computeFingerprint({
    file: "src/untouched.ts",
    category: "correctness",
    anchorLines: ["export const keep = 2;"],
  });
  return {
    fingerprint: fp,
    file: "src/untouched.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 2,
    line_end: 2,
    root_cause_class: "missing-null-check",
    anchor_hash: anchorHash(["export const keep = 2;"]),
    summary: "old finding",
    ...overrides,
  };
}

describe("mechanical anchor gate flow", () => {
  test("a round 2 finding outside the fix diff is deferred, not inline and counted as out-of-delta", () => {
    const reduction = reduceReview(
      incrementalInput({
        rawFindings: [
          makeRawFinding({
            file: "src/untouched.ts",
            line_start: 2,
            line_end: 2,
            category: "security",
            evidence: "new out-of-delta issue on a context line",
          }),
        ],
      }),
    );
    expect(createReview(reduction)).toBeUndefined();
    const deferred = reduction.nextLedger.findings.find(
      (finding) => finding.file === "src/untouched.ts",
    );
    expect(deferred?.status).toBe("deferred");
    expect(deferred?.deferred_reason).toBe("out_of_delta");
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(1);
    expect(reduction.disposition).toMatchObject({
      verdict: "pass",
      importantCount: 0,
      suppressedCount: 1,
    });

    const body = stickyBody(reduction);
    expect(body).toContain(
      "outside the scope of this re-review and not posted",
    );
    expect(body).toContain("Out-of-delta findings not posted");
    expect(body).toContain("<details>");
    expect(body).toContain("src/untouched.ts:2");
  });

  test("a round 2 finding on an added line in the fix diff is posted inline", () => {
    const reduction = reduceReview(
      incrementalInput({
        rawFindings: [
          makeRawFinding({
            file: "src/app.ts",
            line_start: 3,
            line_end: 3,
            category: "security",
            evidence: "new regression on an added line",
          }),
        ],
      }),
    );
    const review = createReview(reduction);
    expect(review?.comments).toHaveLength(1);
    expect(review?.comments[0]).toMatchObject({
      path: "src/app.ts",
      line: 3,
      side: "RIGHT",
    });
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(0);
    expect(reduction.disposition.importantCount).toBe(1);
  });

  test("a valid RIGHT enabling_diff_line allows an out-of-delta anchor and posts at the enabling line", () => {
    const reduction = reduceReview(
      incrementalInput({
        rawFindings: [
          makeRawFinding({
            file: "src/unrelated.ts",
            line_start: 1,
            line_end: 1,
            category: "security",
            evidence: "unrelated location affected by an added line",
            enabling_diff_line: {
              file: "src/app.ts",
              side: "RIGHT",
              line: 2,
            },
          }),
        ],
      }),
    );
    const review = createReview(reduction);
    expect(review?.comments).toHaveLength(1);
    expect(review?.comments[0]).toMatchObject({
      path: "src/app.ts",
      line: 2,
      side: "RIGHT",
    });
    expect(review?.comments[0]!.body).toContain("[src/unrelated.ts:1]");
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(0);
    expect(reduction.disposition.importantCount).toBe(1);
  });

  test("a valid LEFT enabling_diff_line allows an out-of-delta anchor and posts on the LEFT side", () => {
    const removalDiff = parseUnifiedDiff(REMOVAL_DIFF);
    const reduction = reduceReview(
      incrementalInput({
        rawFindings: [
          makeRawFinding({
            file: "src/elsewhere.ts",
            line_start: 1,
            line_end: 1,
            category: "security",
            evidence: "removed line enables the issue elsewhere",
            enabling_diff_line: {
              file: "src/removed.ts",
              side: "LEFT",
              line: 1,
            },
          }),
        ],
        fullDiff: removalDiff,
        fixDiff: removalDiff,
      }),
    );
    const review = createReview(reduction);
    expect(review?.comments).toHaveLength(1);
    expect(review?.comments[0]).toMatchObject({
      path: "src/removed.ts",
      line: 1,
      side: "LEFT",
    });
    expect(reduction.disposition.importantCount).toBe(1);
  });

  test.each([
    ["RIGHT context line", "RIGHT", 1],
    ["LEFT added line", "LEFT", 2],
    ["RIGHT nonexistent line", "RIGHT", 999],
  ] as const)(
    "an invalid enabling_diff_line (%s) leaves the finding deferred",
    (_label, side, line) => {
      const reduction = reduceReview(
        incrementalInput({
          rawFindings: [
            makeRawFinding({
              file: "src/app.ts",
              line_start: 5,
              line_end: 5,
              category: "security",
              evidence: "context line with bogus enabling evidence",
              enabling_diff_line: { file: "src/app.ts", side, line },
            }),
          ],
        }),
      );
      expect(createReview(reduction)).toBeUndefined();
      expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(1);
      const deferred = reduction.nextLedger.findings.find(
        (finding) => finding.file === "src/app.ts",
      );
      expect(deferred?.status).toBe("deferred");
      expect(deferred?.deferred_reason).toBe("out_of_delta");
      expect(reduction.disposition.importantCount).toBe(0);
    },
  );

  test("round 1 is not delta-limited, while Pre-existing still never posts inline", () => {
    const fullDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${UNTOUCHED_DIFF}`);
    const outcome = toReviewOutcome(
      {
        findings: [
          makeRawFinding({
            file: "src/outside.ts",
            line_start: 7,
            line_end: 7,
            category: "security",
            evidence: "round 1 finding outside the PR diff",
          }),
          makeRawFinding({
            file: "src/app.ts",
            line_start: 2,
            line_end: 2,
            category: "performance",
            severity: "Pre-existing",
            evidence: "old issue in the diff",
          }),
        ],
        verifications: [],
      },
      fullDiff,
    );
    const reduction = reduceReview({
      ledger: makeLedger(),
      pr: defaultPr({ headSha: "head-sha", eventAction: "opened" }),
      config: defaultConfig(),
      gate: defaultGate({
        headSha: "head-sha",
        changeHash: fullDiff.changeHash,
      }),
      outcome,
      fullDiff,
      fixDiff: null,
      existingThreads: [],
    });
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(0);
    const important = reduction.nextLedger.findings.find(
      (finding) => finding.file === "src/outside.ts",
    );
    expect(important?.status).toBe("open");
    expect(reduction.disposition.importantCount).toBe(1);
    // The out-of-diff Important cannot be attached inline; it stays in the sticky summary.
    expect(createReview(reduction)).toBeUndefined();
    const preExisting = reduction.nextLedger.findings.find(
      (finding) => finding.severity === "Pre-existing",
    );
    expect(preExisting?.status).toBe("deferred");
    expect(preExisting?.deferred_reason).toBe("pre_existing");
  });

  test("closed-set verification of an old finding is not delta-gated", () => {
    const existing = existingOpenFinding();
    const reduction = reduceReview(
      incrementalInput({
        ledger: makeLedger({
          round: 1,
          last_reviewed_head_sha: "old-head",
          last_reviewed_change_hash: "old-hash",
          findings: [existing],
        }),
        rawVerifications: [
          {
            fingerprint: existing.fingerprint,
            verdict: "NOT_FIXED",
            evidence: "still present outside the fix diff",
          },
        ],
      }),
    );
    const finding = reduction.nextLedger.findings.find(
      (entry) => entry.fingerprint === existing.fingerprint,
    );
    expect(finding?.status).toBe("open");
    expect(finding?.fix_attempts).toBe(1);
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(0);
    expect(reduction.disposition.importantCount).toBe(1);
    expect(reduction.disposition.verdict).toBe("fail");
  });
});

describe("anchor gate publish outputs", () => {
  test("review_suppressed_count sums repeat and out-of-delta suppressed findings", async () => {
    const fullDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${UNTOUCHED_DIFF}`);
    const existingFp = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: ["value.foo();"],
    });
    const existingFinding: LedgerFinding = {
      fingerprint: existingFp,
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
      anchor_hash: anchorHash(["value.foo();"]),
      summary: "value.foo() dereferences maybe()",
    };
    const state = makeState({
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-sha",
        changeHash: fullDiff.changeHash,
      }),
      pr: defaultPr({ eventAction: "synchronize" }),
      ledgerBefore: makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
        findings: [existingFinding],
      }),
      fullDiffIndex: fullDiff,
      fixDiffIndex: sampleDiff,
    });
    const github = new InMemoryGitHubPort();
    const store = new MemoryStateStore();
    store.state = state;
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: JSON.stringify({
          findings: [
            {
              file: "src/app.ts",
              line_start: 3,
              line_end: 3,
              category: "correctness",
              severity: "Important",
              confidence: 0.9,
              evidence: "value.foo() dereferences maybe()",
              root_cause_class: "missing-null-check",
            },
            {
              file: "src/untouched.ts",
              line_start: 2,
              line_end: 2,
              category: "security",
              severity: "Important",
              confidence: 0.9,
              evidence: "out-of-delta issue",
              root_cause_class: "missing-null-check",
            },
          ],
          verifications: [
            {
              fingerprint: existingFp,
              verdict: "NOT_FIXED",
              evidence: "still present",
            },
          ],
        }),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    expect(result.outputs.review_important_count).toBe("1");
    expect(result.outputs.review_suppressed_count).toBe("2");
    const ledger = JSON.parse(result.outputs.review_ledger);
    expect(ledger.totals.suppressed_repeats).toBe(1);
    expect(ledger.totals.out_of_delta_suppressed).toBe(1);
  });

  test("review_suppressed_count includes out-of-delta suppressed findings and sticky shows the folded list", async () => {
    const untouched = parseUnifiedDiff(UNTOUCHED_DIFF);
    const fullDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${UNTOUCHED_DIFF}`);
    const state = makeState({
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-sha",
        changeHash: fullDiff.changeHash,
      }),
      pr: defaultPr({ eventAction: "synchronize" }),
      ledgerBefore: makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
      }),
      fullDiffIndex: fullDiff,
      fixDiffIndex: sampleDiff,
    });
    expect(untouched.files).toBeDefined();
    const github = new InMemoryGitHubPort();
    const store = new MemoryStateStore();
    store.state = state;
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: JSON.stringify({
          findings: [
            {
              file: "src/untouched.ts",
              line_start: 2,
              line_end: 2,
              category: "security",
              severity: "Important",
              confidence: 0.9,
              evidence: "out-of-delta issue",
              root_cause_class: "missing-null-check",
            },
          ],
          verifications: [],
        }),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    expect(result.outputs.review_verdict).toBe("pass");
    expect(result.outputs.review_round).toBe("2");
    expect(result.outputs.review_important_count).toBe("0");
    expect(result.outputs.review_suppressed_count).toBe("1");
    const ledger = JSON.parse(result.outputs.review_ledger);
    expect(ledger.totals.out_of_delta_suppressed).toBe(1);
    expect(ledger.totals.suppressed_repeats).toBe(0);
    expect(
      github.writes.filter(
        (write) => write.method === "createPullRequestReview",
      ),
    ).toHaveLength(0);
    const sticky = github.writes.find(
      (write) => write.method === "createIssueComment",
    );
    expect(sticky).toBeDefined();
    const body = sticky!.args[1] as string;
    expect(body).toContain(
      "outside the scope of this re-review and not posted",
    );
    expect(body).toContain("src/untouched.ts:2");
    expect(body).toContain("<details>");
  });
});
