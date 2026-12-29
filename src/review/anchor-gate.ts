import {
  allowedRightRanges,
  isAddedRightLine,
  isRemovedLeftLine,
} from "./diff";
import { normalizePath } from "./fingerprint";
import type { DiffIndex, Side } from "./types";

export type AnchorGateReason =
  | "first_round"
  | "full_review"
  | "closed_set"
  | "in_delta"
  | "enabling_diff_line"
  | "out_of_delta";

export interface AnchorGateResult {
  allowed: boolean;
  reason: AnchorGateReason;
}

export interface AnchorGateOptions {
  /** Stage 3 closed-set verification of an existing ledger finding. */
  closedSet?: boolean;
  /** Fingerprints already recorded in the ledger before this round. */
  existingFingerprints?: ReadonlySet<string>;
  /** A user-requested full re-review, which is not restricted to a delta. */
  fullReview?: boolean;
}

export interface AnchorCandidate {
  file: string;
  lineStart: number;
  lineEnd?: number;
  enablingDiffLine?: { file: string; side: Side; line: number };
  fingerprint?: string;
}

export function isEnablingDiffLineValid(
  enabling: { file: string; side: Side; line: number } | undefined,
  diff: DiffIndex | null,
): boolean {
  if (!enabling || !diff) return false;
  if (enabling.side === "RIGHT") {
    return isAddedRightLine(diff, enabling.file, enabling.line);
  }
  if (enabling.side === "LEFT") {
    return isRemovedLeftLine(diff, enabling.file, enabling.line);
  }
  return false;
}

export function isAnchorInAddedRanges(
  finding: AnchorCandidate,
  diff: DiffIndex,
): boolean {
  const ranges =
    allowedRightRanges(diff).get(normalizePath(finding.file)) ?? [];
  const lineEnd = finding.lineEnd ?? finding.lineStart;
  return ranges.some(
    ([start, end]) => finding.lineStart <= end && lineEnd >= start,
  );
}

/**
 * Single source of truth for whether a finding's anchor is covered by a diff:
 * either an added right-side line range or a valid enabling diff line.
 */
export function isAnchorInDiff(
  finding: AnchorCandidate,
  diff: DiffIndex | null,
): boolean {
  if (!diff) return false;
  if (isEnablingDiffLineValid(finding.enablingDiffLine, diff)) return true;
  return isAnchorInAddedRanges(finding, diff);
}

/**
 * Round 1 (and user-requested full re-reviews) accept findings anywhere in the
 * PR. Later incremental rounds require the anchor (or an enabling diff line) to
 * intersect the fix diff. Closed-set verifications of existing ledger findings
 * are exempt.
 */
export function evaluateAnchorGate(
  finding: AnchorCandidate,
  fixDiff: DiffIndex | null,
  round: number,
  options: AnchorGateOptions = {},
): AnchorGateResult {
  if (round <= 1) {
    return { allowed: true, reason: "first_round" };
  }
  if (options.fullReview) {
    return { allowed: true, reason: "full_review" };
  }
  if (
    options.closedSet ||
    (finding.fingerprint !== undefined &&
      options.existingFingerprints?.has(finding.fingerprint))
  ) {
    return { allowed: true, reason: "closed_set" };
  }
  if (!fixDiff) {
    return { allowed: false, reason: "out_of_delta" };
  }
  if (isEnablingDiffLineValid(finding.enablingDiffLine, fixDiff)) {
    return { allowed: true, reason: "enabling_diff_line" };
  }
  if (isAnchorInAddedRanges(finding, fixDiff)) {
    return { allowed: true, reason: "in_delta" };
  }
  return { allowed: false, reason: "out_of_delta" };
}
