import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import {
  anchorHash,
  computeFingerprint,
  fileCategoryKey,
} from "../../src/review/fingerprint";
import { reduceReview, toReviewOutcome } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  makeLedger,
  makeRawFinding,
} from "./fakes";

const DRIFT_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,3 +10,4 @@
+const inserted = 1;
 const value = maybe();
 value.foo();
 export function run() {
`;

const CONTEXT_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,6 @@
 import { x } from "./x";
+const contextA = 1;
+const contextB = 2;
 const value = maybe();
 value.foo();
 export function run() {
`;

const anchorLines = ["value.foo();"];
const fp = computeFingerprint({
  file: "src/app.ts",
  category: "correctness",
  anchorLines,
});

function openLedger(overrides: Partial<LedgerFinding> = {}): Ledger {
  return makeLedger({
    round: 1,
    last_reviewed_head_sha: "old-head",
    last_reviewed_change_hash: "old-hash",
    findings: [
      {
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
        anchor_hash: anchorHash(anchorLines),
        summary: "value.foo() dereferences maybe()",
        ...overrides,
      },
    ],
  });
}

function driftInput(
  diffText: string,
  line: number,
  ledger: Ledger = openLedger(),
): { input: ReduceInput; outcomeFingerprint: string } {
  const diff = parseUnifiedDiff(diffText);
  const outcome = toReviewOutcome(
    {
      findings: [
        makeRawFinding({
          file: "src/app.ts",
          line_start: line,
          line_end: line,
        }),
      ],
      verifications: [
        { fingerprint: fp, verdict: "NOT_FIXED", evidence: "still present" },
      ],
    },
    diff,
  );
  return {
    outcomeFingerprint: outcome.findings[0]!.fingerprint,
    input: {
      ledger,
      pr: defaultPr({ headSha: "new-head", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "new-head",
        changeHash: diff.changeHash,
      }),
      outcome,
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [],
    },
  };
}

describe("fingerprint stability under line and context drift", () => {
  test("the same anchor moved to a new line keeps its fingerprint", () => {
    const { outcomeFingerprint } = driftInput(DRIFT_DIFF, 12);
    expect(outcomeFingerprint).toBe(fp);
  });

  test("changed context lines around an unchanged anchor keep the fingerprint", () => {
    const { outcomeFingerprint } = driftInput(CONTEXT_DIFF, 5);
    expect(outcomeFingerprint).toBe(fp);
  });

  test("indentation and trailing whitespace inside the anchor do not change it", () => {
    expect(
      computeFingerprint({
        file: "src/app.ts",
        category: "correctness",
        anchorLines: ["    value.foo();   "],
      }),
    ).toBe(fp);
  });

  test("different anchor content or category yields a different fingerprint", () => {
    expect(
      computeFingerprint({
        file: "src/app.ts",
        category: "correctness",
        anchorLines: ["value.bar();"],
      }),
    ).not.toBe(fp);
    expect(
      computeFingerprint({
        file: "src/app.ts",
        category: "security",
        anchorLines,
      }),
    ).not.toBe(fp);
    expect(fileCategoryKey("src/app.ts", "correctness")).not.toBe(
      fileCategoryKey("src/app.ts", "security"),
    );
  });

  test("a line-drifted repeat is suppressed without a new inline comment", () => {
    const { input } = driftInput(DRIFT_DIFF, 12);
    const reduction = reduceReview(input);

    expect(reduction.nextLedger.findings).toHaveLength(1);
    const finding = reduction.nextLedger.findings[0]!;
    expect(finding.fingerprint).toBe(fp);
    expect(finding.status).toBe("open");
    expect(finding.last_seen_round).toBe(2);
    expect(finding.fix_attempts).toBe(1);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition).toMatchObject({
      verdict: "fail",
      importantCount: 1,
      round: 2,
    });
  });

  test("a context-changed repeat at a shifted line is also suppressed", () => {
    const { input } = driftInput(CONTEXT_DIFF, 5);
    const reduction = reduceReview(input);
    expect(reduction.nextLedger.findings).toHaveLength(1);
    expect(reduction.nextLedger.totals.suppressed_repeats).toBe(1);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
  });
});
