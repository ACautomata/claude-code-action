import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { formatInlineComment } from "../../src/review/formatter";
import { computeFingerprint } from "../../src/review/fingerprint";
import { reduceReview, toReviewOutcome } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type { LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  makeLedger,
  makeOutcome,
  makeRawFinding,
  OTHER_FILE_DIFF,
  SAMPLE_DIFF,
} from "./fakes";

const combinedDiffText = `${SAMPLE_DIFF}${OTHER_FILE_DIFF}`;
const combinedDiff = parseUnifiedDiff(combinedDiffText);

function reviewInput(
  rawFindings: Parameters<typeof makeOutcome>[0],
  overrides: Partial<ReduceInput> = {},
): ReduceInput {
  return {
    ledger: makeLedger(),
    pr: defaultPr({ headSha: "head-sha", eventAction: "opened" }),
    config: defaultConfig(),
    gate: defaultGate({
      headSha: "head-sha",
      changeHash: combinedDiff.changeHash,
    }),
    outcome: makeOutcome(rawFindings, { diff: combinedDiff }),
    fullDiff: combinedDiff,
    fixDiff: null,
    existingThreads: [],
    ...overrides,
  };
}

function createReview(actions: ReturnType<typeof reduceReview>["actions"]) {
  const review = actions.find((action) => action.type === "create-review");
  return review && review.type === "create-review" ? review : undefined;
}

function firstOpenImportant(ledger: { findings: LedgerFinding[] }) {
  return ledger.findings.filter(
    (finding) => finding.severity === "Important" && finding.status === "open",
  );
}

describe("same-class instance aggregation", () => {
  test("findings with the same root cause class merge into one inline comment with links to the other instances", () => {
    const rawApp = makeRawFinding({
      file: "src/app.ts",
      line_start: 3,
      line_end: 3,
      category: "correctness",
      root_cause_class: "missing-null-check",
      evidence: "value.foo() dereferences maybe()",
    });
    const rawOther = makeRawFinding({
      file: "src/other.ts",
      line_start: 1,
      line_end: 1,
      category: "correctness",
      root_cause_class: "missing-null-check",
      evidence: "other constant is also missing the guard",
    });
    const input = reviewInput([rawOther, rawApp]);
    const reduction = reduceReview(input);

    const review = createReview(reduction.actions);
    expect(review?.comments).toHaveLength(1);
    const comment = review!.comments[0]!;
    expect(comment.path).toBe("src/app.ts");
    expect(comment.line).toBe(3);
    expect(comment.body).toContain(
      "https://github.com/owner/repo/blob/head-sha/src/other.ts#L1",
    );
    expect(comment.body).toContain("- [src/other.ts:1]");

    const openImportant = firstOpenImportant(reduction.nextLedger);
    expect(openImportant).toHaveLength(1);
    expect(openImportant[0]!.file).toBe("src/app.ts");
    expect(openImportant[0]!.instances).toEqual([
      { file: "src/other.ts", lineStart: 1, lineEnd: 1 },
    ]);
    const secondary = reduction.nextLedger.findings.find(
      (finding) => finding.file === "src/other.ts",
    );
    expect(secondary?.status).toBe("deferred");
    expect(secondary?.deferred_reason).toBeUndefined();
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(0);
    expect(reduction.nextLedger.totals.out_of_delta_suppressed).toBe(0);
    expect(reduction.disposition.importantCount).toBe(1);

    // formatter and reducer planActions produce the same inline body.
    const primaryFinding = input.outcome!.findings.find(
      (finding) => finding.file === "src/app.ts",
    )!;
    expect(primaryFinding.allInstances).toEqual([
      { file: "src/other.ts", lineStart: 1, lineEnd: 1 },
    ]);
    expect(comment.body).toBe(
      formatInlineComment(primaryFinding, {
        headSha: "head-sha",
        owner: "owner",
        repo: "repo",
        instances: primaryFinding.allInstances,
        existingFingerprints: new Set(),
      }),
    );
  });

  test("findings with different root cause classes stay separate comments", () => {
    const reduction = reduceReview(
      reviewInput([
        makeRawFinding({
          file: "src/app.ts",
          line_start: 3,
          root_cause_class: "missing-null-check",
          evidence: "first",
        }),
        makeRawFinding({
          file: "src/other.ts",
          line_start: 1,
          root_cause_class: "off-by-one",
          evidence: "second",
        }),
      ]),
    );
    expect(createReview(reduction.actions)?.comments).toHaveLength(2);
    expect(firstOpenImportant(reduction.nextLedger)).toHaveLength(2);
  });

  test("the same root cause class in a different category is not merged", () => {
    const reduction = reduceReview(
      reviewInput([
        makeRawFinding({
          file: "src/app.ts",
          line_start: 3,
          category: "correctness",
          root_cause_class: "missing-null-check",
          evidence: "first",
        }),
        makeRawFinding({
          file: "src/other.ts",
          line_start: 1,
          category: "security",
          root_cause_class: "missing-null-check",
          evidence: "second",
        }),
      ]),
    );
    expect(createReview(reduction.actions)?.comments).toHaveLength(2);
    expect(firstOpenImportant(reduction.nextLedger)).toHaveLength(2);
  });

  test("all_instances are deduplicated, exclude the primary anchor and are capped at 20", () => {
    const instances = [
      { file: "src/app.ts", line_start: 3, line_end: 3 },
      { file: "src/other.ts", line_start: 1, line_end: 1 },
      { file: "./src\\other.ts", line_start: 1, line_end: 1 },
      ...Array.from({ length: 25 }, (_, index) => ({
        file: `src/many-${index}.ts`,
        line_start: index + 1,
        line_end: index + 1,
      })),
    ];
    const reduction = reduceReview(
      reviewInput([
        makeRawFinding({
          file: "src/app.ts",
          line_start: 3,
          line_end: 3,
          all_instances: instances,
        }),
      ]),
    );
    const comment = createReview(reduction.actions)!.comments[0]!;
    const instanceBullets = comment.body
      .split("\n")
      .filter((line) => line.startsWith("- ["));
    expect(instanceBullets).toHaveLength(20);
    expect(
      instanceBullets.filter((line) => line.includes("src/other.ts:1")),
    ).toHaveLength(1);
    expect(instanceBullets.some((line) => line.includes("src/app.ts:3"))).toBe(
      false,
    );
    expect(instanceBullets[0]).toContain(
      "https://github.com/owner/repo/blob/head-sha/src/other.ts#L1",
    );
    const primary = firstOpenImportant(reduction.nextLedger)[0]!;
    expect(primary.instances).toHaveLength(20);
  });

  test("instances already tracked as separate ledger findings are omitted from the inline list", () => {
    const existingFp = computeFingerprint({
      file: "src/other.ts",
      category: "correctness",
      anchorLines: ["export const other = 1;"],
    });
    const existing: LedgerFinding = {
      fingerprint: existingFp,
      file: "src/other.ts",
      category: "correctness",
      severity: "Important",
      status: "open",
      first_seen_round: 1,
      last_seen_round: 1,
      fix_attempts: 0,
      followup_replies: 0,
      line_start: 1,
      line_end: 1,
      root_cause_class: "other-issue",
      anchor_hash: "c".repeat(64),
      summary: "existing issue",
    };
    const outcome = toReviewOutcome(
      {
        findings: [
          makeRawFinding({
            file: "src/app.ts",
            line_start: 3,
            line_end: 3,
            category: "correctness",
            root_cause_class: "missing-null-check",
            evidence: "new issue",
            all_instances: [
              { file: "src/other.ts", line_start: 1, line_end: 1 },
              { file: "src/app.ts", line_start: 4, line_end: 4 },
            ],
          }),
        ],
        verifications: [
          {
            fingerprint: existingFp,
            verdict: "NOT_FIXED",
            evidence: "still present",
          },
        ],
      },
      combinedDiff,
    );
    const reduction = reduceReview({
      ledger: makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
        findings: [existing],
      }),
      pr: defaultPr({ headSha: "head-sha", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-sha",
        changeHash: combinedDiff.changeHash,
      }),
      outcome,
      fullDiff: combinedDiff,
      fixDiff: combinedDiff,
      existingThreads: [],
    });
    const comment = createReview(reduction.actions)!.comments[0]!;
    expect(comment.body).toContain("src/app.ts:4");
    expect(comment.body).not.toContain("src/other.ts:1");
    expect(comment.body).toContain(
      "https://github.com/owner/repo/blob/head-sha/src/app.ts#L4",
    );
  });

  test("a merged secondary finding reported again is suppressed as a repeat", () => {
    const rawApp = makeRawFinding({
      file: "src/app.ts",
      line_start: 3,
      line_end: 3,
      category: "correctness",
      root_cause_class: "missing-null-check",
      evidence: "value.foo() dereferences maybe()",
    });
    const rawOther = makeRawFinding({
      file: "src/other.ts",
      line_start: 1,
      line_end: 1,
      category: "correctness",
      root_cause_class: "missing-null-check",
      evidence: "other constant follows same bad pattern",
    });
    const round1 = reduceReview(reviewInput([rawApp, rawOther]));
    const primaryFp = firstOpenImportant(round1.nextLedger)[0]!.fingerprint;
    const secondaryOutcome = toReviewOutcome(
      {
        findings: [rawOther],
        verifications: [
          {
            fingerprint: primaryFp,
            verdict: "NOT_FIXED",
            evidence: "still present",
          },
        ],
      },
      combinedDiff,
    );
    const round2 = reduceReview({
      ledger: { ...round1.nextLedger, round: 1 },
      pr: defaultPr({ headSha: "head-sha", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-sha",
        changeHash: combinedDiff.changeHash,
      }),
      outcome: secondaryOutcome,
      fullDiff: combinedDiff,
      fixDiff: combinedDiff,
      existingThreads: [],
    });
    expect(createReview(round2.actions)).toBeUndefined();
    expect(round2.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(round2.disposition.importantCount).toBe(1);
  });
});
