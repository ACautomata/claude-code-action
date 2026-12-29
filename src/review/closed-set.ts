import type { ReduceWork } from "./reducer";

/**
 * Ticket 2 fills these stages with closed-set verification (FIXED / NOT_FIXED /
 * DISMISSED_BY_REPLY), duplicate suppression and oscillation detection.
 * Ticket 1 keeps them as identity stages so the reducer pipeline is fixed.
 */
export function applyClosedSetVerificationsStage(work: ReduceWork): ReduceWork {
  return work;
}

export function applyOscillationDetectionStage(work: ReduceWork): ReduceWork {
  return work;
}
