import {
  buildReviewClaudeArgs,
  parsePrepareEnv,
  parseReviewConfig,
  type PreparedEnv,
} from "./config";
import {
  planFixDiffFetch,
  planFullDiffFetch,
  parseUnifiedDiff,
  type DiffFetchPlan,
} from "./diff";
import { findStickyComment } from "./formatter";
import { resolveThreadOwnership } from "./identity";
import { asRecord, asString, asStringOrUndefined } from "./json";
import { emptyLedger, parseLedgerFromComment } from "./ledger";
import type { Clock, GitPort, GitHubPort, StateStore } from "./ports";
import { buildReviewPrompt } from "./prompt";
import {
  buildEffectiveRules,
  fallbackRulesBranch,
  isSafeBranchName,
  rulesSourceFor,
  selectRulesBranch,
} from "./review-md";
import { parseReviewCommand } from "./commands";
import {
  decideRun,
  detectOpenImportantStateChange,
  isBotActor,
  planRound,
} from "./skip";
import type { ReviewState } from "./state";
import type {
  DiffIndex,
  EffectiveRules,
  GateDecision,
  Ledger,
  Mode,
  PrContext,
  ReviewCommand,
  ReviewConfig,
} from "./types";

export function formatGateDecisionLine(
  gate: Pick<GateDecision, "shouldRun" | "reason">,
): string {
  return `Review gate decision: shouldRun=${gate.shouldRun} reason=${gate.reason}`;
}

export interface ReviewEventInput {
  name: string;
  action?: string;
  actor?: string;
  repository?: string;
  payload: Record<string, unknown>;
}

export interface PrepareDeps {
  github: GitHubPort;
  git: GitPort;
  store: StateStore;
  env: Record<string, string | undefined>;
  event: ReviewEventInput;
  clock?: Clock;
  log?: (message: string) => void;
}

export interface PrepareOutputs {
  should_run: string;
  prompt: string;
  claude_args: string;
  review_mode: Mode;
}

export interface PrepareResult {
  outputs: PrepareOutputs;
  exitCode: 0 | 1;
  warnings: string[];
}

function truncateString(
  value: string | undefined | null,
  maxLength: number,
): string {
  if (!value) return "";
  if (value.length <= maxLength) return value;
  let end = maxLength;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, Math.max(0, end));
}

function repoFromEvent(event: ReviewEventInput): {
  owner: string;
  repo: string;
  defaultBranch: string;
} {
  const payload = asRecord(event.payload);
  const repository = asRecord(payload.repository);
  const ownerLogin = asString(asRecord(repository.owner).login);
  const repoName = asString(repository.name);
  const [envOwner, envRepo] = (event.repository ?? "").split("/");
  const owner = ownerLogin || envOwner || "unknown";
  const repo = repoName || envRepo || "unknown";
  const defaultBranch = asString(repository.default_branch) || "main";
  return { owner, repo, defaultBranch };
}

function pullNumberFromEvent(event: ReviewEventInput): number {
  const payload = asRecord(event.payload);
  const pullRequest = asRecord(payload.pull_request);
  const issue = asRecord(payload.issue);
  const number = pullRequest.number ?? issue.number ?? payload.number ?? 0;
  return typeof number === "number" ? number : 0;
}

function placeholderPr(event: ReviewEventInput): PrContext {
  const { owner, repo } = repoFromEvent(event);
  const payload = asRecord(event.payload);
  const pullRequest = asRecord(payload.pull_request);
  const sender = asRecord(payload.sender);
  const user = asRecord(pullRequest.user);
  const head = asRecord(pullRequest.head);
  const base = asRecord(pullRequest.base);
  const headRepo = asRecord(head.repo);
  const actor =
    event.actor || asString(sender.login) || asString(user.login) || "unknown";
  const authorLogin = asString(user.login) || actor;
  const headRepoFullName = asStringOrUndefined(headRepo.full_name);
  return {
    owner,
    repo,
    pullNumber: pullNumberFromEvent(event),
    headSha: asString(head.sha),
    baseRef: asString(base.ref),
    baseSha: asString(base.sha),
    title: truncateString(asString(pullRequest.title), 1024),
    body: truncateString(asString(pullRequest.body), 8000),
    authorLogin,
    authorType: isBotActor(authorLogin, asStringOrUndefined(user.type))
      ? "Bot"
      : authorLogin === "unknown"
        ? "Unknown"
        : "User",
    isDraft: pullRequest.draft === true,
    isFork:
      headRepo.fork === true ||
      (headRepoFullName !== undefined &&
        headRepoFullName !== `${owner}/${repo}`),
    labels: Array.isArray(pullRequest.labels)
      ? pullRequest.labels
          .map((label) => asString(asRecord(label).name))
          .filter(Boolean)
      : [],
    authorHasWrite: false,
    baseBranchProtected: false,
    actor,
    actorType: isBotActor(actor, asStringOrUndefined(sender.type))
      ? "Bot"
      : "User",
    eventName: event.name,
    eventAction: event.action,
  };
}

function emptyRules(configMaxNits: number): EffectiveRules {
  return buildEffectiveRules({
    markdown: null,
    source: "none",
    rulesSha: null,
    branch: null,
    protectedBranch: false,
    configMaxNits,
  });
}

function skeletonGate(
  mode: Mode,
  reason: GateDecision["reason"],
  options: {
    trigger?: GateDecision["trigger"];
    headSha?: string;
    baseRef?: string;
    rulesBranch?: string;
    changeHash?: string;
    error?: string;
    command?: ReviewCommand;
  } = {},
): GateDecision {
  const gate: GateDecision = {
    shouldRun: false,
    reason,
    trigger: options.trigger ?? "none",
    addSubscriptionLabel: false,
    removeSubscriptionLabel: false,
    resetBudget: false,
    reviewMode: mode,
    headSha: options.headSha ?? "",
    baseRef: options.baseRef ?? "",
    rulesBranch: options.rulesBranch ?? "",
    changeHash: options.changeHash ?? "",
    hasOpenImportantStateChange: false,
  };
  if (options.command) gate.command = options.command;
  if (options.error !== undefined) gate.error = options.error;
  return gate;
}

interface PrepareIdentity {
  viewerLogin: string | null;
  botName: string | null;
}

function makeState(options: {
  createdAt: string;
  config: ReviewConfig;
  gate: GateDecision;
  pr: PrContext;
  ledgerBefore: Ledger;
  rules: EffectiveRules;
  diffMeta: ReviewState["diffMeta"];
  command?: ReviewCommand | null;
  threadsBefore?: ReviewState["threadsBefore"];
  fullDiffIndex?: DiffIndex | null;
  fixDiffIndex?: DiffIndex | null;
  identity?: PrepareIdentity;
}): ReviewState {
  return {
    version: 1,
    createdAt: options.createdAt,
    config: options.config,
    gate: options.gate,
    pr: options.pr,
    ledgerBefore: options.ledgerBefore,
    rules: options.rules,
    diffMeta: options.diffMeta,
    command: options.command ?? null,
    threadsBefore: options.threadsBefore ?? [],
    fullDiffIndex: options.fullDiffIndex ?? null,
    fixDiffIndex: options.fixDiffIndex ?? null,
    viewerLogin: options.identity?.viewerLogin ?? null,
    botName: options.identity?.botName ?? null,
  };
}

async function writeSkeleton(
  deps: PrepareDeps,
  input: {
    config: ReviewConfig;
    gate: GateDecision;
    pr: PrContext;
    identity: PrepareIdentity;
    ledgerBefore?: Ledger;
    rules?: EffectiveRules;
    command?: ReviewCommand | null;
    threadsBefore?: ReviewState["threadsBefore"];
  },
): Promise<void> {
  const state = makeState({
    createdAt: deps.clock?.now() ?? new Date().toISOString(),
    config: input.config,
    gate: input.gate,
    pr: input.pr,
    ledgerBefore: input.ledgerBefore ?? emptyLedger(),
    rules: input.rules ?? emptyRules(input.config.maxNits),
    diffMeta: {
      headSha: input.pr.headSha,
      baseRef: input.pr.baseRef,
      baseSha: input.pr.baseSha,
      changeHash: "",
      fullDiffHash: null,
    },
    command: input.command ?? null,
    threadsBefore: input.threadsBefore ?? [],
    identity: input.identity,
  });
  await deps.store.write(state);
}

function stickyLedger(
  comments: Array<{
    body: string;
    authorLogin: string;
    authorType: string;
  }>,
  identity: PrepareIdentity,
): { ledger: Ledger; warning?: string } {
  const sticky = findStickyComment(
    comments,
    identity.viewerLogin,
    identity.botName,
  );
  if (!sticky) return { ledger: emptyLedger() };
  const parsed = parseLedgerFromComment(sticky.body);
  return {
    ledger: parsed.ledger,
    ...(parsed.warning ? { warning: parsed.warning } : {}),
  };
}

async function loadPrContext(
  deps: PrepareDeps,
  prepareEnv: PreparedEnv,
  event: ReviewEventInput,
): Promise<{
  pr: PrContext;
  defaultBranch: string;
  rulesBranch: string;
}> {
  const payload = asRecord(event.payload);
  const number = pullNumberFromEvent(event);
  if (!number) throw new Error("Pull request number is missing from the event");
  const snapshot = await deps.github.getPullRequest(number);
  if (!snapshot) throw new Error(`Pull request #${number} could not be loaded`);

  const {
    owner,
    repo,
    defaultBranch: payloadDefaultBranch,
  } = repoFromEvent(event);
  let defaultBranch = payloadDefaultBranch;
  try {
    defaultBranch = await deps.github.getDefaultBranch();
  } catch {
    // fall back to the event payload
  }
  if (!defaultBranch) defaultBranch = "main";

  let authorHasWrite = false;
  if (
    snapshot.authorLogin &&
    !isBotActor(snapshot.authorLogin, snapshot.authorType)
  ) {
    try {
      const permission = await deps.github.getCollaboratorPermission(
        snapshot.authorLogin,
      );
      authorHasWrite =
        permission?.permission === "admin" ||
        permission?.permission === "write";
    } catch {
      authorHasWrite = false;
    }
  }

  const isFork = snapshot.headRepoIsFork;
  const rulesBranch = selectRulesBranch({
    ...(prepareEnv.baseBranch !== undefined
      ? { configuredBase: prepareEnv.baseBranch }
      : {}),
    prBaseRef: snapshot.baseRef,
    defaultBranch,
    authorHasWrite,
    isFork,
  }).branch;
  let baseBranchProtected = false;
  try {
    baseBranchProtected = await deps.github.isBranchProtected(rulesBranch);
  } catch {
    baseBranchProtected = false;
  }

  const sender = asRecord(payload.sender);
  const actor =
    event.actor || asString(sender.login) || snapshot.authorLogin || "unknown";
  const pr: PrContext = {
    owner,
    repo,
    pullNumber: number,
    headSha: snapshot.headSha,
    baseRef: snapshot.baseRef,
    baseSha: snapshot.baseSha,
    title: snapshot.title,
    body: truncateString(snapshot.body, 8000),
    authorLogin: snapshot.authorLogin,
    authorType: snapshot.authorType,
    isDraft: snapshot.isDraft,
    isFork,
    labels: snapshot.labels,
    authorHasWrite,
    baseBranchProtected,
    actor,
    actorType: isBotActor(actor, asStringOrUndefined(sender.type))
      ? "Bot"
      : "User",
    eventName: event.name,
    eventAction: event.action,
  };
  return { pr, defaultBranch, rulesBranch };
}

interface DiffResult {
  fullDiffIndex: DiffIndex;
  fullDiffText: string;
  fixDiffIndex: DiffIndex | null;
  fixDiffText: string | null;
}

async function fetchDiffByPlan(
  deps: PrepareDeps,
  pullNumber: number,
  plan: DiffFetchPlan,
): Promise<string | null> {
  if (plan.prefetchFrom && plan.sources.includes("git")) {
    try {
      await deps.git.fetchRef(plan.prefetchFrom, 1);
    } catch {
      // The previous head may already be present in the checkout.
    }
  }
  for (const source of plan.sources) {
    try {
      let text: string | null = null;
      if (source === "git") {
        text = await deps.git.diff(plan.from, plan.to);
      } else if (source === "github-pr") {
        text = await deps.github.getPrUnifiedDiff(pullNumber);
      } else {
        text = await deps.github.getCompareUnifiedDiff(plan.from, plan.to);
      }
      if (text !== null) return text;
    } catch {
      // try the next fallback source
    }
  }
  return null;
}

async function computeDiffs(
  deps: PrepareDeps,
  pr: PrContext,
  ledger: Ledger,
): Promise<DiffResult> {
  try {
    await deps.git.fetchRef(
      `+refs/pull/${pr.pullNumber}/head:refs/claude-review/pr-head`,
      1,
    );
  } catch {
    // The checkout may already contain the head commit; continue.
  }
  if (isSafeBranchName(pr.baseRef)) {
    try {
      await deps.git.fetchRef(
        `+refs/heads/${pr.baseRef}:refs/remotes/origin/${pr.baseRef}`,
        1,
      );
    } catch {
      // Fall back to API diff if git cannot fetch the base ref.
    }
  }

  let mergeBase: string | null = null;
  try {
    mergeBase = await deps.git.mergeBase(pr.baseSha, pr.headSha);
  } catch {
    mergeBase = null;
  }
  const fullPlan = planFullDiffFetch({
    mergeBase,
    baseSha: pr.baseSha,
    headSha: pr.headSha,
  });
  const fullDiffText = await fetchDiffByPlan(deps, pr.pullNumber, fullPlan);
  if (fullDiffText === null) {
    throw new Error("Unable to fetch the pull request diff");
  }
  const fullDiffIndex = parseUnifiedDiff(fullDiffText);

  const fixPlan = planFixDiffFetch({
    lastReviewedHeadSha: ledger.last_reviewed_head_sha,
    headSha: pr.headSha,
  });
  let fixDiffIndex: DiffIndex | null = null;
  let fixDiffText: string | null = null;
  if (fixPlan) {
    fixDiffText = await fetchDiffByPlan(deps, pr.pullNumber, fixPlan);
    if (fixDiffText !== null) {
      fixDiffIndex = parseUnifiedDiff(fixDiffText);
    }
  }

  return {
    fullDiffIndex,
    fullDiffText,
    fixDiffIndex,
    fixDiffText,
  };
}

interface RulesResult {
  rules: EffectiveRules;
  branch: string;
  protectedBranch: boolean;
}

async function loadRules(
  deps: PrepareDeps,
  config: ReviewConfig,
  pr: PrContext,
  defaultBranch: string,
  rulesBranch: string,
): Promise<RulesResult> {
  const fetchText = async (branch: string): Promise<string | null> => {
    if (!isSafeBranchName(branch)) return null;
    try {
      await deps.git.fetchRef(
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        1,
      );
    } catch {
      // continue with whatever the checkout has, then API fallback
    }
    try {
      const text = await deps.git.showFile(`origin/${branch}`, "REVIEW.md");
      if (text !== null) return text;
    } catch {
      // fall through to API
    }
    try {
      const result = await deps.github.getFileTextAtRef("REVIEW.md", branch);
      return result.text;
    } catch {
      return null;
    }
  };

  let branch = rulesBranch;
  let source: EffectiveRules["source"] = rulesSourceFor(
    pr.authorHasWrite,
    pr.isFork,
  );
  let text = await fetchText(branch);
  const fallbackBranch = fallbackRulesBranch(branch, defaultBranch);
  if (text === null && fallbackBranch) {
    branch = fallbackBranch;
    source = "default";
    text = await fetchText(branch);
  }
  if (text === null) source = "none";

  let rulesSha: string | null = null;
  if (text !== null) {
    try {
      rulesSha = await deps.git.revParse(`origin/${branch}`);
    } catch {
      rulesSha = null;
    }
    if (!rulesSha) {
      try {
        rulesSha = await deps.github.getRefSha(branch);
      } catch {
        rulesSha = null;
      }
    }
  }

  let protectedBranch = false;
  if (text !== null) {
    if (branch === rulesBranch) {
      protectedBranch = pr.baseBranchProtected;
    } else {
      try {
        protectedBranch = await deps.github.isBranchProtected(branch);
      } catch {
        protectedBranch = false;
      }
    }
  }

  const rules = buildEffectiveRules({
    markdown: text,
    source,
    rulesSha,
    branch: text === null ? null : branch,
    protectedBranch,
    configMaxNits: config.maxNits,
  });
  return { rules, branch, protectedBranch };
}

export async function runPrepareReview(
  deps: PrepareDeps,
): Promise<PrepareResult> {
  const warnings: string[] = [];
  const log = deps.log ?? (() => {});
  const logGateDecision = (gate: GateDecision): void => {
    log(formatGateDecisionLine(gate));
  };
  const env = deps.env;

  try {
    await deps.store.clear();
  } catch (error) {
    warnings.push(`Failed to clear previous review state: ${String(error)}`);
  }

  const prepareEnv = parsePrepareEnv(env);
  const configResult = parseReviewConfig(prepareEnv.configInput);
  let viewerLogin: string | null = null;
  try {
    viewerLogin = await deps.github.getAuthenticatedLogin();
  } catch {
    viewerLogin = null;
  }
  const identity: PrepareIdentity = {
    viewerLogin,
    botName: prepareEnv.botName ?? null,
  };

  const fallbackPr = placeholderPr(deps.event);

  if (!configResult.ok) {
    warnings.push(configResult.configError);
    log(configResult.configError);
    const gate = skeletonGate(configResult.reviewMode, "config-error", {
      error: configResult.configError,
    });
    await writeSkeleton(deps, {
      config: configResult.config,
      gate,
      pr: fallbackPr,
      identity,
    });
    logGateDecision(gate);
    return {
      outputs: {
        should_run: "false",
        prompt: "",
        claude_args: "",
        review_mode: configResult.reviewMode,
      },
      exitCode: 0,
      warnings,
    };
  }

  const config = configResult.config;

  const skipWithSkeleton = async (
    reason: GateDecision["reason"],
    options: { command?: ReviewCommand; error?: string } = {},
  ): Promise<PrepareResult> => {
    const gate = skeletonGate(config.mode, reason, {
      error: options.error,
      command: options.command,
    });
    await writeSkeleton(deps, {
      config,
      gate,
      pr: fallbackPr,
      identity,
    });
    logGateDecision(gate);
    return {
      outputs: {
        should_run: "false",
        prompt: "",
        claude_args: "",
        review_mode: config.mode,
      },
      exitCode: 0,
      warnings,
    };
  };

  const eventName = deps.event.name;
  const payload = asRecord(deps.event.payload);
  const eventAction = deps.event.action ?? asStringOrUndefined(payload.action);
  const logEventName = eventName.replace(/[\r\n]+/g, " ");
  const logEventAction = (eventAction ?? "unset").replace(/[\r\n]+/g, " ");
  log(`Review gate input: event=${logEventName} action=${logEventAction}`);

  let command: ReviewCommand | null = null;
  let issueIsPullRequest: boolean | undefined;
  let commentAuthor: { login: string; type?: string } | null = null;

  if (eventName === "issue_comment") {
    issueIsPullRequest = Boolean(asRecord(payload.issue).pull_request);
    if (!issueIsPullRequest) {
      return skipWithSkeleton("not-pr");
    }
    if (eventAction !== "created") {
      return skipWithSkeleton("unsupported-event");
    }
    command = parseReviewCommand(
      asString(asRecord(payload.comment).body),
      config.triggerPhrase,
    );
    if (!command) {
      return skipWithSkeleton("not-command");
    }
    const commentUser = asRecord(asRecord(payload.comment).user);
    const commentType = asStringOrUndefined(commentUser.type);
    commentAuthor = {
      login: asString(commentUser.login),
      ...(commentType !== undefined ? { type: commentType } : {}),
    };
  } else if (
    eventName !== "pull_request" &&
    eventName !== "pull_request_target"
  ) {
    return skipWithSkeleton("unsupported-event");
  }

  let resolved: Awaited<ReturnType<typeof loadPrContext>>;
  try {
    resolved = await loadPrContext(deps, prepareEnv, deps.event);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(message);
    log(message);
    const gate = skeletonGate(config.mode, "error", { error: message });
    await writeSkeleton(deps, {
      config,
      gate,
      pr: fallbackPr,
      identity,
    });
    logGateDecision(gate);
    return {
      outputs: {
        should_run: "false",
        prompt: "",
        claude_args: "",
        review_mode: config.mode,
      },
      exitCode: 0,
      warnings,
    };
  }
  const { pr, defaultBranch, rulesBranch } = resolved;

  let ledger = emptyLedger();
  let threads: ReviewState["threadsBefore"] = [];
  let diffs: DiffResult | null = null;
  let rules: EffectiveRules = emptyRules(config.maxNits);
  let rulesBranchResult = rulesBranch;

  try {
    const comments = await deps.github.listIssueComments(pr.pullNumber);
    const loaded = stickyLedger(comments, identity);
    ledger = loaded.ledger;
    if (loaded.warning) {
      warnings.push(loaded.warning);
      log(loaded.warning);
    }

    try {
      threads = resolveThreadOwnership(
        await deps.github.listReviewThreads(pr.pullNumber),
        identity.viewerLogin,
        identity.botName,
      );
    } catch {
      threads = [];
    }

    diffs = await computeDiffs(deps, pr, ledger);

    const loadedRules = await loadRules(
      deps,
      config,
      pr,
      defaultBranch,
      rulesBranch,
    );
    rules = loadedRules.rules;
    rulesBranchResult = loadedRules.branch;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(message);
    log(message);
    const gate = skeletonGate(config.mode, "error", {
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      rulesBranch,
      error: message,
    });
    await writeSkeleton(deps, {
      config,
      gate,
      pr,
      ledgerBefore: ledger,
      rules,
      threadsBefore: threads,
      identity,
    });
    logGateDecision(gate);
    return {
      outputs: {
        should_run: "false",
        prompt: "",
        claude_args: "",
        review_mode: config.mode,
      },
      exitCode: 0,
      warnings,
    };
  }

  const changeHash = diffs.fullDiffIndex.changeHash;
  const hasOpenImportantStateChange = detectOpenImportantStateChange(
    ledger,
    threads,
  );

  let commentPermission: {
    permission?: string;
    roleName?: string;
  } | null = null;
  if (eventName === "issue_comment" && command && commentAuthor?.login) {
    if (!isBotActor(commentAuthor.login, commentAuthor.type)) {
      try {
        commentPermission = await deps.github.getCollaboratorPermission(
          commentAuthor.login,
        );
      } catch {
        commentPermission = null;
      }
    }
  }

  const gate = decideRun({
    config,
    pr,
    ledger,
    changeHash,
    rulesBranch: rulesBranchResult,
    allowForkPrs: prepareEnv.allowForkPrs,
    eventName,
    eventAction,
    command,
    hasOpenImportantStateChange,
    issueIsPullRequest,
    commentAuthor,
    commentPermission,
  });

  let prompt = "";
  let claudeArgs = "";
  let finalGate = gate;

  if (gate.shouldRun) {
    const plan = planRound({
      ledger,
      gate,
      eventAction: pr.eventAction,
    });
    const round = plan.round;
    const incremental = plan.mode === "incremental";
    if (incremental && !diffs.fixDiffIndex) {
      const message = "Unable to compute the incremental diff for re-review";
      warnings.push(message);
      const errorState = makeState({
        createdAt: deps.clock?.now() ?? new Date().toISOString(),
        config,
        gate: skeletonGate(config.mode, "error", {
          headSha: pr.headSha,
          baseRef: pr.baseRef,
          rulesBranch: rulesBranchResult,
          changeHash,
          error: message,
        }),
        pr,
        ledgerBefore: ledger,
        rules,
        diffMeta: {
          headSha: pr.headSha,
          baseRef: pr.baseRef,
          baseSha: pr.baseSha,
          changeHash,
          fullDiffHash: diffs.fullDiffIndex.changeHash,
        },
        fullDiffIndex: diffs.fullDiffIndex,
        fixDiffIndex: diffs.fixDiffIndex,
        threadsBefore: threads,
        identity,
      });
      await deps.store.write(errorState);
      logGateDecision(errorState.gate);
      return {
        outputs: {
          should_run: "false",
          prompt: "",
          claude_args: "",
          review_mode: config.mode,
        },
        exitCode: 0,
        warnings,
      };
    }

    prompt = buildReviewPrompt({
      pr,
      config,
      gate,
      ledger,
      rules,
      round,
      diffText:
        incremental && diffs.fixDiffText
          ? diffs.fixDiffText
          : diffs.fullDiffText,
      diffSource: incremental ? "fix" : "full",
      existingThreads: threads,
    });
    claudeArgs = buildReviewClaudeArgs({
      userClaudeArgs: prepareEnv.userClaudeArgs,
      maxTurns: config.maxTurns,
      maxBudgetUsd: config.maxBudgetUsd,
    });
  }

  const state = makeState({
    createdAt: deps.clock?.now() ?? new Date().toISOString(),
    config,
    gate: finalGate,
    pr,
    ledgerBefore: ledger,
    rules,
    diffMeta: {
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      baseSha: pr.baseSha,
      changeHash,
      fullDiffHash: diffs.fullDiffIndex.changeHash,
    },
    command,
    threadsBefore: threads,
    fullDiffIndex: diffs.fullDiffIndex,
    fixDiffIndex: diffs.fixDiffIndex,
    identity,
  });
  await deps.store.write(state);
  logGateDecision(state.gate);

  return {
    outputs: {
      should_run: gate.shouldRun ? "true" : "false",
      prompt,
      claude_args: claudeArgs,
      review_mode: config.mode,
    },
    exitCode: 0,
    warnings,
  };
}
