import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import {
  anchorHash,
  computeFingerprint,
  fileCategoryKey,
} from "../../src/review/fingerprint";
import { runPublishReview } from "../../src/review/publish-review";
import { reduceReview, toReviewOutcome } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type { RawFinding } from "../../src/review/schema";
import type {
  DiffIndex,
  Ledger,
  LedgerFinding,
  ReviewOutcome,
} from "../../src/review/types";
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

const primaryAnchor = ["value.foo();"];
const fpPrimary = computeFingerprint({
  file: "src/app.ts",
  category: "correctness",
  anchorLines: primaryAnchor,
});

const UNTOUCHED_DIFF = `diff --git a/src/untouched.ts b/src/untouched.ts
index 1111111..2222222 100644
--- a/src/untouched.ts
+++ b/src/untouched.ts
@@ -1,2 +1,3 @@
+export const added = 1;
 export const keep = 2;
 export const end = 3;
`;

function finding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: fpPrimary,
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
    anchor_hash: anchorHash(primaryAnchor),
    summary: "value.foo() dereferences maybe()",
    ...overrides,
  };
}

function incrementalInput(
  rawFindings: RawFinding[],
  options: {
    ledger?: Ledger;
    rawVerifications?: Array<{
      fingerprint: string;
      verdict: "FIXED" | "NOT_FIXED" | "DISMISSED_BY_REPLY";
      evidence: string;
    }>;
    fullDiff?: DiffIndex;
    fixDiff?: DiffIndex | null;
  } = {},
): ReduceInput {
  const fixDiff =
    options.fixDiff === undefined
      ? parseUnifiedDiff(SAMPLE_DIFF)
      : options.fixDiff;
  const fullDiff = options.fullDiff ?? parseUnifiedDiff(SAMPLE_DIFF);
  const outcome: ReviewOutcome = toReviewOutcome(
    {
      findings: rawFindings,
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
        findings: [finding()],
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
    fullDiff: fixDiff ? fullDiff : null,
    fixDiff,
    existingThreads: [],
  };
}

function createReviewComments(reduction: ReturnType<typeof reduceReview>) {
  const review = reduction.actions.find(
    (action) => action.type === "create-review",
  );
  return review && review.type === "create-review" ? review.comments : [];
}

describe("dedup merging and suppressed counts", () => {
  test("an open finding re-reported at a changed anchor inside the delta updates the record without a new inline", () => {
    const raw = makeRawFinding({
      file: "src/app.ts",
      line_start: 2,
      line_end: 2,
      evidence: "maybe() may be null",
    });
    const reduction = reduceReview(incrementalInput([raw]));
    expect(reduction.nextLedger.findings).toHaveLength(1);
    const updated = reduction.nextLedger.findings[0]!;
    expect(updated.status).toBe("open");
    expect(updated.line_start).toBe(2);
    expect(updated.anchor_hash).toBe(anchorHash(["const value = maybe();"]));
    expect(updated.last_seen_round).toBe(2);
    expect(updated.fix_attempts).toBe(1);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(0);
    expect(createReviewComments(reduction)).toHaveLength(0);
  });

  test("a changed anchor outside the fix diff is suppressed as a repeat", () => {
    const fullDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${UNTOUCHED_DIFF}`);
    const fixDiff = parseUnifiedDiff(SAMPLE_DIFF);
    const ledger = makeLedger({
      round: 1,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: "old-hash",
      findings: [
        finding({
          fingerprint: computeFingerprint({
            file: "src/untouched.ts",
            category: "correctness",
            anchorLines: ["old code"],
          }),
          file: "src/untouched.ts",
          line_start: 1,
          anchor_hash: anchorHash(["old code"]),
        }),
      ],
    });
    const raw = makeRawFinding({
      file: "src/untouched.ts",
      line_start: 2,
      line_end: 2,
      evidence: "keep is mishandled",
    });
    const reduction = reduceReview(
      incrementalInput([raw], { ledger, fullDiff, fixDiff }),
    );
    expect(reduction.nextLedger.findings).toHaveLength(1);
    expect(reduction.nextLedger.findings[0]!.line_start).toBe(1);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(createReviewComments(reduction)).toHaveLength(0);
  });

  test("a dismissed finding does not reopen when the code did not change", () => {
    const ledger = makeLedger({
      round: 1,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: "old-hash",
      findings: [finding({ status: "dismissed" })],
    });
    const reduction = reduceReview(
      incrementalInput([makeRawFinding()], { ledger }),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("dismissed");
    expect(reduction.nextLedger.findings[0]!.line_start).toBe(3);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(createReviewComments(reduction)).toHaveLength(0);
    expect(reduction.disposition.verdict).toBe("pass");
  });

  test("a dismissed finding with a changed anchor outside the fix diff does not reopen", () => {
    const fullDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${UNTOUCHED_DIFF}`);
    const fixDiff = parseUnifiedDiff(SAMPLE_DIFF);
    const ledger = makeLedger({
      round: 1,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: "old-hash",
      findings: [
        finding({
          status: "dismissed",
          fingerprint: computeFingerprint({
            file: "src/untouched.ts",
            category: "correctness",
            anchorLines: ["old code"],
          }),
          file: "src/untouched.ts",
          line_start: 1,
          anchor_hash: anchorHash(["old code"]),
        }),
      ],
    });
    const raw = makeRawFinding({
      file: "src/untouched.ts",
      line_start: 2,
      line_end: 2,
    });
    const reduction = reduceReview(
      incrementalInput([raw], { ledger, fullDiff, fixDiff }),
    );
    expect(reduction.nextLedger.findings[0]!.status).toBe("dismissed");
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(createReviewComments(reduction)).toHaveLength(0);
  });

  test.each(["dismissed", "fixed"] as const)(
    "a %s finding is reopened when the anchor changed inside the fix diff",
    (status) => {
      const ledger = makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
        findings: [
          finding({
            status,
            fingerprint: computeFingerprint({
              file: "src/app.ts",
              category: "correctness",
              anchorLines: ["old code"],
            }),
            line_start: 1,
            anchor_hash: anchorHash(["old code"]),
          }),
        ],
      });
      const raw = makeRawFinding({ file: "src/app.ts", line_start: 3 });
      const reduction = reduceReview(incrementalInput([raw], { ledger }));
      expect(reduction.nextLedger.findings).toHaveLength(1);
      const reopened = reduction.nextLedger.findings[0]!;
      expect(reopened.status).toBe("open");
      expect(reopened.first_seen_round).toBe(1);
      expect(reopened.last_seen_round).toBe(2);
      expect(reopened.fingerprint).toBe(fpPrimary);
      expect(reopened.anchor_hash).toBe(anchorHash(primaryAnchor));
      expect(reopened.line_start).toBe(3);
      expect(reduction.nextLedger.totals.suppressed_repeats).toBe(0);
      const comments = createReviewComments(reduction);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.fingerprint).toBe(fpPrimary);
      expect(reduction.disposition.verdict).toBe("fail");
    },
  );

  test("a new category on the same file is not deduplicated", () => {
    const raw = makeRawFinding({
      file: "src/app.ts",
      line_start: 2,
      line_end: 2,
      category: "security",
      evidence: "security issue at the same file",
    });
    const reduction = reduceReview(incrementalInput([raw]));
    expect(reduction.nextLedger.findings).toHaveLength(2);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(0);
    const comments = createReviewComments(reduction);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.fingerprint).toBe(
      computeFingerprint({
        file: "src/app.ts",
        category: "security",
        anchorLines: ["const value = maybe();"],
      }),
    );
    expect(fileCategoryKey("src/app.ts", "security")).not.toBe(
      fileCategoryKey("src/app.ts", "correctness"),
    );
  });

  test("a new file with the same category is not deduplicated", () => {
    const combined = `${SAMPLE_DIFF}${OTHER_FILE_DIFF}`;
    const diff = parseUnifiedDiff(combined);
    const raw = makeRawFinding({
      file: "src/other.ts",
      line_start: 1,
      line_end: 1,
      category: "correctness",
      evidence: "new file issue",
    });
    const reduction = reduceReview(
      incrementalInput([raw], { fullDiff: diff, fixDiff: diff }),
    );
    expect(reduction.nextLedger.findings).toHaveLength(2);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(0);
    const comments = createReviewComments(reduction);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.path).toBe("src/other.ts");
  });

  test("suppressed_repeats and out_of_delta_suppressed add up to review_suppressed_count", () => {
    const fullDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${UNTOUCHED_DIFF}`);
    const fixDiff = parseUnifiedDiff(SAMPLE_DIFF);
    const reduction = reduceReview(
      incrementalInput(
        [
          makeRawFinding({ file: "src/app.ts", line_start: 3, line_end: 3 }),
          makeRawFinding({
            file: "src/untouched.ts",
            line_start: 2,
            line_end: 2,
            category: "security",
            evidence: "new out-of-delta issue",
          }),
        ],
        { fullDiff, fixDiff },
      ),
    );
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(1);
    expect(reduction.disposition).toMatchObject({
      suppressedCount: 2,
      importantCount: 1,
    });
    const deferred = reduction.nextLedger.findings.find(
      (entry) => entry.file === "src/untouched.ts",
    );
    expect(deferred?.status).toBe("deferred");
    expect(deferred?.deferred_reason).toBe("out_of_delta");
  });
});

describe("publish-suppressed outputs", () => {
  test("review_suppressed_count matches the ledger totals after a repeat round", async () => {
    const diff = parseUnifiedDiff(SAMPLE_DIFF);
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
        findings: [finding()],
      }),
      fixDiffIndex: diff,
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
              evidence: "repeat of the same issue",
              root_cause_class: "missing-null-check",
            },
          ],
          verifications: [
            {
              fingerprint: fpPrimary,
              verdict: "NOT_FIXED",
              evidence: "still present",
            },
          ],
        }),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    const parsed = JSON.parse(result.outputs.review_ledger);
    expect(parsed.totals.suppressed_repeats).toBe(1);
    expect(parsed.totals.out_of_delta_suppressed).toBe(0);
    expect(result.outputs.review_suppressed_count).toBe("1");
    expect(result.outputs.review_important_count).toBe("1");
    expect(result.outputs.review_round).toBe("2");
    expect(
      github.writes.filter(
        (write) => write.method === "createPullRequestReview",
      ),
    ).toHaveLength(0);
  });
});
