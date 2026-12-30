import { describe, expect, test } from "bun:test";
import { isLineInHunks, parseUnifiedDiff } from "../../src/review/diff";
import { findingMarker, STICKY_MARKER } from "../../src/review/formatter";
import { parseLedgerFromComment } from "../../src/review/ledger";
import { reduceReview, toReviewOutcome } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type { Finding, Ledger } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  makeLedger,
  makeOutcome,
  makeRawFinding,
  SAMPLE_DIFF,
} from "./fakes";

const diff = parseUnifiedDiff(SAMPLE_DIFF);

function input(
  outcome: ReduceInput["outcome"],
  overrides: Partial<ReduceInput> = {},
): ReduceInput {
  return {
    ledger: makeLedger(),
    pr: defaultPr(),
    config: defaultConfig(),
    gate: defaultGate(),
    outcome,
    fullDiff: diff,
    fixDiff: null,
    existingThreads: [],
    ...overrides,
  };
}

function outcomeFindings(outcome: ReducingOutcome): Finding[] {
  return outcome.findings;
}
type ReducingOutcome = NonNullable<ReduceInput["outcome"]>;

describe("reducer round 1", () => {
  test("one Important finding posts one inline review and updates the sticky ledger", () => {
    const outcome = makeOutcome([makeRawFinding()]);
    const reduction = reduceReview(input(outcome));

    expect(reduction.nextLedger.round).toBe(1);
    expect(reduction.nextLedger.last_reviewed_head_sha).toBe("head-sha");
    expect(reduction.nextLedger.findings).toHaveLength(1);
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.severity).toBe("Important");
    expect(finding.status).toBe("open");
    expect(finding.first_seen_round).toBe(1);
    expect(finding.line_start).toBe(3);
    expect(reduction.disposition).toMatchObject({
      verdict: "fail",
      exitCode: 0,
      round: 1,
      importantCount: 1,
      nitCount: 0,
      suppressedCount: 0,
    });

    expect(reduction.actions.map((action) => action.type)).toEqual([
      "create-review",
      "upsert-sticky",
    ]);
    const createReview = reduction.actions[0];
    if (createReview?.type !== "create-review")
      throw new Error("expected review");
    expect(createReview.commitId).toBe("head-sha");
    expect(createReview.comments).toHaveLength(1);
    const comment = createReview.comments[0]!;
    expect(comment.path).toBe("src/app.ts");
    expect(comment.line).toBe(3);
    expect(comment.side).toBe("RIGHT");
    expect(comment.fingerprint).toBe(finding.fingerprint);
    expect(comment.body.startsWith(findingMarker(finding.fingerprint))).toBe(
      true,
    );
    expect(comment.body).toContain("without a null check");

    const sticky = reduction.actions[1];
    if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.marker).toBe(STICKY_MARKER);
    expect(sticky.body.startsWith(`${STICKY_MARKER}\n`)).toBe(true);
    expect(sticky.body).toContain("`fail`");
    expect(sticky.body).toContain("src/app.ts:3");
    const parsed = parseLedgerFromComment(sticky.body);
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.ledger.round).toBe(1);
    expect(parsed.ledger.findings).toEqual(reduction.nextLedger.findings);
  });

  test("enforce mode fails when an Important finding is open", () => {
    const outcome = makeOutcome([makeRawFinding()]);
    const reduction = reduceReview(
      input(outcome, { config: defaultConfig({ mode: "enforce" }) }),
    );
    expect(reduction.disposition.verdict).toBe("fail");
    expect(reduction.disposition.exitCode).toBe(1);
  });

  test("two Important findings are batched into one review with two comments", () => {
    const outcome = makeOutcome([
      makeRawFinding(),
      makeRawFinding({
        file: "src/other.ts",
        line_start: 1,
        category: "security",
        evidence: "other.ts exports a secret",
      }),
    ]);
    const twoFileDiff = parseUnifiedDiff(`${SAMPLE_DIFF}${OTHER}`);
    const reduction = reduceReview(input(outcome, { fullDiff: twoFileDiff }));
    const reviews = reduction.actions.filter(
      (action) => action.type === "create-review",
    );
    expect(reviews).toHaveLength(1);
    const review = reviews[0]!;
    if (review.type !== "create-review") throw new Error("expected review");
    expect(review.comments).toHaveLength(2);
    expect(reduction.nextLedger.findings).toHaveLength(2);
    expect(reduction.disposition.importantCount).toBe(2);
  });

  test("post_inline=false posts no review threads and keeps findings in the summary", () => {
    const outcome = makeOutcome([makeRawFinding()]);
    const reduction = reduceReview(
      input(outcome, { config: defaultConfig({ postInline: false }) }),
    );
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    )!;
    if (sticky.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).toContain("src/app.ts:3");
    expect(sticky.body).toContain(
      "missing-null-check".length > 0 ? "Important" : "",
    );
    expect(reduction.disposition.verdict).toBe("fail");
  });

  test("nits are never inline and are capped by maxNits", () => {
    const nits = [
      makeRawFinding({
        line_start: 2,
        category: "style",
        severity: "Nit",
        evidence: "first nit",
      }),
      makeRawFinding({
        line_start: 3,
        category: "maintainability",
        severity: "Nit",
        evidence: "second nit",
      }),
      makeRawFinding({
        line_start: 4,
        category: "other",
        severity: "Nit",
        evidence: "third nit",
      }),
    ];
    const outcome = makeOutcome(nits);
    const reduction = reduceReview(
      input(outcome, { config: defaultConfig({ maxNits: 2 }) }),
    );
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition.nitCount).toBe(2);
    expect(reduction.disposition.verdict).toBe("pass");
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    )!;
    if (sticky.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).toContain("first nit");
    expect(sticky.body).toContain("second nit");
    expect(sticky.body).not.toContain("third nit");
  });

  test("maxNits=0 hides all nits", () => {
    const outcome = makeOutcome([
      makeRawFinding({ severity: "Nit", category: "style", line_start: 2 }),
    ]);
    const reduction = reduceReview(
      input(outcome, { config: defaultConfig({ maxNits: 0 }) }),
    );
    expect(reduction.disposition.nitCount).toBe(0);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    )!;
    if (sticky.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).not.toContain("### Nits");
  });

  test("Pre-existing findings are counted but never inline and do not fail", () => {
    const outcome = makeOutcome([
      makeRawFinding({
        severity: "Pre-existing",
        line_start: 2,
        category: "performance",
        evidence: "old issue",
      }),
    ]);
    const reduction = reduceReview(input(outcome));
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.status).toBe("deferred");
    expect(finding.deferred_reason).toBe("pre_existing");
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition.verdict).toBe("pass");
    expect(reduction.disposition.importantCount).toBe(0);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    )!;
    if (sticky.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).toContain("Pre-existing | 1");
  });

  test("filters low-confidence findings", () => {
    const outcome = makeOutcome([makeRawFinding({ confidence: 0.79 })]);
    const reduction = reduceReview(input(outcome));
    expect(reduction.nextLedger.findings).toHaveLength(0);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(0);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition.verdict).toBe("pass");
  });

  test("deduplicates repeated findings in the same round", () => {
    const outcome = makeOutcome([makeRawFinding(), makeRawFinding()]);
    const reduction = reduceReview(input(outcome));
    expect(reduction.nextLedger.findings).toHaveLength(1);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
  });

  test("does not repost an existing open finding and counts it as suppressed", () => {
    const first = makeOutcome([makeRawFinding()]);
    const finding = first.findings[0]!;
    const existingLedger: Ledger = makeLedger({
      round: 1,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: "old-hash",
      findings: [
        {
          fingerprint: finding.fingerprint,
          file: finding.file,
          category: finding.category,
          severity: "Important",
          status: "open",
          first_seen_round: 1,
          last_seen_round: 1,
          fix_attempts: 0,
          followup_replies: 0,
          line_start: 3,
          line_end: 3,
        },
      ],
    });
    const reduction = reduceReview(
      input(first, {
        ledger: existingLedger,
        gate: defaultGate({
          reason: "run-incremental",
          trigger: "synchronize",
        }),
        pr: defaultPr({ eventAction: "synchronize" }),
      }),
    );
    expect(reduction.nextLedger.findings).toHaveLength(1);
    expect(reduction.nextLedger.findings[0]!.last_seen_round).toBe(2);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition.verdict).toBe("fail");
    expect(reduction.disposition.importantCount).toBe(1);
  });

  test("a stale head yields skipped with zero actions and an unchanged ledger", () => {
    const ledger = makeLedger({ round: 2 });
    const outcome = makeOutcome([makeRawFinding()]);
    const reduction = reduceReview(input(outcome, { ledger, staleHead: true }));
    expect(reduction.actions).toEqual([]);
    expect(reduction.nextLedger).toEqual(ledger);
    expect(reduction.disposition).toMatchObject({
      verdict: "skipped",
      exitCode: 0,
      stale: true,
    });
  });

  test("outcome null without shouldRun returns skipped with no actions", () => {
    const ledger = makeLedger({ round: 1 });
    const reduction = reduceReview(
      input(null, {
        ledger,
        gate: defaultGate({ shouldRun: false, reason: "draft" }),
      }),
    );
    expect(reduction.actions).toEqual([]);
    expect(reduction.nextLedger).toEqual(ledger);
    expect(reduction.disposition.verdict).toBe("skipped");
    expect(reduction.disposition.exitCode).toBe(0);
  });

  test("unified diff parsing extracts hunks, added lines and a stable change hash", () => {
    expect(Object.keys(diff.files)).toEqual(["src/app.ts"]);
    const file = diff.files["src/app.ts"]!;
    expect(file.status).toBe("modified");
    expect(file.added).toEqual([2, 3, 4]);
    expect(file.removed).toEqual([]);
    expect(file.hunks).toEqual([
      { oldStart: 1, oldCount: 4, newStart: 1, newCount: 7 },
    ]);
    expect(file.newLines["3"]).toBe("value.foo();");
    expect(isLineInHunks(diff, "src/app.ts", 3)).toBe(true);
    expect(isLineInHunks(diff, "src/app.ts", 5)).toBe(true);
    expect(isLineInHunks(diff, "src/app.ts", 50)).toBe(false);
    expect(isLineInHunks(diff, "missing.ts", 3)).toBe(false);
    expect(parseUnifiedDiff(SAMPLE_DIFF).changeHash).toBe(diff.changeHash);
    expect(parseUnifiedDiff(`${SAMPLE_DIFF}${OTHER}`).changeHash).not.toBe(
      diff.changeHash,
    );
  });

  test("maps raw findings to domain findings with fingerprints from diff anchors", () => {
    const outcome = toReviewOutcome(
      {
        findings: [makeRawFinding({ line_end: 4 })],
        verifications: [],
      },
      diff,
    );
    const finding = outcome.findings[0]!;
    expect(finding.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(finding.anchorHash).toMatch(/^[0-9a-f]{64}$/);
    expect(finding.inDiff).toBe(true);
    expect(finding.lineEnd).toBe(4);
    expect(outcomeFindings(outcome)).toHaveLength(1);
  });
});

const OTHER = `diff --git a/src/other.ts b/src/other.ts
index 3333333..4444444 100644
--- a/src/other.ts
+++ b/src/other.ts
@@ -1,2 +1,3 @@
+export const other = 1;
 export const keep = 2;
 export const end = 3;
`;
