import type { PromptBuildInput } from "./prompt";

/**
 * Ticket 2 replaces this placeholder with the full closed-set verification and
 * delta-only regression prompt. The interface and selection live in prompt.ts.
 */
export function buildIncrementalPrompt(_input: PromptBuildInput): string {
  return [
    "## Incremental re-review",
    "",
    "This is a later review round. First verify every open Important finding listed in `<untrusted_existing_findings>` (Stage A closed-set verification) and return one entry in `verifications` per open Important fingerprint with `FIXED`, `NOT_FIXED`, or `DISMISSED_BY_REPLY` plus evidence.",
    "Then, only for lines changed in the fix diff (Stage B), report new regressions. Never re-report an already tracked problem unless it is still present or was reintroduced with evidence.",
    "Do not require another round to verify your work; deterministic scripts decide convergence and escalation.",
  ].join("\n");
}
