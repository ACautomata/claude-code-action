import { redactSecrets } from "../github/utils/sanitizer";
import { parsePublishEnv } from "./config";
import { evaluateFreshness } from "./freshness";
import {
  findStickyComment,
  formatConcurrentLedgerSummary,
  formatErrorSummary,
  formatEscalationOnlySummary,
  formatEscalationStickyComment,
  formatHeadUnavailableSummary,
  formatRateLimitSummary,
  formatReviewSummary,
  formatSkipSummary,
  formatStaleHeadSummary,
} from "./formatter";
import { resolveThreadOwnership, type Identity } from "./identity";
import {
  emptyLedger,
  lastLedgerMarkerVersion,
  markLedgerEscalated,
  openImportantCount,
  parseLedgerFromComment,
  replaceLedgerMarkerInBody,
  suppressedTotal,
} from "./ledger";
import type { GitHubPort, StateStore } from "./ports";
import { providerRateLimitToJson, type ProviderRateLimit } from "./rate-limit";
import {
  preprocessLedgerForCommand,
  reduceReview,
  toReviewOutcome,
} from "./reducer";
import { parseStructuredOutput } from "./schema";
import type { ReviewState } from "./state";
import type { Disposition, Ledger, PlannedAction, Verdict } from "./types";
import { computeDispositionForLedger } from "./verdict";

export interface PublishDeps {
  github: GitHubPort;
  store: StateStore;
  env: Record<string, string | undefined>;
  clock?: { now(): string };
  log?: (message: string) => void;
}

export interface PublishOutputs {
  review_verdict: Verdict;
  review_round: string;
  review_important_count: string;
  review_nit_count: string;
  review_suppressed_count: string;
  review_ledger: string;
  review_rate_limit: string;
}

export interface PublishResult {
  outputs: PublishOutputs;
  exitCode: 0 | 1;
  summary: string;
}

function buildOutputs(input: {
  ledger: Ledger;
  verdict: Verdict;
  importantCount?: number;
  nitCount?: number;
  suppressedCount?: number;
  rateLimit?: ProviderRateLimit;
}): PublishOutputs {
  return {
    review_verdict: input.verdict,
    review_round: String(input.ledger.round),
    review_important_count: String(
      input.importantCount ?? openImportantCount(input.ledger),
    ),
    review_nit_count: String(input.nitCount ?? 0),
    review_suppressed_count: String(
      input.suppressedCount ?? suppressedTotal(input.ledger),
    ),
    review_ledger: redactSecrets(JSON.stringify(input.ledger)),
    review_rate_limit: input.rateLimit
      ? providerRateLimitToJson(input.rateLimit)
      : "",
  };
}

function resultForDisposition(
  ledger: Ledger,
  disposition: Disposition,
  summary: string,
  rateLimit?: ProviderRateLimit,
): PublishResult {
  return {
    outputs: buildOutputs({
      ledger,
      verdict: disposition.verdict,
      importantCount: disposition.importantCount,
      nitCount: disposition.nitCount,
      suppressedCount: disposition.suppressedCount,
      ...(rateLimit ? { rateLimit } : {}),
    }),
    exitCode: disposition.exitCode,
    summary: redactSecrets(summary),
  };
}

function describeError(error: unknown): string {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: number }).status;
    if (typeof status === "number") return `HTTP ${status}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(message).slice(0, 200);
}

type CommentRec = {
  id: number;
  body: string;
  authorLogin: string;
  authorType: string;
};

function stalePublishResult(
  state: ReviewState,
  message: string,
): PublishResult {
  const ledger = state.ledgerBefore;
  const disposition = computeDispositionForLedger(ledger, state.config.mode, {
    outcome: "skipped",
    stale: true,
  });
  return resultForDisposition(ledger, disposition, message);
}

async function resolvePublishIdentity(
  deps: PublishDeps,
  state: ReviewState,
): Promise<Identity> {
  const botName = state.botName ?? null;
  if (state.viewerLogin !== undefined) {
    return { viewerLogin: state.viewerLogin, botName };
  }
  let viewerLogin: string | null = null;
  try {
    viewerLogin = await deps.github.getAuthenticatedLogin();
  } catch {
    viewerLogin = null;
  }
  return { viewerLogin, botName };
}

/**
 * Read-only freshness gate applied before any GitHub write: the PR head must
 * still match the reviewed head, and the sticky ledger must not have been
 * changed by a concurrent run.
 */
async function checkFreshness(
  deps: PublishDeps,
  state: ReviewState,
  identity: Identity,
): Promise<
  { ok: true; comments: CommentRec[] } | { ok: false; result: PublishResult }
> {
  const log = deps.log ?? (() => {});
  const ledger = state.ledgerBefore;
  let currentHead: string | null = null;
  try {
    const current = await deps.github.getPullRequest(state.pr.pullNumber);
    currentHead = current?.headSha ?? null;
  } catch (error) {
    log(`Could not verify pull request head: ${describeError(error)}`);
  }

  let comments: CommentRec[] = [];
  let stickyLedger: Ledger | null = null;
  let stickyMarkerVersion: number | null = null;
  if (currentHead !== null) {
    try {
      comments = await deps.github.listIssueComments(state.pr.pullNumber);
    } catch (error) {
      log(`Could not list issue comments: ${describeError(error)}`);
      comments = [];
    }
    const sticky = findStickyComment(
      comments,
      identity.viewerLogin,
      identity.botName,
    );
    if (sticky) {
      stickyLedger = parseLedgerFromComment(sticky.body).ledger;
      stickyMarkerVersion = lastLedgerMarkerVersion(sticky.body);
    }
  }

  const evaluation = evaluateFreshness({
    expectedHeadSha: state.pr.headSha,
    currentHeadSha: currentHead,
    expectedLedger: ledger,
    stickyLedger,
    stickyMarkerVersion,
  });
  if (evaluation.ok) return { ok: true, comments };
  if (evaluation.kind === "head-unavailable") {
    const disposition = computeDispositionForLedger(ledger, state.config.mode, {
      outcome: "error",
    });
    return {
      ok: false,
      result: resultForDisposition(
        ledger,
        disposition,
        formatHeadUnavailableSummary(),
      ),
    };
  }
  if (evaluation.kind === "head-moved") {
    return {
      ok: false,
      result: stalePublishResult(
        state,
        formatStaleHeadSummary(
          state.pr.headSha,
          evaluation.currentHeadSha ?? "unknown",
        ),
      ),
    };
  }
  return {
    ok: false,
    result: stalePublishResult(state, formatConcurrentLedgerSummary()),
  };
}

async function executeAction(
  action: PlannedAction,
  deps: PublishDeps,
  pullNumber: number,
  comments: Array<{
    id: number;
    body: string;
    authorLogin: string;
    authorType: string;
  }>,
  warnings: string[],
  identity: Identity,
): Promise<void> {
  const { github } = deps;
  const warn = (message: string) => {
    warnings.push(message);
    deps.log?.(message);
  };
  try {
    switch (action.type) {
      case "resolve-thread":
        await github.resolveReviewThread(action.threadId);
        break;
      case "reply-to-thread":
        await github.replyToReviewComment(action.threadCommentId, action.body);
        break;
      case "create-review": {
        const payload = {
          commitId: action.commitId,
          ...(action.body !== undefined ? { body: action.body } : {}),
          comments: action.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            ...(comment.startLine !== undefined
              ? { startLine: comment.startLine }
              : {}),
            side: comment.side,
            body: comment.body,
          })),
        };
        try {
          await github.createPullRequestReview(payload);
        } catch (error) {
          if (action.comments.length > 1) {
            warn(
              `Batch review failed (${describeError(error)}); retrying comments individually`,
            );
            for (const comment of action.comments) {
              try {
                await github.createPullRequestReview({
                  ...payload,
                  comments: [
                    {
                      path: comment.path,
                      line: comment.line,
                      ...(comment.startLine !== undefined
                        ? { startLine: comment.startLine }
                        : {}),
                      side: comment.side,
                      body: comment.body,
                    },
                  ],
                });
              } catch (commentError) {
                warn(
                  `Dropping inline comment for ${comment.path}:${comment.line} (${describeError(commentError)})`,
                );
              }
            }
          } else {
            warn(
              `Inline review failed (${describeError(error)}); findings remain in the summary`,
            );
          }
        }
        break;
      }
      case "add-label":
        await github.addLabel(pullNumber, action.label);
        break;
      case "remove-label":
        await github.removeLabel(pullNumber, action.label);
        break;
      case "upsert-sticky": {
        const sticky = findStickyComment(
          comments,
          identity.viewerLogin,
          identity.botName,
        );
        if (sticky) {
          try {
            await github.updateIssueComment(sticky.id, action.body);
          } catch (error) {
            const refreshed = await github
              .listIssueComments(pullNumber)
              .catch(() => comments);
            const current = findStickyComment(
              refreshed,
              identity.viewerLogin,
              identity.botName,
            );
            if (current) {
              await github.updateIssueComment(current.id, action.body);
            } else {
              throw error;
            }
          }
        } else {
          await github.createIssueComment(pullNumber, action.body);
        }
        break;
      }
    }
  } catch (error) {
    warn(`Planned action ${action.type} failed (${describeError(error)})`);
  }
}

export async function runPublishReview(
  deps: PublishDeps,
): Promise<PublishResult> {
  try {
    return await runPublish(deps);
  } finally {
    try {
      await deps.store.remove();
    } catch (error) {
      deps.log?.(`Failed to remove review state: ${describeError(error)}`);
    }
  }
}

async function runPublish(deps: PublishDeps): Promise<PublishResult> {
  const warnings: string[] = [];
  const log = deps.log ?? (() => {});
  const publishEnv = parsePublishEnv(deps.env);

  let state: ReviewState | null = null;
  try {
    state = await deps.store.read();
  } catch (error) {
    log(`Failed to read review state: ${describeError(error)}`);
    state = null;
  }

  if (!state) {
    const ledger = emptyLedger();
    const disposition = computeDispositionForLedger(ledger, publishEnv.mode, {
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      formatErrorSummary(
        "Review state was missing; the prepare step did not complete.",
      ),
    );
  }

  const mode = state.config.mode;

  if (state.gate.reason === "config-error") {
    const ledger = state.ledgerBefore;
    const disposition = computeDispositionForLedger(ledger, mode, {
      outcome: "config-error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      formatErrorSummary(
        `Review configuration error: ${state.gate.error ?? "invalid configuration"}`,
      ),
    );
  }

  if (state.gate.reason === "error") {
    const ledger = state.ledgerBefore;
    const disposition = computeDispositionForLedger(ledger, mode, {
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      formatErrorSummary(state.gate.error ?? "Review preparation failed."),
    );
  }

  const identity = await resolvePublishIdentity(deps, state);

  if (!state.gate.shouldRun) {
    const gate = state.gate;
    const warnings: string[] = [];
    const pullNumber = state.pr.pullNumber;
    const label = state.config.subscriptionLabel;
    const isStop = gate.reason === "command-stop";
    const isEscalationOnly = Boolean(gate.escalationOnly);
    let ledger = state.ledgerBefore;
    let comments: CommentRec[] = [];

    if (isStop || gate.addSubscriptionLabel || isEscalationOnly) {
      const freshness = await checkFreshness(deps, state, identity);
      if (!freshness.ok) return freshness.result;
      comments = freshness.comments;
    }

    if (isStop) {
      ledger = preprocessLedgerForCommand(ledger, gate);
      if (gate.removeSubscriptionLabel) {
        try {
          await deps.github.removeLabel(pullNumber, label);
        } catch (error) {
          const message = `Failed to remove label ${label}: ${describeError(error)}`;
          warnings.push(message);
          log(message);
        }
      }
      try {
        const sticky = findStickyComment(
          comments,
          identity.viewerLogin,
          identity.botName,
        );
        if (sticky) {
          await deps.github.updateIssueComment(
            sticky.id,
            replaceLedgerMarkerInBody(sticky.body, ledger),
          );
        }
      } catch (error) {
        const message = `Failed to update the Review Ledger after stop: ${describeError(error)}`;
        warnings.push(message);
        log(message);
      }
    } else if (isEscalationOnly) {
      ledger = markLedgerEscalated(ledger);
      if (gate.removeSubscriptionLabel || state.pr.labels.includes(label)) {
        try {
          await deps.github.removeLabel(pullNumber, label);
        } catch (error) {
          const message = `Failed to remove label ${label}: ${describeError(error)}`;
          warnings.push(message);
          log(message);
        }
      }
      try {
        const body = formatEscalationStickyComment(
          ledger,
          state.pr.headSha,
          state.config.maxRounds,
        );
        const sticky = findStickyComment(
          comments,
          identity.viewerLogin,
          identity.botName,
        );
        if (sticky) {
          await deps.github.updateIssueComment(sticky.id, body);
        } else {
          await deps.github.createIssueComment(pullNumber, body);
        }
      } catch (error) {
        const message = `Failed to publish the escalation summary: ${describeError(error)}`;
        warnings.push(message);
        log(message);
      }
    } else if (gate.addSubscriptionLabel) {
      try {
        await deps.github.addLabel(pullNumber, label);
      } catch (error) {
        const message = `Failed to add label ${label}: ${describeError(error)}`;
        warnings.push(message);
        log(message);
      }
    }

    const outcome = gate.escalationOnly ? "escalated" : "skipped";
    const disposition = computeDispositionForLedger(ledger, mode, {
      outcome,
    });
    const baseSummary = isEscalationOnly
      ? formatEscalationOnlySummary(ledger, state.config.maxRounds)
      : isStop
        ? formatSkipSummary("command-stop", ledger)
        : formatSkipSummary(String(gate.reason), ledger);
    const summary = warnings.length
      ? [
          baseSummary,
          "",
          "### Warnings",
          ...warnings.map((warning) => `- ${warning}`),
        ].join("\n")
      : baseSummary;
    return resultForDisposition(ledger, disposition, summary);
  }

  if (publishEnv.runConclusion !== "success") {
    const ledger = state.ledgerBefore;
    if (publishEnv.providerRateLimit) {
      // A provider 429 is a self-healing external window, not a review result:
      // make zero GitHub writes, keep the ledger/round/counts unchanged, and
      // do not consume the round cap or escalate.
      const rateLimit = publishEnv.providerRateLimit;
      const disposition = computeDispositionForLedger(ledger, mode, {
        outcome: "rate-limited",
      });
      return resultForDisposition(
        ledger,
        disposition,
        formatRateLimitSummary(rateLimit, ledger),
        rateLimit,
      );
    }
    const disposition = computeDispositionForLedger(ledger, mode, {
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      formatErrorSummary(
        `The Claude review run did not succeed (conclusion: ${publishEnv.runConclusion || "missing"}).`,
      ),
    );
  }

  const parsed = parseStructuredOutput(publishEnv.structuredOutput);
  if (!parsed.ok) {
    const ledger = state.ledgerBefore;
    const disposition = computeDispositionForLedger(ledger, mode, {
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      formatErrorSummary(parsed.reason),
    );
  }

  const pullNumber = state.pr.pullNumber;

  // Stale head and concurrent sticky Ledger checks before any GitHub write.
  const freshness = await checkFreshness(deps, state, identity);
  if (!freshness.ok) return freshness.result;
  const comments = freshness.comments;

  let threads: Awaited<ReturnType<typeof deps.github.listReviewThreads>> = [];
  try {
    threads = resolveThreadOwnership(
      await deps.github.listReviewThreads(pullNumber),
      identity.viewerLogin,
      identity.botName,
    );
  } catch (error) {
    log(`Could not list review threads: ${describeError(error)}`);
    threads = [];
  }

  const outcome = toReviewOutcome(
    parsed.value,
    state.fullDiffIndex ?? state.fixDiffIndex,
  );
  const reduction = reduceReview({
    ledger: state.ledgerBefore,
    pr: state.pr,
    config: state.config,
    gate: state.gate,
    outcome,
    fullDiff: state.fullDiffIndex,
    fixDiff: state.fixDiffIndex,
    existingThreads: threads,
    staleHead: false,
    rules: state.rules,
  });

  for (const action of reduction.actions) {
    await executeAction(action, deps, pullNumber, comments, warnings, identity);
  }

  const summary = [
    formatReviewSummary(
      reduction.disposition,
      reduction.nextLedger,
      state.config.maxRounds,
    ),
    ...(warnings.length > 0
      ? ["", "### Warnings", ...warnings.map((warning) => `- ${warning}`)]
      : []),
  ].join("\n");

  return resultForDisposition(
    reduction.nextLedger,
    reduction.disposition,
    summary,
  );
}
