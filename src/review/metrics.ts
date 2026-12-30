import { openImportantCount } from "./ledger";
import type { Ledger } from "./types";

export interface LedgerMetrics {
  fixedTotal: number;
  dismissedTotal: number;
  suppressedRepeats: number;
  suppressedOutOfDelta: number;
  firstRoundCompleted: boolean;
  firstRoundPassed: boolean | null;
  firstRoundOpenImportant: number | null;
}

export function metricsOf(ledger: Ledger): LedgerMetrics {
  return {
    fixedTotal: ledger.fixed_total,
    dismissedTotal: ledger.dismissed_total,
    suppressedRepeats: ledger.totals.suppressed_repeats,
    suppressedOutOfDelta: ledger.totals.out_of_delta_suppressed,
    firstRoundCompleted: ledger.first_round_completed,
    firstRoundPassed: ledger.first_round_passed,
    firstRoundOpenImportant: ledger.first_round_open_important,
  };
}

/** Record an open finding transitioning to fixed. */
export function recordFindingFixed(ledger: Ledger): void {
  ledger.fixed_total += 1;
}

/** Record an open finding transitioning to dismissed. */
export function recordFindingDismissed(ledger: Ledger): void {
  ledger.dismissed_total += 1;
}

/**
 * Record the initial round-1 outcome exactly once. Later rounds and manual
 * budget resets never overwrite the original first-round result.
 */
export function recordFirstRoundMetrics(ledger: Ledger): void {
  if (ledger.first_round_completed || ledger.round !== 1) return;
  const openImportant = openImportantCount(ledger);
  ledger.first_round_completed = true;
  ledger.first_round_passed = openImportant === 0;
  ledger.first_round_open_important = openImportant;
}

export function firstRoundResultLabel(ledger: Ledger): string {
  if (!ledger.first_round_completed) return "first round: pending";
  const open = ledger.first_round_open_important ?? 0;
  return ledger.first_round_passed
    ? `first round: passed (${open} open Important)`
    : `first round: failed (${open} open Important)`;
}

/** Single-line metrics summary rendered in sticky comments and step summaries. */
export function formatMetricsLine(ledger: Ledger): string {
  return [
    `**Metrics:** round ${ledger.round}`,
    `fixed total ${ledger.fixed_total}`,
    `suppressed repeats ${ledger.totals.suppressed_repeats}`,
    firstRoundResultLabel(ledger),
  ].join(" · ");
}
