import type {
  GateDecision,
  Ledger,
  PrContext,
  ReviewCommand,
  ReviewConfig,
  TriggerKind,
} from "./types";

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
}

function triggerForAction(action: string | undefined): TriggerKind {
  if (
    action === "opened" ||
    action === "ready_for_review" ||
    action === "synchronize"
  ) {
    return action;
  }
  return "none";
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

function openImportantCount(ledger: Ledger): number {
  return ledger.findings.filter(
    (finding) => finding.severity === "Important" && finding.status === "open",
  ).length;
}

/**
 * Decide whether to run a review. Ticket 1 handles the pull_request
 * opened/ready_for_review/synchronize paths; Ticket 4 fills the full command,
 * permission and skip matrix behind this same pure interface.
 */
export function decideRun(input: DecideRunInput): GateDecision {
  const { config, pr, ledger } = input;
  const action = input.eventAction ?? pr.eventAction;
  const trigger = triggerForAction(action);
  const gate = gateBase(input, trigger);

  if (input.eventName === "issue_comment") {
    if (!input.command) {
      return { ...gate, reason: "not-command" };
    }
    // Commands are owned by Ticket 4; keep the placeholder conservative so the
    // run step never falls through into tag mode.
    return { ...gate, reason: "unsupported-event" };
  }

  if (
    input.eventName !== "pull_request" &&
    input.eventName !== "pull_request_target"
  ) {
    return { ...gate, reason: "unsupported-event" };
  }

  if (
    action !== "opened" &&
    action !== "ready_for_review" &&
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

  if (action === "opened" || action === "ready_for_review") {
    return {
      ...gate,
      shouldRun: true,
      reason: "run-full",
      trigger: action,
    };
  }

  // synchronize
  const openImportant = openImportantCount(ledger);
  if (ledger.status === "unsubscribed") {
    return { ...gate, reason: "unsubscribed" };
  }
  if (ledger.status === "escalated") {
    return { ...gate, reason: "escalated" };
  }
  if (ledger.status === "converged") {
    return { ...gate, reason: "converged" };
  }
  if (!pr.labels.includes(config.subscriptionLabel)) {
    return { ...gate, reason: "unsubscribed" };
  }
  if (ledger.round > 0 && pr.headSha === ledger.last_reviewed_head_sha) {
    return { ...gate, reason: "same-head" };
  }
  if (
    ledger.last_reviewed_change_hash !== null &&
    input.changeHash === ledger.last_reviewed_change_hash &&
    !input.hasOpenImportantStateChange
  ) {
    return { ...gate, reason: "no-change" };
  }
  if (ledger.round >= config.maxRounds && openImportant > 0) {
    return {
      ...gate,
      reason: "escalated",
      escalationOnly: true,
    };
  }
  return {
    ...gate,
    shouldRun: true,
    reason: "run-incremental",
    trigger: "synchronize",
  };
}
