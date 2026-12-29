import {
  findStickyComment,
  formatSkippedSummary,
  formatStickyComment,
} from "./formatter";
import {
  buildEscalationSummary,
  formatEscalationSection,
} from "./escalation-format";
import {
  encodeLedgerMarker,
  emptyLedger,
  MAX_LEDGER_MARKER_CHARS,
  parseLedgerFromComment,
  trimLedgerForStorage,
} from "./ledger";
import type { GitHubPort, StateStore } from "./ports";
import {
  preprocessLedgerForCommand,
  reduceReview,
  toReviewOutcome,
} from "./reducer";
import { parseStructuredOutput } from "./schema";
import type { ReviewState } from "./state";
import type {
  Disposition,
  Ledger,
  LedgerFinding,
  PlannedAction,
  Verdict,
} from "./types";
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

function reviewSummary(
  disposition: Disposition,
  ledger: Ledger,
  maxRounds?: number,
): string {
  const lines = [
    "## Claude Code Review",
    "",
    `**Verdict:** \`${disposition.verdict}\` · **Round:** ${disposition.round}`,
    "",
    `- Open Important: ${disposition.importantCount}`,
    `- Nits shown: ${disposition.nitCount}`,
    `- Suppressed: ${disposition.suppressedCount}`,
    `- Head: \`${ledger.last_reviewed_head_sha ?? "unknown"}\``,
  ];
  if (disposition.verdict === "escalated") {
    lines.push(
      "",
      formatEscalationSection(
        buildEscalationSummary(ledger, maxRounds ?? ledger.round),
      ),
    );
  }
  return lines.join("\n");
}

function describeError(error: unknown): string {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: number }).status;
    if (typeof status === "number") return `HTTP ${status}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
}

const LEDGER_MARKER_RE =
  /<!--\s*claude-review-ledger:v\d+:[A-Za-z0-9_-]+\s*-->/g;

function replaceLedgerMarker(body: string, ledger: Ledger): string {
  const storage = trimLedgerForStorage(ledger);
  const marker = encodeLedgerMarker(storage.ledger);
  if (marker.length > MAX_LEDGER_MARKER_CHARS) return body;
  const matches = [...body.matchAll(LEDGER_MARKER_RE)];
  const last = matches.at(-1);
  if (!last) {
    return `${body.trimEnd()}\n\n${marker}`;
  }
  const start = last.index ?? 0;
  return `${body.slice(0, start)}${marker}${body.slice(start + last[0].length)}`;
}

type CommentRec = {
  id: number;
  body: string;
  authorLogin: string;
  authorType: string;
};

function sortOpenImportant(ledger: Ledger): LedgerFinding[] {
  return ledger.findings
    .filter(
      (finding) =>
        finding.severity === "Important" && finding.status === "open",
    )
    .sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        (a.line_start ?? 1) - (b.line_start ?? 1) ||
        a.fingerprint.localeCompare(b.fingerprint),
    );
}

function escalateLedger(ledger: Ledger): Ledger {
  const next = JSON.parse(JSON.stringify(ledger)) as Ledger;
  next.status = "escalated";
  next.reason = "Round cap reached with open Important findings.";
  return next;
}

/**
 * Detect a concurrent review run updating the sticky ledger between prepare
 * and publish. Round, version, last reviewed head and status are the fields a
 * concurrent run (or command) changes.
 */
function ledgersDifferConcurrently(current: Ledger, expected: Ledger): boolean {
  return (
    current.version !== expected.version ||
    current.round !== expected.round ||
    current.last_reviewed_head_sha !== expected.last_reviewed_head_sha ||
    current.status !== expected.status
  );
}

function stickyLedgerVersion(body: string): number | null {
  let version: number | null = null;
  for (const match of body.matchAll(LEDGER_MARKER_RE)) {
    if (match[0]) {
      const versionMatch = /claude-review-ledger:v(\d+):/.exec(match[0]);
      if (versionMatch?.[1]) version = Number(versionMatch[1]);
    }
  }
  return version;
}

function stalePublishResult(
  state: ReviewState,
  message: string,
): PublishResult {
  const ledger = state.ledgerBefore;
  const disposition = computeDisposition({
    mode: state.config.mode,
    round: ledger.round,
    importantCount: countOpenImportant(ledger),
    nitCount: 0,
    suppressedCount: suppressedTotal(ledger),
    status: ledger.status,
    outcome: "skipped",
    stale: true,
  });
  return resultForDisposition(ledger, disposition, message);
}

/**
 * Read-only freshness gate applied before any GitHub write: the PR head must
 * still match the reviewed head, and the sticky ledger must not have been
 * changed by a concurrent run.
 */
async function checkFreshness(
  deps: PublishDeps,
  state: ReviewState,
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
  if (currentHead === null) {
    const disposition = computeDisposition({
      mode: state.config.mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome: "error",
    });
    return {
      ok: false,
      result: resultForDisposition(
        ledger,
        disposition,
        errorSummary(
          "Could not verify the pull request head before publishing.",
        ),
      ),
    };
  }
  if (currentHead !== state.pr.headSha) {
    return {
      ok: false,
      result: stalePublishResult(
        state,
        `## Claude Code Review\n\nReview expired: head moved from ${state.pr.headSha} to ${currentHead}. No comments were posted. 评审已过期。`,
      ),
    };
  }

  let comments: CommentRec[] = [];
  try {
    comments = await deps.github.listIssueComments(state.pr.pullNumber);
  } catch (error) {
    log(`Could not list issue comments: ${describeError(error)}`);
    comments = [];
  }
  const sticky = findStickyComment(comments);
  if (sticky) {
    const stickyLedger = parseLedgerFromComment(sticky.body).ledger;
    const markerVersion = stickyLedgerVersion(sticky.body);
    if (
      (markerVersion !== null && markerVersion !== ledger.version) ||
      ledgersDifferConcurrently(stickyLedger, ledger)
    ) {
      return {
        ok: false,
        result: stalePublishResult(
          state,
          "## Claude Code Review\n\nReview expired: the sticky Review Ledger changed concurrently. No comments were posted. 评审已过期。",
        ),
      };
    }
  }
  return { ok: true, comments };
}

function escalationStickyBody(
  ledger: Ledger,
  headSha: string,
  maxRounds: number,
): string {
  const openImportant = sortOpenImportant(ledger);
  return formatStickyComment({
    ledger,
    round: ledger.round,
    verdict: "escalated",
    shownImportant: openImportant.map((finding) => ({
      file: finding.file,
      lineStart: finding.line_start ?? 1,
      category: finding.category,
      summary: finding.summary ?? "",
      ...(finding.instances !== undefined
        ? { instances: finding.instances }
        : {}),
    })),
    nits: [],
    preExistingCount: 0,
    suppressed: {
      repeats: ledger.totals.suppressed_repeats,
      outOfDelta: ledger.totals.out_of_delta_suppressed,
    },
    escalation: buildEscalationSummary(ledger, maxRounds),
    headSha,
  });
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
    const gate = state.gate;
    const warnings: string[] = [];
    const pullNumber = state.pr.pullNumber;
    const label = state.config.subscriptionLabel;
    const isStop = gate.reason === "command-stop";
    const isEscalationOnly = Boolean(gate.escalationOnly);
    let ledger = state.ledgerBefore;
    let comments: CommentRec[] = [];

    if (isStop || gate.addSubscriptionLabel || isEscalationOnly) {
      const freshness = await checkFreshness(deps, state);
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
        const sticky = findStickyComment(comments);
        if (sticky) {
          await deps.github.updateIssueComment(
            sticky.id,
            replaceLedgerMarker(sticky.body, ledger),
          );
        }
      } catch (error) {
        const message = `Failed to update the Review Ledger after stop: ${describeError(error)}`;
        warnings.push(message);
        log(message);
      }
    } else if (isEscalationOnly) {
      ledger = escalateLedger(ledger);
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
        const body = escalationStickyBody(
          ledger,
          state.pr.headSha,
          state.config.maxRounds,
        );
        const sticky = findStickyComment(comments);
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
    const disposition = computeDisposition({
      mode,
      round: ledger.round,
      importantCount: countOpenImportant(ledger),
      nitCount: 0,
      suppressedCount: suppressedTotal(ledger),
      status: ledger.status,
      outcome,
    });
    const baseSummary = isEscalationOnly
      ? [
          "## Claude Code Review",
          "",
          `**Verdict:** \`escalated\` · **Round:** ${ledger.round}`,
          "",
          formatEscalationSection(
            buildEscalationSummary(ledger, state.config.maxRounds),
          ),
        ].join("\n")
      : isStop
        ? `## Claude Code Review\n\n**Verdict:** \`skipped\`\n\n${formatSkippedSummary("command-stop")}\n\nRound: ${ledger.round} · Open Important: ${countOpenImportant(ledger)}`
        : skipSummary(String(gate.reason), ledger);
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

  // Stale head and concurrent sticky Ledger checks before any GitHub write.
  const freshness = await checkFreshness(deps, state);
  if (!freshness.ok) return freshness.result;
  const comments = freshness.comments;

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
    reviewSummary(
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
