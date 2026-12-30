import type { Ledger } from "./types";

export type FreshnessFailureKind =
  | "head-unavailable"
  | "head-moved"
  | "ledger-concurrent";

export type FreshnessResult =
  | { ok: true }
  | {
      ok: false;
      kind: FreshnessFailureKind;
      currentHeadSha?: string;
    };

/**
 * Detect a concurrent review run updating the sticky ledger between prepare
 * and publish. Round, version, last reviewed head and status are the fields a
 * concurrent run (or command) changes.
 */
export function ledgersDifferConcurrently(
  current: Ledger,
  expected: Ledger,
): boolean {
  return (
    current.version !== expected.version ||
    current.round !== expected.round ||
    current.last_reviewed_head_sha !== expected.last_reviewed_head_sha ||
    current.status !== expected.status
  );
}

export interface FreshnessInput {
  expectedHeadSha: string;
  currentHeadSha: string | null;
  expectedLedger: Ledger;
  stickyLedger: Ledger | null;
  stickyMarkerVersion: number | null;
}

/**
 * Pure publish freshness rule: the PR head must still match the reviewed
 * head, and the sticky ledger must be unchanged since prepare.
 */
export function evaluateFreshness(input: FreshnessInput): FreshnessResult {
  if (input.currentHeadSha === null) {
    return { ok: false, kind: "head-unavailable" };
  }
  if (input.currentHeadSha !== input.expectedHeadSha) {
    return {
      ok: false,
      kind: "head-moved",
      currentHeadSha: input.currentHeadSha,
    };
  }
  if (input.stickyLedger) {
    const versionMismatch =
      input.stickyMarkerVersion !== null &&
      input.stickyMarkerVersion !== input.expectedLedger.version;
    if (
      versionMismatch ||
      ledgersDifferConcurrently(input.stickyLedger, input.expectedLedger)
    ) {
      return { ok: false, kind: "ledger-concurrent" };
    }
  }
  return { ok: true };
}
