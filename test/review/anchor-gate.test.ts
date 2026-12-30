import { describe, expect, test } from "bun:test";
import {
  evaluateAnchorGate,
  isAnchorInDiff,
  isEnablingDiffLineValid,
} from "../../src/review/anchor-gate";
import { parseUnifiedDiff } from "../../src/review/diff";
import type { Finding, Side } from "../../src/review/types";

const FIX_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@
 context10
-removed11
+added11
+added12
 context13
@@ -40,2 +41,3 @@
 context41
+added42
 context43
`;

const fixDiff = parseUnifiedDiff(FIX_DIFF);

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    fingerprint: "a".repeat(64),
    file: "src/a.ts",
    category: "correctness",
    severity: "Important",
    confidence: 0.9,
    evidence: "evidence",
    rootCauseClass: "missing-null-check",
    lineStart: 11,
    lineEnd: 11,
    allInstances: [],
    inDiff: true,
    anchorHash: "b".repeat(64),
    ...overrides,
  };
}

function enabling(
  file: string,
  side: Side,
  line: number,
): Finding["enablingDiffLine"] {
  return { file, side, line };
}

describe("evaluateAnchorGate", () => {
  test("round 1 is never restricted by the delta gate", () => {
    expect(
      evaluateAnchorGate(finding({ lineStart: 1, lineEnd: 1 }), fixDiff, 1),
    ).toEqual({ allowed: true, reason: "first_round" });
    expect(evaluateAnchorGate(finding(), null, 1)).toEqual({
      allowed: true,
      reason: "first_round",
    });
  });

  test("round 2 allows findings anchored on added right-side lines across hunks", () => {
    expect(evaluateAnchorGate(finding(), fixDiff, 2)).toEqual({
      allowed: true,
      reason: "in_delta",
    });
    expect(
      evaluateAnchorGate(finding({ lineStart: 11, lineEnd: 12 }), fixDiff, 2),
    ).toEqual({ allowed: true, reason: "in_delta" });
    expect(
      evaluateAnchorGate(finding({ lineStart: 42, lineEnd: 42 }), fixDiff, 2),
    ).toEqual({ allowed: true, reason: "in_delta" });
  });

  test("round 2 rejects anchors on context or untouched lines", () => {
    expect(
      evaluateAnchorGate(finding({ lineStart: 10, lineEnd: 10 }), fixDiff, 2),
    ).toEqual({ allowed: false, reason: "out_of_delta" });
    expect(
      evaluateAnchorGate(finding({ lineStart: 13, lineEnd: 13 }), fixDiff, 2),
    ).toEqual({ allowed: false, reason: "out_of_delta" });
    expect(
      evaluateAnchorGate(
        finding({ file: "src/other.ts", lineStart: 1, lineEnd: 1 }),
        fixDiff,
        2,
      ),
    ).toEqual({ allowed: false, reason: "out_of_delta" });
  });

  test("a missing fix diff defers round 2 findings", () => {
    expect(evaluateAnchorGate(finding(), null, 2)).toEqual({
      allowed: false,
      reason: "out_of_delta",
    });
  });

  test("valid enabling diff lines allow an out-of-diff anchor", () => {
    const enabledByAddedRight = finding({
      file: "src/other.ts",
      lineStart: 1,
      lineEnd: 1,
      enablingDiffLine: enabling("src/a.ts", "RIGHT", 12),
    });
    expect(evaluateAnchorGate(enabledByAddedRight, fixDiff, 2)).toEqual({
      allowed: true,
      reason: "enabling_diff_line",
    });

    const enabledByRemovedLeft = finding({
      file: "src/other.ts",
      lineStart: 1,
      lineEnd: 1,
      enablingDiffLine: enabling("src/a.ts", "LEFT", 11),
    });
    expect(evaluateAnchorGate(enabledByRemovedLeft, fixDiff, 2)).toEqual({
      allowed: true,
      reason: "enabling_diff_line",
    });
  });

  test.each([
    ["RIGHT context line", enabling("src/a.ts", "RIGHT", 10)],
    ["LEFT added line", enabling("src/a.ts", "LEFT", 12)],
    ["RIGHT nonexistent file", enabling("src/missing.ts", "RIGHT", 12)],
    ["RIGHT nonexistent line", enabling("src/a.ts", "RIGHT", 999)],
    ["LEFT nonexistent line", enabling("src/a.ts", "LEFT", 42)],
  ])("invalid enabling line (%s) is rejected", (_label, enablingLine) => {
    const value = finding({
      file: "src/other.ts",
      lineStart: 1,
      lineEnd: 1,
      enablingDiffLine: enablingLine,
    });
    expect(evaluateAnchorGate(value, fixDiff, 2)).toEqual({
      allowed: false,
      reason: "out_of_delta",
    });
  });

  test("an invalid enabling line does not override a valid in-delta anchor", () => {
    const value = finding({
      enablingDiffLine: enabling("src/a.ts", "RIGHT", 10),
    });
    expect(evaluateAnchorGate(value, fixDiff, 2)).toEqual({
      allowed: true,
      reason: "in_delta",
    });
  });

  test("closed-set verifications and full re-reviews are exempt from the delta gate", () => {
    const outOfDelta = finding({
      file: "src/other.ts",
      lineStart: 1,
      lineEnd: 1,
    });
    expect(
      evaluateAnchorGate(outOfDelta, fixDiff, 2, { closedSet: true }),
    ).toEqual({ allowed: true, reason: "closed_set" });
    expect(
      evaluateAnchorGate(outOfDelta, fixDiff, 2, {
        existingFingerprints: new Set([outOfDelta.fingerprint]),
      }),
    ).toEqual({ allowed: true, reason: "closed_set" });
    expect(
      evaluateAnchorGate(outOfDelta, fixDiff, 2, { fullReview: true }),
    ).toEqual({ allowed: true, reason: "full_review" });
  });
});

describe("anchor helpers", () => {
  test("isEnablingDiffLineValid validates side-specific diff lines", () => {
    expect(
      isEnablingDiffLineValid(enabling("src/a.ts", "RIGHT", 12), fixDiff),
    ).toBe(true);
    expect(
      isEnablingDiffLineValid(enabling("src/a.ts", "LEFT", 11), fixDiff),
    ).toBe(true);
    expect(
      isEnablingDiffLineValid(enabling("src/a.ts", "RIGHT", 10), fixDiff),
    ).toBe(false);
    expect(
      isEnablingDiffLineValid(enabling("src/a.ts", "LEFT", 12), fixDiff),
    ).toBe(false);
    expect(isEnablingDiffLineValid(undefined, fixDiff)).toBe(false);
  });

  test("isAnchorInDiff accepts added anchors and valid enabling lines", () => {
    expect(isAnchorInDiff(finding(), fixDiff)).toBe(true);
    expect(
      isAnchorInDiff(finding({ lineStart: 10, lineEnd: 10 }), fixDiff),
    ).toBe(false);
    expect(
      isAnchorInDiff(
        finding({
          file: "src/other.ts",
          lineStart: 1,
          lineEnd: 1,
          enablingDiffLine: enabling("src/a.ts", "RIGHT", 11),
        }),
        fixDiff,
      ),
    ).toBe(true);
    expect(isAnchorInDiff(finding(), null)).toBe(false);
  });
});
