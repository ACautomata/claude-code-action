import type { Disposition, Mode, ReviewStatus } from "./types";

export type DispositionOutcome =
  | "review"
  | "skipped"
  | "error"
  | "config-error"
  | "escalated";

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
 * fails on findings or runtime errors; enforce mode fails only while Important
 * findings remain open or on runtime errors. Fatal configuration errors fail
 * in both modes.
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
  if (input.outcome === "error") {
    return {
      ...base,
      verdict: "error",
      exitCode: input.mode === "enforce" ? 1 : 0,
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
