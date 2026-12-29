export type Mode = "observe" | "enforce";
export type Severity = "Important" | "Nit" | "Pre-existing";
export type Verdict = "pass" | "fail" | "skipped" | "escalated" | "error";
export type ReviewStatus =
  | "active"
  | "converged"
  | "escalated"
  | "unsubscribed";
export type FindingStatus = "open" | "fixed" | "dismissed" | "deferred";
export type Category =
  | "correctness"
  | "security"
  | "data-loss"
  | "error-handling"
  | "concurrency"
  | "type-safety"
  | "rule-violation"
  | "api-compat"
  | "performance"
  | "maintainability"
  | "style"
  | "other";
export type Side = "RIGHT" | "LEFT";

export interface InstanceRef {
  file: string;
  lineStart: number;
  lineEnd: number;
}

/** Model output after schema validation and line-number backfill. */
export interface Finding {
  fingerprint: string;
  file: string;
  category: Category;
  severity: Severity;
  confidence: number;
  evidence: string;
  rootCauseClass: string;
  lineStart: number;
  lineEnd: number;
  allInstances: InstanceRef[];
  suggestedFix?: string;
  suggestionPatch?: string;
  enablingDiffLine?: { file: string; side: Side; line: number };
  inDiff: boolean;
  anchorHash: string;
  oscillationOf?: string;
}

export interface LedgerFinding {
  fingerprint: string;
  file: string;
  category: Category;
  severity: Severity;
  status: FindingStatus;
  first_seen_round: number;
  last_seen_round: number;
  fix_attempts: number;
  thread_id?: string;
  thread_comment_id?: number;
  followup_replies: number;
  line_start?: number;
  line_end?: number;
  root_cause_class?: string;
  anchor_hash?: string;
  summary?: string;
  suggestion_summary?: string;
  instances?: InstanceRef[];
  deferred_reason?:
    | "out_of_delta"
    | "oscillation"
    | "excluded"
    | "pre_existing";
  last_seen_thread_comment_count?: number;
}

export interface Ledger {
  version: 1;
  round: number;
  last_reviewed_head_sha: string | null;
  last_reviewed_change_hash: string | null;
  status: ReviewStatus;
  findings: LedgerFinding[];
  review_rules_sha: string | null;
  totals: {
    posted_important: number;
    suppressed_repeats: number;
    out_of_delta_suppressed: number;
  };
  reason?: string;
  updated_at?: string;
}

export interface PrContext {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseRef: string;
  baseSha: string;
  title: string;
  body: string;
  authorLogin: string;
  authorType: "User" | "Bot" | "Unknown";
  isDraft: boolean;
  isFork: boolean;
  labels: string[];
  authorHasWrite: boolean;
  baseBranchProtected: boolean;
  actor: string;
  actorType: "User" | "Bot";
  eventName: "pull_request" | "issue_comment" | string;
  eventAction?: string;
}

export type TriggerKind =
  | "opened"
  | "ready_for_review"
  | "synchronize"
  | "command_review"
  | "command_always"
  | "command_stop"
  | "none";

export interface ReviewCommand {
  kind: "review" | "always" | "stop";
}

export interface ReviewConfig {
  mode: Mode;
  maxRounds: number;
  maxNits: number;
  postInline: boolean;
  subscriptionLabel: string;
  maxTurns: number;
  maxBudgetUsd?: number;
  confidenceThreshold: number;
  triggerPhrase: string;
  allowedBots: string;
}

export interface EffectiveRules {
  source: "base" | "default" | "none";
  rulesSha: string | null;
  branch: string | null;
  importantDefinition: string | null;
  alwaysCheck: string[];
  doNotReport: string[];
  excludedGlobs: string[];
  nitCap: number;
  relaxationsApplied: boolean;
  rejectedRelaxations: string[];
  promptBlock: string;
}

export interface Verification {
  fingerprint: string;
  verdict: "FIXED" | "NOT_FIXED" | "DISMISSED_BY_REPLY";
  evidence: string;
  remainingInstances: InstanceRef[];
  followupReply?: string;
}

export interface ReviewOutcome {
  findings: Finding[];
  verifications: Verification[];
}

export type SkipReason =
  | "unsupported-event"
  | "not-pr"
  | "not-command"
  | "draft"
  | "same-head"
  | "no-change"
  | "unsubscribed"
  | "converged"
  | "escalated"
  | "bot-actor"
  | "permission-denied"
  | "command-stop"
  | "fork-refused"
  | "config-error"
  | "no-head"
  | "error";

export interface GateDecision {
  shouldRun: boolean;
  reason: SkipReason | "run-full" | "run-incremental";
  trigger: TriggerKind;
  command?: ReviewCommand;
  addSubscriptionLabel: boolean;
  removeSubscriptionLabel: boolean;
  resetBudget: boolean;
  escalationOnly?: boolean;
  reviewMode: Mode;
  headSha: string;
  baseRef: string;
  rulesBranch: string;
  changeHash: string;
  hasOpenImportantStateChange: boolean;
  /** Optional error detail for prepare failures (Ticket 1 extension). */
  error?: string;
}

export type CreateReviewAction = {
  type: "create-review";
  commitId: string;
  body?: string;
  comments: Array<{
    path: string;
    line: number;
    startLine?: number;
    side: Side;
    body: string;
    fingerprint: string;
  }>;
};

export type PlannedAction =
  | CreateReviewAction
  | {
      type: "reply-to-thread";
      threadCommentId: number;
      threadId: string;
      body: string;
      fingerprint: string;
    }
  | { type: "resolve-thread"; threadId: string; fingerprint: string }
  | { type: "add-label"; label: string }
  | { type: "remove-label"; label: string }
  | { type: "upsert-sticky"; marker: string; body: string; ledger: Ledger };

export interface Disposition {
  verdict: Verdict;
  exitCode: 0 | 1;
  round: number;
  importantCount: number;
  nitCount: number;
  suppressedCount: number;
  status: ReviewStatus;
  stale?: boolean;
}

export interface Reduction {
  nextLedger: Ledger;
  actions: PlannedAction[];
  disposition: Disposition;
}

export interface DiffFileEntry {
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  added: number[];
  removed: number[];
  hunks: Array<{
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
  }>;
  newLines: Record<string, string>;
}

export interface DiffIndex {
  files: Record<string, DiffFileEntry>;
  changeHash: string;
}

export interface EscalationSummary {
  openImportant: LedgerFinding[];
  roundsTried: Array<{ round: number; outcome: string }>;
  maxRounds: number;
  /** A→B→A oscillation findings deferred and escalated to a human. */
  oscillations?: LedgerFinding[];
}
