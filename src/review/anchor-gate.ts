import {
  allowedRightRanges,
  isAddedRightLine,
  isRemovedLeftLine,
} from "./diff";
import { normalizePath } from "./fingerprint";
import type { DiffIndex, Finding } from "./types";

export interface AnchorGateResult {
  allowed: boolean;
  reason: string;
}

/**
 * Round 1 accepts findings anywhere in the PR. Later rounds require the
 * anchor (or an enabling diff line) to intersect the fix diff.
 * Ticket 3 extends this with closed-set exemptions and detailed tests.
 */
export function evaluateAnchorGate(
  finding: Finding,
  fixDiff: DiffIndex | null,
  round: number,
): AnchorGateResult {
  if (round <= 1) {
    return { allowed: true, reason: "first_round" };
  }
  if (!fixDiff) {
    return { allowed: false, reason: "out_of_delta" };
  }

  const enabling = finding.enablingDiffLine;
  if (enabling) {
    if (
      enabling.side === "RIGHT" &&
      isAddedRightLine(fixDiff, enabling.file, enabling.line)
    ) {
      return { allowed: true, reason: "enabling_diff_line" };
    }
    if (
      enabling.side === "LEFT" &&
      isRemovedLeftLine(fixDiff, enabling.file, enabling.line)
    ) {
      return { allowed: true, reason: "enabling_diff_line" };
    }
  }

  const ranges =
    allowedRightRanges(fixDiff).get(normalizePath(finding.file)) ?? [];
  const intersects = ranges.some(
    ([start, end]) => finding.lineStart <= end && finding.lineEnd >= start,
  );
  if (intersects) {
    return { allowed: true, reason: "in_delta" };
  }
  return { allowed: false, reason: "out_of_delta" };
}
