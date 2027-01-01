import { openImportantCount, suppressedTotal } from "./ledger";
import type { Disposition, Ledger, Mode, ReviewStatus } from "./types";

export type DispositionOutcome =
  | "review"
  | "skipped"
  | "error"
  | "config-error"
  | "escalated"
  | "rate-limited";

export interface DispositionInput {
  mode: Mode;
  round: number;
  importantCount: number;
  nitCount: number;
  suppressedCount: number;
  status: ReviewStatus;
  outcome?: DispositionOutcome;
  stale?: boolean;
}

/**
 * The single source of truth for verdict and exit code. Observe mode never
 * fails on findings; enforce mode fails only while Important findings remain
 * open. Runtime errors and fatal configuration errors fail in both modes.
 */
export function computeDisposition(input: DispositionInput): Disposition {
  const base = {
    round: input.round,
    importantCount: input.importantCount,
    nitCount: input.nitCount,
    suppressedCount: input.suppressedCount,
    status: input.status,
    ...(input.stale ? { stale: true } : {}),
  };

  if (input.outcome === "config-error") {
    return { ...base, verdict: "error", exitCode: 1 };
  }
  if (input.outcome === "rate-limited") {
    // A provider rate limit is not a review result. It fails in both modes
    // like a runtime error, but with its own verdict so orchestrators can
    // tell a self-healing quota window apart from a broken review.
    return { ...base, verdict: "rate_limited", exitCode: 1 };
  }
  if (input.outcome === "error") {
    return {
      ...base,
      verdict: "error",
      exitCode: 1,
    };
  }
  if (input.stale || input.outcome === "skipped") {
    return { ...base, verdict: "skipped", exitCode: 0 };
  }
  if (input.outcome === "escalated" || input.status === "escalated") {
    return {
      ...base,
      verdict: "escalated",
      exitCode: input.mode === "enforce" && input.importantCount > 0 ? 1 : 0,
    };
  }
  const failed = input.importantCount > 0;
  return {
    ...base,
    verdict: failed ? "fail" : "pass",
    exitCode: failed && input.mode === "enforce" ? 1 : 0,
  };
}

export interface LedgerDispositionOptions {
  outcome?: DispositionOutcome;
  nitCount?: number;
  stale?: boolean;
}

/** Build disposition input from a ledger snapshot in one place. */
export function dispositionInputForLedger(
  ledger: Ledger,
  mode: Mode,
  options: LedgerDispositionOptions = {},
): DispositionInput {
  const input: DispositionInput = {
    mode,
    round: ledger.round,
    importantCount: openImportantCount(ledger),
    nitCount: options.nitCount ?? 0,
    suppressedCount: suppressedTotal(ledger),
    status: ledger.status,
  };
  if (options.outcome !== undefined) input.outcome = options.outcome;
  if (options.stale) input.stale = true;
  return input;
}

export function computeDispositionForLedger(
  ledger: Ledger,
  mode: Mode,
  options: LedgerDispositionOptions = {},
): Disposition {
  return computeDisposition(dispositionInputForLedger(ledger, mode, options));
}
