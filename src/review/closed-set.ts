import { mergeInstanceLists } from "./diff";
import { normalizePath } from "./fingerprint";
import { bodyHasFindingMarker } from "./formatter";
import type { ReviewThreadSnapshot } from "./ports";
import type { ReduceWork } from "./reducer";
import type {
  LedgerFinding,
  PlannedAction,
  PrContext,
  Verification,
} from "./types";

function threadHasMarker(
  thread: ReviewThreadSnapshot,
  fingerprint: string,
): boolean {
  return thread.comments.some((comment) =>
    bodyHasFindingMarker(comment.body, fingerprint),
  );
}

export function findThreadForFinding(
  finding: LedgerFinding,
  threads: ReviewThreadSnapshot[],
): ReviewThreadSnapshot | undefined {
  if (finding.thread_id) {
    const byId = threads.find((thread) => thread.id === finding.thread_id);
    if (byId) return byId;
  }
  const target = normalizePath(finding.file);
  const byMarker = threads.find(
    (thread) =>
      normalizePath(thread.path) === target &&
      threadHasMarker(thread, finding.fingerprint),
  );
  if (byMarker) return byMarker;
  return threads.find((thread) => threadHasMarker(thread, finding.fingerprint));
}

export function threadHasAuthorReply(
  thread: ReviewThreadSnapshot,
  pr: PrContext,
): boolean {
  if (!pr.authorLogin) return false;
  return thread.comments.some(
    (comment) =>
      !comment.isOurMarker &&
      comment.authorType !== "Bot" &&
      comment.authorLogin === pr.authorLogin,
  );
}

function threadRootCommentId(
  thread: ReviewThreadSnapshot,
  finding: LedgerFinding,
): number | undefined {
  if (finding.thread_comment_id !== undefined) {
    return finding.thread_comment_id;
  }
  const ourComment = thread.comments.find((comment) => comment.isOurMarker);
  return ourComment?.databaseId ?? thread.comments[0]?.databaseId;
}

/** Stage 2: synchronize ledger thread metadata with native review threads. */
export function syncThreadStateStage(work: ReduceWork): ReduceWork {
  const threads = work.input.existingThreads;
  if (!threads || threads.length === 0) return work;
  for (const finding of work.ledger.findings) {
    if (finding.severity !== "Important" || finding.status !== "open") continue;
    const thread = findThreadForFinding(finding, threads);
    if (!thread) continue;
    finding.last_seen_thread_comment_count = thread.comments.length;
    if (thread.startedByUs) {
      finding.thread_id = thread.id;
      if (finding.thread_comment_id === undefined) {
        const commentId = threadRootCommentId(thread, finding);
        if (commentId !== undefined) finding.thread_comment_id = commentId;
      }
    }
  }
  return work;
}

function verificationsByFingerprint(
  verifications: Verification[],
): Map<string, Verification> {
  const map = new Map<string, Verification>();
  for (const verification of verifications) {
    if (!map.has(verification.fingerprint)) {
      map.set(verification.fingerprint, verification);
    }
  }
  return map;
}

/** Stage 3: apply closed-set verification results to open Important findings. */
export function applyClosedSetVerificationsStage(work: ReduceWork): ReduceWork {
  if (work.mode !== "incremental") return work;
  const openImportant = work.ledger.findings.filter(
    (finding) => finding.severity === "Important" && finding.status === "open",
  );
  const openFingerprints = new Set(
    openImportant.map((finding) => finding.fingerprint),
  );
  const byFingerprint = verificationsByFingerprint(work.verifications);

  for (const verification of work.verifications) {
    if (!openFingerprints.has(verification.fingerprint)) {
      work.warnings.push(
        `Ignoring verification for a finding that is not open Important: ${verification.fingerprint}.`,
      );
    }
  }

  for (const finding of openImportant) {
    const verification = byFingerprint.get(finding.fingerprint);
    if (!verification) {
      // Conservative: a missing verification never silently closes a finding.
      finding.fix_attempts += 1;
      finding.last_seen_round = work.round;
      work.warnings.push(
        `Missing verification for open Important finding ${finding.fingerprint}; treating it as NOT_FIXED.`,
      );
      continue;
    }
    finding.last_seen_round = work.round;
    switch (verification.verdict) {
      case "FIXED":
        finding.status = "fixed";
        break;
      case "DISMISSED_BY_REPLY":
        finding.status = "dismissed";
        break;
      case "NOT_FIXED":
      default:
        finding.fix_attempts += 1;
        if (verification.remainingInstances.length > 0) {
          finding.instances = mergeInstanceLists(
            finding.instances,
            verification.remainingInstances,
          ).slice(0, 20);
        }
        break;
    }
  }
  return work;
}

/**
 * Build deterministic thread actions for closed-set decisions:
 * reply at most once, and resolve only threads this Action created.
 */
export function closedSetThreadActions(work: ReduceWork): PlannedAction[] {
  const actions: PlannedAction[] = [];
  if (work.mode !== "incremental") return actions;
  const threads = work.input.existingThreads ?? [];
  const byFingerprint = verificationsByFingerprint(work.verifications);
  const candidates = work.ledger.findings
    .filter(
      (finding) =>
        finding.severity === "Important" &&
        finding.last_seen_round === work.round,
    )
    .sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        (a.line_start ?? 1) - (b.line_start ?? 1) ||
        a.fingerprint.localeCompare(b.fingerprint),
    );

  for (const finding of candidates) {
    const verification = byFingerprint.get(finding.fingerprint);
    if (!verification) continue;
    const thread = findThreadForFinding(finding, threads);
    const ownThread = thread && thread.startedByUs ? thread : undefined;

    const followup = verification.followupReply?.trim();
    if (
      followup &&
      finding.followup_replies < 1 &&
      ownThread &&
      threadHasAuthorReply(ownThread, work.input.pr)
    ) {
      const commentId = threadRootCommentId(ownThread, finding);
      if (commentId !== undefined) {
        finding.thread_comment_id = commentId;
        actions.push({
          type: "reply-to-thread",
          threadCommentId: commentId,
          threadId: ownThread.id,
          body: followup,
          fingerprint: finding.fingerprint,
        });
        finding.followup_replies += 1;
      }
    }

    const shouldResolve =
      finding.status === "fixed" || finding.status === "dismissed";
    if (!shouldResolve) continue;
    if (!thread) continue;
    if (!thread.startedByUs) {
      work.warnings.push(
        `Skipping resolve for ${finding.fingerprint}: thread ${thread.id} was not created by this action.`,
      );
      continue;
    }
    if (thread.isResolved) continue;
    actions.push({
      type: "resolve-thread",
      threadId: thread.id,
      fingerprint: finding.fingerprint,
    });
  }
  return actions;
}

/** Stage 9: defer new findings that would oscillate back over a prior fix. */
export function applyOscillationDetectionStage(work: ReduceWork): ReduceWork {
  if (work.newFindings.length === 0) return work;
  const kept: typeof work.newFindings = [];
  for (const finding of work.newFindings) {
    if (!finding.oscillationOf) {
      kept.push(finding);
      continue;
    }
    const previous = work.ledger.findings.find(
      (entry) =>
        entry.fingerprint === finding.oscillationOf && entry.status === "fixed",
    );
    if (!previous) {
      kept.push(finding);
      continue;
    }
    const ledgerFinding = work.ledger.findings.find(
      (entry) => entry.fingerprint === finding.fingerprint,
    );
    if (ledgerFinding) {
      ledgerFinding.status = "deferred";
      ledgerFinding.deferred_reason = "oscillation";
    }
    work.warnings.push(
      `Finding ${finding.fingerprint} reverses a previous fix (${finding.oscillationOf}); marking it as oscillation.`,
    );
  }
  work.newFindings = kept;
  return work;
}
