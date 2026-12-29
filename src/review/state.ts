import { z } from "zod";
import { LedgerSchema } from "./ledger";

export const ReviewCommandSchema = z
  .object({ kind: z.enum(["review", "always", "stop"]) })
  .strict();

export const ReviewConfigSchema = z
  .object({
    mode: z.enum(["observe", "enforce"]),
    maxRounds: z.number().int().min(1),
    maxNits: z.number().int().min(0),
    postInline: z.boolean(),
    subscriptionLabel: z.string().min(1),
    maxTurns: z.number().int().min(1),
    maxBudgetUsd: z.number().positive().optional(),
    confidenceThreshold: z.number().min(0).max(1),
    triggerPhrase: z.string().min(1),
    allowedBots: z.string(),
  })
  .strict();

export const SkipReasonSchema = z.enum([
  "unsupported-event",
  "not-pr",
  "not-command",
  "draft",
  "same-head",
  "no-change",
  "unsubscribed",
  "converged",
  "escalated",
  "bot-actor",
  "permission-denied",
  "command-stop",
  "fork-refused",
  "config-error",
  "no-head",
  "error",
]);

export const TriggerKindSchema = z.enum([
  "opened",
  "ready_for_review",
  "synchronize",
  "command_review",
  "command_always",
  "command_stop",
  "none",
]);

export const GateDecisionSchema = z
  .object({
    shouldRun: z.boolean(),
    reason: z.union([
      SkipReasonSchema,
      z.enum(["run-full", "run-incremental"]),
    ]),
    trigger: TriggerKindSchema,
    command: ReviewCommandSchema.optional(),
    addSubscriptionLabel: z.boolean(),
    removeSubscriptionLabel: z.boolean(),
    resetBudget: z.boolean(),
    escalationOnly: z.boolean().optional(),
    reviewMode: z.enum(["observe", "enforce"]),
    headSha: z.string(),
    baseRef: z.string(),
    rulesBranch: z.string(),
    changeHash: z.string(),
    hasOpenImportantStateChange: z.boolean(),
    error: z.string().optional(),
  })
  .strict();

export const PrContextSchema = z
  .object({
    owner: z.string(),
    repo: z.string(),
    pullNumber: z.number().int().min(0),
    headSha: z.string(),
    baseRef: z.string(),
    baseSha: z.string(),
    title: z.string(),
    body: z.string().max(8000),
    authorLogin: z.string(),
    authorType: z.enum(["User", "Bot", "Unknown"]),
    isDraft: z.boolean(),
    isFork: z.boolean(),
    labels: z.array(z.string()),
    authorHasWrite: z.boolean(),
    baseBranchProtected: z.boolean(),
    actor: z.string(),
    actorType: z.enum(["User", "Bot"]),
    eventName: z.string(),
    eventAction: z.string().optional(),
  })
  .strict();

export const EffectiveRulesSchema = z
  .object({
    source: z.enum(["base", "default", "none"]),
    rulesSha: z.string().nullable(),
    branch: z.string().nullable(),
    importantDefinition: z.string().nullable(),
    alwaysCheck: z.array(z.string()),
    doNotReport: z.array(z.string()),
    excludedGlobs: z.array(z.string()),
    nitCap: z.number().int().min(0),
    relaxationsApplied: z.boolean(),
    rejectedRelaxations: z.array(z.string()),
    promptBlock: z.string(),
  })
  .strict();

export const InstanceRefSchema = z
  .object({
    file: z.string(),
    lineStart: z.number().int().min(1),
    lineEnd: z.number().int().min(1),
  })
  .strict();

export const DiffFileEntrySchema = z
  .object({
    oldPath: z.string().optional(),
    status: z.enum(["added", "modified", "deleted", "renamed"]),
    added: z.array(z.number().int().min(1)),
    removed: z.array(z.number().int().min(1)),
    hunks: z.array(
      z
        .object({
          oldStart: z.number().int().min(0),
          oldCount: z.number().int().min(0),
          newStart: z.number().int().min(0),
          newCount: z.number().int().min(0),
        })
        .strict(),
    ),
    newLines: z.record(z.string(), z.string()),
  })
  .strict();

export const DiffIndexSchema = z
  .object({
    files: z.record(z.string(), DiffFileEntrySchema),
    changeHash: z.string(),
  })
  .strict();

export const ReviewThreadSnapshotSchema = z
  .object({
    id: z.string(),
    isResolved: z.boolean(),
    isOutdated: z.boolean(),
    path: z.string(),
    line: z.number().int().nullable(),
    startedByUs: z.boolean(),
    comments: z.array(
      z
        .object({
          id: z.string(),
          databaseId: z.number().int(),
          authorLogin: z.string(),
          authorType: z.enum(["User", "Bot"]),
          body: z.string(),
          isOurMarker: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

export const ReviewStateSchema = z
  .object({
    version: z.literal(1),
    createdAt: z.string(),
    config: ReviewConfigSchema,
    gate: GateDecisionSchema,
    pr: PrContextSchema,
    ledgerBefore: LedgerSchema,
    rules: EffectiveRulesSchema,
    diffMeta: z
      .object({
        headSha: z.string(),
        baseRef: z.string(),
        baseSha: z.string(),
        changeHash: z.string(),
        fullDiffHash: z.string().nullable(),
      })
      .strict(),
    command: ReviewCommandSchema.nullable(),
    threadsBefore: z.array(ReviewThreadSnapshotSchema),
    fullDiffIndex: DiffIndexSchema.nullable(),
    fixDiffIndex: DiffIndexSchema.nullable(),
  })
  .strict();

export type ReviewState = z.infer<typeof ReviewStateSchema>;

export function statePath(dir: string): string {
  return `${dir.replace(/\/+$/, "")}/state.json`;
}

export function stateDirFromEnv(
  env: Record<string, string | undefined>,
): string {
  const configured = env.REVIEW_STATE_DIR?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const runnerTemp = env.RUNNER_TEMP?.trim() || "/tmp";
  return `${runnerTemp.replace(/\/+$/, "")}/claude-review`;
}
