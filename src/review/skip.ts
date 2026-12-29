import { openImportantCount } from "./ledger";
import type {
  GateDecision,
  Ledger,
  PrContext,
  ReviewCommand,
  ReviewConfig,
  TriggerKind,
} from "./types";

export type ReviewRunMode = "full" | "incremental";

export interface RoundPlan {
  round: number;
  mode: ReviewRunMode;
}

/**
 * Single source of truth for round numbering and full-vs-incremental mode.
 * Prompt building, prepare, and the reducer all call this pure function.
 */
export function planRound(input: {
  ledger: Pick<Ledger, "round">;
  gate: Pick<GateDecision, "reason" | "resetBudget">;
  eventAction?: string;
}): RoundPlan {
  const baseRound = input.gate.resetBudget ? 0 : input.ledger.round;
  const round = baseRound + 1;
  const incremental =
    baseRound > 0 &&
    (input.gate.reason === "run-incremental" ||
      input.eventAction === "synchronize");
  return { round, mode: incremental ? "incremental" : "full" };
}

export interface CommandActorInfo {
  login: string;
  type?: string;
}

export interface CommandPermissionInfo {
  permission?: string;
  roleName?: string;
}

export interface DecideRunInput {
  config: ReviewConfig;
  pr: PrContext;
  ledger: Ledger;
  changeHash: string;
  rulesBranch: string;
  allowForkPrs: boolean;
  eventName: string;
  eventAction?: string;
  command?: ReviewCommand | null;
  hasOpenImportantStateChange?: boolean;
  /** Whether an issue_comment event targets a pull request. */
  issueIsPullRequest?: boolean;
  /** Comment author from the event payload (comment.user), never the actor. */
  commentAuthor?: CommandActorInfo | null;
  /** Collaborator permission lookup result; null/undefined means denied. */
  commentPermission?: CommandPermissionInfo | null;
}

export interface ThreadStateLike {
  id: string;
  isResolved: boolean;
  comments: Array<unknown>;
}

export function isBotActor(
  login: string | null | undefined,
  type?: string | null,
): boolean {
  const value = (login ?? "").trim();
  if (type === "Bot") return true;
  return value.toLowerCase().endsWith("[bot]");
}

/**
 * Mirrors the existing allowed_bots rules: "*" allows every bot, otherwise a
 * comma-separated case-insensitive list where a trailing "[bot]" is optional.
 */
export function isAllowedBotActor(
  actor: string,
  allowedBots: string,
  type?: string | null,
): boolean {
  const trimmed = allowedBots.trim();
  if (!trimmed) return false;
  if (!isBotActor(actor, type)) return false;
  if (trimmed === "*") return true;
  const allowed = trimmed
    .split(",")
    .map((bot) =>
      bot
        .trim()
        .toLowerCase()
        .replace(/\[bot\]$/, ""),
    )
    .filter((bot) => bot.length > 0);
  const normalized = actor
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/, "");
  return allowed.includes(normalized);
}

export function hasReviewCommandPermission(
  permission: CommandPermissionInfo | null | undefined,
): boolean {
  if (!permission) return false;
  const level = permission.permission?.trim().toLowerCase();
  const role = permission.roleName?.trim().toLowerCase();
  const allowed = new Set(["admin", "maintain", "write"]);
  return Boolean((level && allowed.has(level)) || (role && allowed.has(role)));
}

/**
 * Whether an open Important finding's review thread changed since the last
 * review (author resolved it or added/removed comments).
 */
export function detectOpenImportantStateChange(
  ledger: Ledger,
  threads: ThreadStateLike[],
): boolean {
  for (const finding of ledger.findings) {
    if (finding.severity !== "Important" || finding.status !== "open") {
      continue;
    }
    if (!finding.thread_id) continue;
    const thread = threads.find((entry) => entry.id === finding.thread_id);
    if (!thread) continue;
    if (thread.isResolved) return true;
    if (
      finding.last_seen_thread_comment_count !== undefined &&
      thread.comments.length !== finding.last_seen_thread_comment_count
    ) {
      return true;
    }
  }
  return false;
}

function triggerForAction(action: string | undefined): TriggerKind {
  if (
    action === "opened" ||
    action === "ready_for_review" ||
    action === "reopened" ||
    action === "synchronize"
  ) {
    return action;
  }
  return "none";
}

function triggerForCommand(kind: ReviewCommand["kind"]): TriggerKind {
  if (kind === "always") return "command_always";
  if (kind === "stop") return "command_stop";
  return "command_review";
}

function gateBase(input: DecideRunInput, trigger: TriggerKind): GateDecision {
  return {
    shouldRun: false,
    reason: "unsupported-event",
    trigger,
    addSubscriptionLabel: false,
    removeSubscriptionLabel: false,
    resetBudget: false,
    reviewMode: input.config.mode,
    headSha: input.pr.headSha,
    baseRef: input.pr.baseRef,
    rulesBranch: input.rulesBranch,
    changeHash: input.changeHash,
    hasOpenImportantStateChange: input.hasOpenImportantStateChange ?? false,
  };
}

function statusSkipReason(
  ledger: Ledger,
): "unsubscribed" | "escalated" | "converged" | null {
  if (ledger.status === "unsubscribed") return "unsubscribed";
  if (ledger.status === "escalated") return "escalated";
  if (ledger.status === "converged") return "converged";
  return null;
}

function skipOnSameState(
  input: DecideRunInput,
): "same-head" | "no-change" | null {
  const { ledger, pr } = input;
  if (ledger.round > 0 && pr.headSha === ledger.last_reviewed_head_sha) {
    return "same-head";
  }
  if (
    ledger.last_reviewed_change_hash !== null &&
    input.changeHash === ledger.last_reviewed_change_hash &&
    !input.hasOpenImportantStateChange
  ) {
    return "no-change";
  }
  return null;
}

/**
 * Decide whether a review should run and which side effects accompany it.
 * Pure: all GitHub reads happen before this call.
 */
export function decideRun(input: DecideRunInput): GateDecision {
  const { config, pr, ledger } = input;
  const action = input.eventAction ?? pr.eventAction;

  if (input.eventName === "issue_comment") {
    const gate = gateBase(input, "none");
    if (input.issueIsPullRequest === false) {
      return { ...gate, reason: "not-pr" };
    }
    if (input.eventAction !== undefined && input.eventAction !== "created") {
      return { ...gate, reason: "unsupported-event" };
    }
    const command = input.command ?? null;
    if (!command) {
      return { ...gate, reason: "not-command" };
    }

    const commandGate: GateDecision = {
      ...gate,
      trigger: triggerForCommand(command.kind),
      command,
    };

    const author = input.commentAuthor ?? null;
    const login = author?.login ?? "";
    const authorType = author?.type;
    if (isBotActor(login, authorType)) {
      if (!isAllowedBotActor(login, config.allowedBots, authorType)) {
        return { ...commandGate, reason: "bot-actor" };
      }
    } else if (!login || !hasReviewCommandPermission(input.commentPermission)) {
      return { ...commandGate, reason: "permission-denied" };
    }

    if (command.kind === "stop") {
      return {
        ...commandGate,
        shouldRun: false,
        reason: "command-stop",
        removeSubscriptionLabel: pr.labels.includes(config.subscriptionLabel),
      };
    }
    if (pr.isDraft) {
      return { ...commandGate, reason: "draft" };
    }
    if (pr.isFork && !input.allowForkPrs) {
      return { ...commandGate, reason: "fork-refused" };
    }
    if (command.kind === "always") {
      const sameHead =
        ledger.round > 0 && ledger.last_reviewed_head_sha === pr.headSha;
      if (sameHead) {
        return {
          ...commandGate,
          shouldRun: false,
          reason: "same-head",
          addSubscriptionLabel: true,
        };
      }
      return {
        ...commandGate,
        shouldRun: true,
        reason: "run-full",
        addSubscriptionLabel: true,
      };
    }
    return {
      ...commandGate,
      shouldRun: true,
      reason: "run-full",
      resetBudget: ledger.status === "escalated",
    };
  }

  const trigger = triggerForAction(action);
  const gate = gateBase(input, trigger);

  if (
    input.eventName !== "pull_request" &&
    input.eventName !== "pull_request_target"
  ) {
    return { ...gate, reason: "unsupported-event" };
  }

  if (
    action !== "opened" &&
    action !== "ready_for_review" &&
    action !== "reopened" &&
    action !== "synchronize"
  ) {
    return { ...gate, reason: "unsupported-event" };
  }

  if (pr.isDraft) {
    return { ...gate, reason: "draft" };
  }
  if (pr.isFork && !input.allowForkPrs) {
    return { ...gate, reason: "fork-refused" };
  }

  if (
    action === "opened" ||
    action === "ready_for_review" ||
    action === "reopened"
  ) {
    const statusSkip = statusSkipReason(ledger);
    if (statusSkip) {
      return { ...gate, reason: statusSkip, trigger: action };
    }
    const sameStateSkip = skipOnSameState(input);
    if (sameStateSkip) {
      return { ...gate, reason: sameStateSkip, trigger: action };
    }
    return {
      ...gate,
      shouldRun: true,
      reason: "run-full",
      trigger: action,
    };
  }

  // synchronize
  const openImportant = openImportantCount(ledger);
  const statusSkip = statusSkipReason(ledger);
  if (statusSkip) {
    return { ...gate, reason: statusSkip };
  }
  if (!pr.labels.includes(config.subscriptionLabel)) {
    return { ...gate, reason: "unsubscribed" };
  }
  const sameStateSkip = skipOnSameState(input);
  if (sameStateSkip) {
    return { ...gate, reason: sameStateSkip };
  }
  if (ledger.round >= config.maxRounds && openImportant > 0) {
    return {
      ...gate,
      reason: "escalated",
      escalationOnly: true,
      removeSubscriptionLabel: pr.labels.includes(config.subscriptionLabel),
    };
  }
  return {
    ...gate,
    shouldRun: true,
    reason: "run-incremental",
    trigger: "synchronize",
  };
}
