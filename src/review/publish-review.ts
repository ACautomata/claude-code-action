import { findStickyComment, formatSkippedSummary } from "./formatter";
import { emptyLedger, parseLedgerFromComment } from "./ledger";
import type { GitHubPort, StateStore } from "./ports";
import { reduceReview, toReviewOutcome } from "./reducer";
import { parseStructuredOutput } from "./schema";
import type { ReviewState } from "./state";
import type { Disposition, Ledger, PlannedAction, Verdict } from "./types";
import { computeDisposition } from "./verdict";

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
}

export interface PublishResult {
  outputs: PublishOutputs;
  exitCode: 0 | 1;
  summary: string;
}

function countOpenImportant(ledger: Ledger): number {
  return ledger.findings.filter(
    (finding) => finding.severity === "Important" && finding.status === "open",
  ).length;
}

function suppressedTotal(ledger: Ledger): number {
  return (
    ledger.totals.suppressed_repeats + ledger.totals.out_of_delta_suppressed
  );
}

function buildOutputs(input: {
  ledger: Ledger;
  verdict: Verdict;
  importantCount?: number;
  nitCount?: number;
  suppressedCount?: number;
}): PublishOutputs {
  return {
    review_verdict: input.verdict,
    review_round: String(input.ledger.round),
    review_important_count: String(
      input.importantCount ?? countOpenImportant(input.ledger),
    ),
    review_nit_count: String(input.nitCount ?? 0),
    review_suppressed_count: String(
      input.suppressedCount ?? suppressedTotal(input.ledger),
    ),
    review_ledger: JSON.stringify(input.ledger),
  };
}

function resultForDisposition(
  ledger: Ledger,
  disposition: Disposition,
  summary: string,
): PublishResult {
  return {
    outputs: buildOutputs({
      ledger,
      verdict: disposition.verdict,
      importantCount: disposition.importantCount,
      nitCount: disposition.nitCount,
      suppressedCount: disposition.suppressedCount,
    }),
    exitCode: disposition.exitCode,
    summary,
  };
}

function errorSummary(reason: string): string {
  return `## Claude Code Review\n\n**Verdict:** \`error\`\n\n${reason}\n\nNo review comments were posted.`;
}

function skipSummary(reason: string, ledger: Ledger): string {
  return `## Claude Code Review\n\n**Verdict:** \`skipped\`\n\n${formatSkippedSummary(reason)}\n\nRound: ${ledger.round} · Open Important: ${countOpenImportant(ledger)}`;
}

function reviewSummary(disposition: Disposition, ledger: Ledger): string {
  return [
    "## Claude Code Review",
    "",
    `**Verdict:** \`${disposition.verdict}\` · **Round:** ${disposition.round}`,
    "",
    `- Open Important: ${disposition.importantCount}`,
    `- Nits shown: ${disposition.nitCount}`,
    `- Suppressed: ${disposition.suppressedCount}`,
    `- Head: \`${ledger.last_reviewed_head_sha ?? "unknown"}\``,
  ].join("\n");
}

function describeError(error: unknown): string {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: number }).status;
    if (typeof status === "number") return `HTTP ${status}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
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
        const sticky = findStickyComment(comments);
        if (sticky) {
          try {
            await github.updateIssueComment(sticky.id, action.body);
          } catch (error) {
            const refreshed = await github
              .listIssueComments(pullNumber)
              .catch(() => comments);
            const current = findStickyComment(refreshed);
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
  const env = deps.env;

  let state: ReviewState | null = null;
  try {
    state = await deps.store.read();
  } catch (error) {
    log(`Failed to read review state: ${describeError(error)}`);
    state = null;
  }

  if (!state) {
    const mode = env.REVIEW_MODE === "enforce" ? "enforce" : "observe";
    const ledger = emptyLedger();
    const disposition = computeDisposition({
      mode,
      round: 0,
      importantCount: 0,
      nitCount: 0,
      suppressedCount: 0,
      status: "active",
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      errorSummary(
        "Review state was missing; the prepare step did not complete.",
      ),
    );
  }

  const mode = state.config.mode;

  if (state.gate.reason === "config-error") {
    const ledger = state.ledgerBefore;
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "config-error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      errorSummary(
        `Review configuration error: ${state.gate.error ?? "invalid configuration"}`,
      ),
    );
  }

  if (state.gate.reason === "error") {
    const ledger = state.ledgerBefore;
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      errorSummary(state.gate.error ?? "Review preparation failed."),
    );
  }

  if (!state.gate.shouldRun) {
    const ledger = state.ledgerBefore;
    const outcome = state.gate.escalationOnly ? "escalated" : "skipped";
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome,
    });
    return resultForDisposition(
      ledger,
      disposition,
      skipSummary(String(state.gate.reason), ledger),
    );
  }

  if (env.REVIEW_RUN_CONCLUSION === "failure") {
    const ledger = state.ledgerBefore;
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      errorSummary("The Claude review run finished with conclusion failure."),
    );
  }

  const parsed = parseStructuredOutput(env.STRUCTURED_OUTPUT);
  if (!parsed.ok) {
    const ledger = state.ledgerBefore;
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      errorSummary(parsed.reason),
    );
  }

  const pullNumber = state.pr.pullNumber;

  // Stale check before any GitHub write.
  let currentHead: string | null = null;
  try {
    const current = await deps.github.getPullRequest(pullNumber);
    currentHead = current?.headSha ?? null;
  } catch (error) {
    log(`Could not verify pull request head: ${describeError(error)}`);
  }
  if (currentHead === null) {
    const ledger = state.ledgerBefore;
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "error",
    });
    return resultForDisposition(
      ledger,
      disposition,
      errorSummary("Could not verify the pull request head before publishing."),
    );
  }
  if (currentHead !== state.pr.headSha) {
    const ledger = state.ledgerBefore;
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "skipped",
      stale: true,
    });
    return resultForDisposition(
      ledger,
      disposition,
      `## Claude Code Review\n\nReview expired: head moved from ${state.pr.headSha} to ${currentHead}. No comments were posted.`,
    );
  }

  let comments: Array<{
    id: number;
    body: string;
    authorLogin: string;
    authorType: string;
  }> = [];
  try {
    comments = await deps.github.listIssueComments(pullNumber);
  } catch (error) {
    log(`Could not list issue comments: ${describeError(error)}`);
    comments = [];
  }

  const sticky = findStickyComment(comments);
  if (sticky) {
    const stickyLedger = parseLedgerFromComment(sticky.body).ledger;
    if (
      stickyLedger.round !== state.ledgerBefore.round ||
      stickyLedger.last_reviewed_head_sha !==
        state.ledgerBefore.last_reviewed_head_sha
    ) {
      const ledger = state.ledgerBefore;
      const disposition = computeDisposition({
        mode,
        round: ledger.round,
        importantCount: countOpenImportant(ledger),
        nitCount: 0,
        suppressedCount: suppressedTotal(ledger),
        status: ledger.status,
        outcome: "skipped",
        stale: true,
      });
      return resultForDisposition(
        ledger,
        disposition,
        "## Claude Code Review\n\nReview expired: the sticky Review Ledger changed concurrently. No comments were posted.",
      );
    }
  }

  let threads: Awaited<ReturnType<typeof deps.github.listReviewThreads>> = [];
  try {
    threads = await deps.github.listReviewThreads(pullNumber);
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
    await executeAction(action, deps, pullNumber, comments, warnings);
  }

  const summary = [
    reviewSummary(reduction.disposition, reduction.nextLedger),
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
