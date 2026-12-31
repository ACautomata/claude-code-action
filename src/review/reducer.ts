import { redactSecrets } from "../github/utils/sanitizer";
import { aggregateSameClassInstancesStage } from "./aggregate";
import {
  evaluateAnchorGate,
  isAnchorInDiff,
  isEnablingDiffLineValid,
} from "./anchor-gate";
import {
  applyClosedSetVerificationsStage,
  applyOscillationDetectionStage,
  closedSetThreadActions,
  syncThreadStateStage,
} from "./closed-set";
import { hunkContainingLine, isLineInHunks } from "./diff";
import { buildEscalationSummary } from "./escalation-format";
import {
  anchorHash as hashAnchor,
  computeFingerprint,
  fileCategoryKey,
  normalizePath,
  normalizeRootCause,
} from "./fingerprint";
import {
  formatInlineComment,
  formatStickyComment,
  STICKY_MARKER,
} from "./formatter";
import {
  compareFindingLocations,
  openImportantCount,
  sortOpenImportantFindings,
  trimLedgerForStorage,
} from "./ledger";
import { recordFirstRoundMetrics } from "./metrics";
import { matchesExcludedGlob } from "./review-md";
import { planRound } from "./skip";
import type { StructuredOutput } from "./schema";
import type { ReviewThreadSnapshot } from "./ports";
import type {
  Category,
  DiffIndex,
  Disposition,
  EffectiveRules,
  EscalationSummary,
  Finding,
  GateDecision,
  InstanceRef,
  Ledger,
  LedgerFinding,
  PlannedAction,
  PrContext,
  Reduction,
  ReviewConfig,
  ReviewOutcome,
  Verification,
} from "./types";
import { computeDispositionForLedger } from "./verdict";

export interface ReduceInput {
  ledger: Ledger;
  pr: PrContext;
  config: ReviewConfig;
  gate: GateDecision;
  outcome: ReviewOutcome | null;
  fullDiff: DiffIndex | null;
  fixDiff: DiffIndex | null;
  existingThreads: ReviewThreadSnapshot[];
  staleHead?: boolean;
  /** Effective rules from prepare (Ticket 6 fills the mechanical filters). */
  rules?: EffectiveRules;
}

export interface ReduceWork {
  input: ReduceInput;
  ledger: Ledger;
  round: number;
  mode: "full" | "incremental";
  findings: Finding[];
  verifications: Verification[];
  newFindings: Finding[];
  shownNits: Finding[];
  preExistingCount: number;
  actions: PlannedAction[];
  disposition?: Disposition;
  warnings: string[];
  stale: boolean;
  noop: boolean;
}

function cloneLedger(ledger: Ledger): Ledger {
  return JSON.parse(JSON.stringify(ledger)) as Ledger;
}

function truncateText(
  value: string | undefined,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  const redacted = redactSecrets(value);
  return redacted.length <= maxLength
    ? redacted
    : `${redacted.slice(0, maxLength)}…`;
}

function anchorLinesForFinding(
  raw: StructuredOutput["findings"][number],
  diff: DiffIndex | null,
): string[] {
  const file = normalizePath(raw.file);
  const lineStart = raw.line_start;
  const lineEnd = Math.max(lineStart, raw.line_end ?? lineStart);
  const entry = diff?.files[file];
  const lines: string[] = [];
  if (entry) {
    for (let line = lineStart; line <= lineEnd; line++) {
      const content = entry.newLines[String(line)];
      if (content !== undefined) lines.push(content);
    }
  }
  if (lines.length > 0) return lines;
  const firstEvidenceLine = (raw.evidence ?? "").split("\n")[0] ?? "";
  return firstEvidenceLine ? [firstEvidenceLine] : [];
}

function isInDiff(
  raw: StructuredOutput["findings"][number],
  file: string,
  lineStart: number,
  lineEnd: number,
  diff: DiffIndex | null,
): boolean {
  if (!diff) return false;
  if (
    isLineInHunks(diff, file, lineStart) ||
    isLineInHunks(diff, file, lineEnd)
  ) {
    return true;
  }
  const enabling = raw.enabling_diff_line;
  if (enabling) {
    return isEnablingDiffLineValid(
      { file: enabling.file, side: enabling.side, line: enabling.line },
      diff,
    );
  }
  return false;
}

export function toReviewOutcome(
  structured: StructuredOutput,
  diff: DiffIndex | null,
): ReviewOutcome {
  const findings: Finding[] = structured.findings.map((raw) => {
    const file = normalizePath(raw.file);
    const lineStart = raw.line_start;
    const lineEnd = Math.max(lineStart, raw.line_end ?? lineStart);
    const anchorLines = anchorLinesForFinding(raw, diff);
    const fingerprint = computeFingerprint({
      file,
      category: raw.category,
      anchorLines,
    });
    const allInstances: InstanceRef[] = (raw.all_instances ?? []).map(
      (instance) => {
        const instanceStart = instance.line_start;
        return {
          file: normalizePath(instance.file),
          lineStart: instanceStart,
          lineEnd: Math.max(instanceStart, instance.line_end ?? instanceStart),
        };
      },
    );
    const finding: Finding = {
      fingerprint,
      file,
      category: raw.category as Category,
      severity: raw.severity,
      confidence: raw.confidence,
      evidence: raw.evidence,
      rootCauseClass: raw.root_cause_class,
      lineStart,
      lineEnd,
      allInstances,
      inDiff: isInDiff(raw, file, lineStart, lineEnd, diff),
      anchorHash: hashAnchor(anchorLines),
    };
    if (raw.suggested_fix !== undefined)
      finding.suggestedFix = raw.suggested_fix;
    if (raw.suggestion_patch !== undefined) {
      finding.suggestionPatch = raw.suggestion_patch;
    }
    if (raw.enabling_diff_line !== undefined) {
      finding.enablingDiffLine = {
        file: normalizePath(raw.enabling_diff_line.file),
        side: raw.enabling_diff_line.side,
        line: raw.enabling_diff_line.line,
      };
    }
    if (raw.oscillation_of !== undefined)
      finding.oscillationOf = raw.oscillation_of;
    return finding;
  });

  const verifications: Verification[] = structured.verifications.map((raw) => {
    const verification: Verification = {
      fingerprint: raw.fingerprint,
      verdict: raw.verdict,
      evidence: raw.evidence,
      remainingInstances: (raw.remaining_instances ?? []).map((instance) => {
        const start = instance.line_start;
        return {
          file: normalizePath(instance.file),
          lineStart: start,
          lineEnd: Math.max(start, instance.line_end ?? start),
        };
      }),
    };
    if (raw.followup_reply !== undefined) {
      verification.followupReply = raw.followup_reply;
    }
    return verification;
  });

  return { findings, verifications };
}

function dispositionsFor(
  work: ReduceWork,
  outcome: "review" | "escalated" | "skipped" | "error" | "config-error",
): Disposition {
  return computeDispositionForLedger(work.ledger, work.input.config.mode, {
    outcome,
    nitCount: work.shownNits.length,
  });
}

function emptyReduction(ledger: Ledger, disposition: Disposition): Reduction {
  return {
    nextLedger: ledger,
    actions: [],
    disposition,
  };
}

export function reduceReview(input: ReduceInput): Reduction {
  const ledgerBefore = cloneLedger(input.ledger);

  if (input.staleHead) {
    return emptyReduction(
      ledgerBefore,
      computeDispositionForLedger(input.ledger, input.config.mode, {
        outcome: "skipped",
        stale: true,
      }),
    );
  }

  if (!input.gate.shouldRun || input.outcome === null) {
    const ledger =
      input.gate.reason === "command-stop"
        ? preprocessLedgerForCommand(ledgerBefore, input.gate)
        : ledgerBefore;
    const outcome =
      input.gate.reason === "config-error"
        ? "config-error"
        : input.gate.reason === "error"
          ? "error"
          : input.gate.escalationOnly || input.gate.reason === "escalated"
            ? "escalated"
            : "skipped";
    return emptyReduction(
      ledger,
      computeDispositionForLedger(ledger, input.config.mode, { outcome }),
    );
  }

  const plan = planRound({
    ledger: input.ledger,
    gate: input.gate,
    eventAction: input.pr.eventAction,
  });
  let work: ReduceWork = {
    input,
    ledger: cloneLedger(input.ledger),
    round: plan.round,
    mode: plan.mode,
    findings: [...(input.outcome?.findings ?? [])],
    verifications: [...(input.outcome?.verifications ?? [])],
    newFindings: [],
    shownNits: [],
    preExistingCount: 0,
    actions: [],
    warnings: [],
    stale: false,
    noop: false,
  };

  work = applyCommandPreprocessing(work);
  work = syncThreadState(work);
  work = applyClosedSetVerifications(work);
  work = filterAndDedupFindings(work);
  work = applyAnchorGate(work);
  work = aggregateSameClassInstances(work);
  work = applyReviewRulesFilters(work);
  work = truncateNitsAndPreExisting(work);
  work = applyOscillationDetection(work);
  work = finalizeRoundAndStatus(work);
  work = planActions(work);
  work = computeDisposition(work);

  return {
    nextLedger: work.ledger,
    actions: work.actions,
    disposition: work.disposition!,
  };
}

/**
 * Apply command side effects to a cloned Ledger. Shared by reducer stage 1
 * and the publish skip path for commands that never run a review.
 */
export function preprocessLedgerForCommand(
  ledger: Ledger,
  gate: GateDecision,
): Ledger {
  const next = cloneLedger(ledger);
  const kind = gate.command?.kind;
  if (kind === "stop") {
    next.status = "unsubscribed";
    return next;
  }
  const reset =
    gate.resetBudget || (kind === "review" && next.status === "escalated");
  if (reset) {
    next.status = "active";
    next.round = 0;
    delete next.reason;
  }
  return next;
}

/** Stage 1 (Ticket 4): command preprocessing such as stop/reset. */
export function applyCommandPreprocessing(work: ReduceWork): ReduceWork {
  const previousRound = work.ledger.round;
  work.ledger = preprocessLedgerForCommand(work.ledger, work.input.gate);
  if (work.ledger.round !== previousRound) {
    work.round = work.ledger.round + 1;
  }
  return work;
}

/** Stage 2 (Ticket 2): synchronize ledger state with native review threads. */
export function syncThreadState(work: ReduceWork): ReduceWork {
  return syncThreadStateStage(work);
}

/** Stage 3 (Ticket 2): closed-set verification results. */
export function applyClosedSetVerifications(work: ReduceWork): ReduceWork {
  return applyClosedSetVerificationsStage(work);
}

function findExistingForFileCategory(
  ledger: Ledger,
  finding: Finding,
): LedgerFinding | undefined {
  const key = fileCategoryKey(finding.file, finding.category);
  const candidates = ledger.findings.filter(
    (entry) => fileCategoryKey(entry.file, entry.category) === key,
  );
  if (candidates.length === 0) return undefined;
  const rootCause = normalizeRootCause(finding.rootCauseClass);
  const byRootCause = candidates.find(
    (entry) => normalizeRootCause(entry.root_cause_class ?? "") === rootCause,
  );
  if (byRootCause) return byRootCause;
  return (
    candidates.find((entry) => entry.status === "open") ??
    candidates.find((entry) => entry.status !== "deferred") ??
    candidates[0]
  );
}

/** Stage 4 (Ticket 1/Ticket 2): confidence filter, fingerprint dedup, new findings. */
export function filterAndDedupFindings(work: ReduceWork): ReduceWork {
  const threshold = work.input.config.confidenceThreshold;
  const seenThisRound = new Set<string>();
  let suppressed = 0;
  let preExistingCount = 0;
  const newFindings: Finding[] = [];

  for (const finding of work.findings) {
    if (finding.confidence < threshold) continue;
    if (seenThisRound.has(finding.fingerprint)) {
      suppressed++;
      continue;
    }
    seenThisRound.add(finding.fingerprint);

    if (finding.severity === "Pre-existing") preExistingCount++;

    const exact = work.ledger.findings.find(
      (entry) => entry.fingerprint === finding.fingerprint,
    );
    const oscillationTarget =
      finding.oscillationOf !== undefined
        ? work.ledger.findings.find(
            (entry) =>
              entry.fingerprint === finding.oscillationOf &&
              entry.status === "fixed",
          )
        : undefined;
    if (exact) {
      if (oscillationTarget) {
        // An exact-fingerprint A→B→A revert must reach stage 9 instead of
        // being suppressed as a repeat or reopened as an ordinary finding.
        if (finding.severity !== "Pre-existing") {
          newFindings.push(finding);
        }
        continue;
      }
      if (exact.status === "open") {
        exact.last_seen_round = Math.max(exact.last_seen_round, work.round);
      }
      suppressed++;
      continue;
    }

    const existing = findExistingForFileCategory(work.ledger, finding);
    if (existing) {
      const anchorChanged = (existing.anchor_hash ?? "") !== finding.anchorHash;
      const inDelta =
        work.round > 1 && isAnchorInDiff(finding, work.input.fixDiff);
      if (existing.status === "open") {
        if (anchorChanged && inDelta) {
          existing.anchor_hash = finding.anchorHash;
          existing.line_start = finding.lineStart;
          existing.line_end = finding.lineEnd;
          existing.root_cause_class = truncateText(finding.rootCauseClass, 120);
          existing.summary = truncateText(finding.evidence, 500);
          if (existing.last_seen_round < work.round) {
            existing.fix_attempts += 1;
          }
          existing.last_seen_round = work.round;
        } else {
          suppressed++;
        }
        continue;
      }
      if (existing.status === "fixed" || existing.status === "dismissed") {
        const reversesThisFix =
          finding.oscillationOf !== undefined &&
          finding.oscillationOf === existing.fingerprint &&
          existing.status === "fixed";
        if (anchorChanged && inDelta && !reversesThisFix) {
          // A changed anchor inside the delta reopens a closed finding as a
          // regression; untouched closed findings stay closed.
          existing.status = "open";
          existing.fingerprint = finding.fingerprint;
          existing.anchor_hash = finding.anchorHash;
          existing.line_start = finding.lineStart;
          existing.line_end = finding.lineEnd;
          existing.root_cause_class = truncateText(finding.rootCauseClass, 120);
          existing.summary = truncateText(finding.evidence, 500);
          existing.last_seen_round = work.round;
          delete existing.deferred_reason;
          // A reopened regression gets a fresh thread/comment lifecycle.
          delete existing.thread_id;
          delete existing.thread_comment_id;
          delete existing.last_seen_thread_comment_count;
          existing.followup_replies = 0;
          if (finding.severity !== "Pre-existing") {
            newFindings.push(finding);
          }
          continue;
        }
        if (!reversesThisFix) {
          suppressed++;
          continue;
        }
        // An oscillation (A→B→A) creates a new record that stage 9 defers.
      }
      // Deferred records only yield to a changed anchor inside the fix delta.
      if (!(anchorChanged && inDelta)) {
        suppressed++;
        continue;
      }
    }

    const ledgerFinding: LedgerFinding = {
      fingerprint: finding.fingerprint,
      file: finding.file,
      category: finding.category,
      severity: finding.severity,
      status: finding.severity === "Pre-existing" ? "deferred" : "open",
      first_seen_round: work.round,
      last_seen_round: work.round,
      fix_attempts: 0,
      followup_replies: 0,
      line_start: finding.lineStart,
      line_end: finding.lineEnd,
      root_cause_class: truncateText(finding.rootCauseClass, 120),
      anchor_hash: finding.anchorHash,
      summary: truncateText(finding.evidence, 500),
    };
    if (finding.suggestedFix !== undefined) {
      ledgerFinding.suggestion_summary = truncateText(
        finding.suggestedFix,
        500,
      );
    }
    if (finding.allInstances.length > 0) {
      ledgerFinding.instances = finding.allInstances.slice(0, 20);
    }
    if (finding.severity === "Pre-existing") {
      ledgerFinding.deferred_reason = "pre_existing";
    }
    work.ledger.findings.push(ledgerFinding);
    if (finding.severity !== "Pre-existing") {
      newFindings.push(finding);
    }
  }

  work.ledger.totals.suppressed_repeats += suppressed;
  work.newFindings = newFindings;
  work.preExistingCount = preExistingCount;
  return work;
}

/** Stage 5 (Ticket 3): defer findings outside the delta. */
export function applyAnchorGate(work: ReduceWork): ReduceWork {
  const existingFingerprints = new Set(
    work.ledger.findings
      .filter((entry) => entry.first_seen_round < work.round)
      .map((entry) => entry.fingerprint),
  );
  const kept: Finding[] = [];
  for (const finding of work.newFindings) {
    const ledgerFinding = work.ledger.findings.find(
      (entry) => entry.fingerprint === finding.fingerprint,
    );
    const oscillationCandidate =
      finding.oscillationOf !== undefined &&
      work.ledger.findings.some(
        (entry) =>
          entry.fingerprint === finding.oscillationOf &&
          entry.status === "fixed",
      );
    if (ledgerFinding && ledgerFinding.status !== "open") {
      if (oscillationCandidate) {
        kept.push(finding);
      }
      continue;
    }
    if (!ledgerFinding) {
      if (oscillationCandidate) kept.push(finding);
      continue;
    }
    const result = evaluateAnchorGate(finding, work.input.fixDiff, work.round, {
      existingFingerprints,
      fullReview: work.mode === "full",
    });
    if (result.allowed) {
      kept.push(finding);
    } else {
      ledgerFinding.status = "deferred";
      ledgerFinding.deferred_reason =
        result.reason === "out_of_delta" ? "out_of_delta" : "excluded";
      work.ledger.totals.out_of_delta_suppressed += 1;
    }
  }
  work.newFindings = kept;
  return work;
}

/** Stage 6 (Ticket 3): aggregate same root-cause class findings. */
export function aggregateSameClassInstances(work: ReduceWork): ReduceWork {
  return aggregateSameClassInstancesStage(work);
}

/**
 * Stage 7 (Ticket 6): deterministic REVIEW.md filters. Excluded path globs drop
 * findings introduced this round, and the effective Nit cap bounds how many
 * Nits are shown. Severity relaxations are already encoded in the effective
 * rules (and are prompt-only when they cannot be applied mechanically).
 */
export function applyReviewRulesFilters(work: ReduceWork): ReduceWork {
  const rules = work.input.rules;
  if (!rules) return work;

  if (rules.excludedGlobs.length > 0) {
    const removedFingerprints = new Set<string>();
    let removedPreExisting = 0;
    work.ledger.findings = work.ledger.findings.filter((entry) => {
      if (
        entry.first_seen_round === work.round &&
        matchesExcludedGlob(entry.file, rules.excludedGlobs)
      ) {
        removedFingerprints.add(entry.fingerprint);
        if (entry.severity === "Pre-existing") removedPreExisting++;
        return false;
      }
      return true;
    });
    if (removedFingerprints.size > 0) {
      work.newFindings = work.newFindings.filter(
        (finding) => !removedFingerprints.has(finding.fingerprint),
      );
      work.preExistingCount = Math.max(
        0,
        work.preExistingCount - removedPreExisting,
      );
    }
  }

  const nitCap = Math.max(0, rules.nitCap);
  const nits = work.newFindings
    .filter((finding) => finding.severity === "Nit")
    .sort((a, b) =>
      compareFindingLocations(
        { file: a.file, line: a.lineStart, fingerprint: a.fingerprint },
        { file: b.file, line: b.lineStart, fingerprint: b.fingerprint },
      ),
    );
  if (nits.length > nitCap) {
    const kept = new Set(
      nits.slice(0, nitCap).map((finding) => finding.fingerprint),
    );
    work.newFindings = work.newFindings.filter(
      (finding) => finding.severity !== "Nit" || kept.has(finding.fingerprint),
    );
  }
  return work;
}

/** Stage 8 (Ticket 1): cap displayed nits and count Pre-existing only. */
export function truncateNitsAndPreExisting(work: ReduceWork): ReduceWork {
  const nitCap = work.input.rules?.nitCap ?? work.input.config.maxNits;
  const nits = work.newFindings
    .filter((finding) => finding.severity === "Nit")
    .sort((a, b) =>
      compareFindingLocations(
        { file: a.file, line: a.lineStart, fingerprint: a.fingerprint },
        { file: b.file, line: b.lineStart, fingerprint: b.fingerprint },
      ),
    );
  work.shownNits = nitCap > 0 ? nits.slice(0, nitCap) : [];
  return work;
}

/** Stage 9 (Ticket 2/3): oscillation detection. */
export function applyOscillationDetection(work: ReduceWork): ReduceWork {
  return applyOscillationDetectionStage(work);
}

/** Stage 10 (Ticket 1): advance the round, hashes and status. */
export function finalizeRoundAndStatus(work: ReduceWork): ReduceWork {
  const { pr, gate, config, rules } = work.input;
  work.ledger.round = work.round;
  work.ledger.last_reviewed_head_sha = pr.headSha;
  work.ledger.last_reviewed_change_hash =
    gate.changeHash || work.input.fullDiff?.changeHash || null;
  work.ledger.review_rules_sha =
    rules?.rulesSha ?? work.ledger.review_rules_sha;
  work.ledger.updated_at = new Date().toISOString();

  const openImportant = openImportantCount(work.ledger);
  const oscillationDetected = work.ledger.findings.some(
    (finding) =>
      finding.deferred_reason === "oscillation" &&
      finding.last_seen_round === work.round,
  );
  if (openImportant > 0 && work.round >= config.maxRounds) {
    work.ledger.status = "escalated";
    work.ledger.reason = "Round cap reached with open Important findings.";
  } else if (oscillationDetected) {
    work.ledger.status = "escalated";
    work.ledger.reason =
      "Oscillation detected (A->B->A); escalated for human review.";
  } else if (openImportant > 0) {
    work.ledger.status = "active";
  } else {
    work.ledger.status = "converged";
  }

  recordFirstRoundMetrics(work.ledger);

  const trimmed = trimLedgerForStorage(work.ledger);
  work.ledger = trimmed.ledger;
  if (trimmed.warning) work.warnings.push(trimmed.warning);
  return work;
}

function inlineAnchorFor(
  finding: Finding,
  diff: DiffIndex | null,
): {
  path: string;
  line: number;
  startLine?: number;
  side: "RIGHT" | "LEFT";
} | null {
  if (!diff) return null;
  if (isLineInHunks(diff, finding.file, finding.lineStart)) {
    if (
      finding.lineEnd > finding.lineStart &&
      isLineInHunks(diff, finding.file, finding.lineEnd)
    ) {
      const startHunk = hunkContainingLine(
        diff,
        finding.file,
        finding.lineStart,
      );
      const endHunk = hunkContainingLine(diff, finding.file, finding.lineEnd);
      if (startHunk && startHunk === endHunk) {
        return {
          path: finding.file,
          line: finding.lineEnd,
          startLine: finding.lineStart,
          side: "RIGHT",
        };
      }
    }
    return { path: finding.file, line: finding.lineStart, side: "RIGHT" };
  }
  const enabling = finding.enablingDiffLine;
  if (enabling && isEnablingDiffLineValid(enabling, diff)) {
    return {
      path: normalizePath(enabling.file),
      line: enabling.line,
      side: enabling.side,
    };
  }
  return null;
}

/** Stage 11 (Ticket 1): build deterministic GitHub actions and the sticky body. */
export function planActions(work: ReduceWork): ReduceWork {
  const { pr, config } = work.input;
  const { ledger } = work;
  const diff = work.input.fullDiff ?? work.input.fixDiff;
  const openImportant = sortOpenImportantFindings(ledger);

  const actions: PlannedAction[] = [];
  actions.push(...closedSetThreadActions(work));

  if (config.postInline) {
    const comments: Array<{
      path: string;
      line: number;
      startLine?: number;
      side: "RIGHT" | "LEFT";
      body: string;
      fingerprint: string;
    }> = [];
    const newImportant = work.newFindings
      .filter((finding) => finding.severity === "Important")
      .sort((a, b) =>
        compareFindingLocations(
          { file: a.file, line: a.lineStart, fingerprint: a.fingerprint },
          { file: b.file, line: b.lineStart, fingerprint: b.fingerprint },
        ),
      );
    for (const finding of newImportant) {
      const ledgerFinding = ledger.findings.find(
        (entry) => entry.fingerprint === finding.fingerprint,
      );
      if (!ledgerFinding || ledgerFinding.status !== "open") continue;
      const anchor = inlineAnchorFor(finding, diff);
      if (!anchor) continue;
      const existingLocations: InstanceRef[] = ledger.findings
        .filter(
          (entry) =>
            entry.fingerprint !== finding.fingerprint &&
            (entry.first_seen_round < work.round ||
              entry.thread_id !== undefined) &&
            entry.line_start !== undefined,
        )
        .map((entry) => ({
          file: entry.file,
          lineStart: entry.line_start!,
          lineEnd: entry.line_end ?? entry.line_start!,
        }));
      const body = formatInlineComment(finding, {
        headSha: pr.headSha,
        owner: pr.owner,
        repo: pr.repo,
        instances: finding.allInstances,
        existingFingerprints: new Set(
          ledger.findings.map((entry) => entry.fingerprint),
        ),
        existingLocations,
      });
      const comment: {
        path: string;
        line: number;
        startLine?: number;
        side: "RIGHT" | "LEFT";
        body: string;
        fingerprint: string;
      } = {
        path: anchor.path,
        line: anchor.line,
        side: anchor.side,
        body,
        fingerprint: finding.fingerprint,
      };
      if (anchor.startLine !== undefined) comment.startLine = anchor.startLine;
      comments.push(comment);
    }
    if (comments.length > 0) {
      actions.push({
        type: "create-review",
        commitId: pr.headSha,
        comments,
      });
    }
  }

  const provisionalDisposition = dispositionsFor(work, "review");
  let escalation: EscalationSummary | undefined;
  if (ledger.status === "escalated") {
    escalation = buildEscalationSummary(ledger, config.maxRounds);
  }

  if (work.input.gate.addSubscriptionLabel) {
    actions.push({
      type: "add-label",
      label: config.subscriptionLabel,
    });
  }
  if (
    work.input.gate.removeSubscriptionLabel ||
    ledger.status === "escalated"
  ) {
    actions.push({
      type: "remove-label",
      label: config.subscriptionLabel,
    });
  }

  const stickyBody = formatStickyComment({
    ledger,
    round: ledger.round,
    verdict: provisionalDisposition.verdict,
    shownImportant: openImportant.map((finding) => ({
      file: finding.file,
      lineStart: finding.line_start ?? 1,
      category: finding.category,
      summary: finding.summary ?? "",
      ...(finding.instances !== undefined
        ? { instances: finding.instances }
        : {}),
    })),
    nits: work.shownNits.map((finding) => ({
      file: finding.file,
      lineStart: finding.lineStart,
      summary: `${finding.evidence.split("\n")[0] ?? ""}`,
    })),
    preExistingCount: work.preExistingCount,
    suppressed: {
      repeats: ledger.totals.suppressed_repeats,
      outOfDelta: ledger.totals.out_of_delta_suppressed,
    },
    escalation,
    ruleNotes: work.input.rules?.rejectedRelaxations.length
      ? work.input.rules.rejectedRelaxations
      : undefined,
    headSha: pr.headSha,
  });

  actions.push({
    type: "upsert-sticky",
    marker: STICKY_MARKER,
    body: stickyBody,
    ledger,
  });

  work.actions = actions;
  return work;
}

/** Stage 12: single verdict/exit implementation. */
export function computeDisposition(work: ReduceWork): ReduceWork {
  work.disposition = dispositionsFor(
    work,
    work.ledger.status === "escalated" ? "escalated" : "review",
  );
  return work;
}
