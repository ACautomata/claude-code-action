import { redactSecrets } from "../github/utils/sanitizer";
import {
  buildEscalationSummary,
  formatEscalationSection,
} from "./escalation-format";
import { normalizePath } from "./fingerprint";
import { isOwnAuthor } from "./identity";
import {
  encodeLedgerMarker,
  MAX_LEDGER_MARKER_CHARS,
  openImportantCount,
  sortByLedgerLocation,
  sortOpenImportantFindings,
  trimLedgerForStorage,
} from "./ledger";
import { formatMetricsLine } from "./metrics";
import type { ProviderRateLimit } from "./rate-limit";
import type {
  Category,
  Disposition,
  EscalationSummary,
  Finding,
  InstanceRef,
  Ledger,
  LedgerFinding,
  SkipReason,
  Verdict,
} from "./types";

export { formatEscalationSection } from "./escalation-format";

export const STICKY_MARKER = "<!-- claude-review-summary:v1 -->";

/**
 * A sticky summary must start with our marker and be authored by the action's
 * own identity. When the authenticated viewer login is known, only that login
 * matches; otherwise the historical bot heuristic applies.
 */
export function isStickyComment(
  comment: {
    body: string;
    authorLogin: string;
    authorType?: string;
  },
  viewerLogin?: string | null,
  botName?: string | null,
): boolean {
  return (
    comment.body.startsWith(STICKY_MARKER) &&
    isOwnAuthor(comment, viewerLogin, botName)
  );
}

export function findStickyComment<
  T extends { body: string; authorLogin: string; authorType?: string },
>(
  comments: T[],
  viewerLogin?: string | null,
  botName?: string | null,
): T | undefined {
  return comments.find((comment) =>
    isStickyComment(comment, viewerLogin, botName),
  );
}

export function findingMarker(fingerprint: string): string {
  return `<!-- claude-review-finding:v1:${fingerprint} -->`;
}

const FINDING_MARKER_RE = /<!--\s*claude-review-finding:v1:([^\s>]+)\s*-->/g;

/** Fingerprints embedded by finding markers in a comment body. */
export function findingFingerprintsIn(body: string): string[] {
  if (!body) return [];
  const fingerprints: string[] = [];
  for (const match of body.matchAll(FINDING_MARKER_RE)) {
    if (match[1]) fingerprints.push(match[1]);
  }
  return fingerprints;
}

export function bodyHasFindingMarker(
  body: string,
  fingerprint: string,
): boolean {
  return findingFingerprintsIn(body).includes(fingerprint);
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function sanitizeContent(text: string, maxLength = 4000): string {
  // Redact before stripping control characters (so ANSI boundaries still
  // match) and before truncating (so a mid-token slice cannot leak a fragment).
  const cleaned = redactSecrets(text).replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    "",
  );
  const truncated =
    cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}…` : cleaned;
  return escapeHtml(truncated);
}

function truncateLine(text: string, maxLength: number): string {
  const redacted = redactSecrets(text);
  const firstLine = redacted.split("\n")[0] ?? "";
  return firstLine.length > maxLength
    ? `${firstLine.slice(0, maxLength)}…`
    : firstLine;
}

export function isCompleteSuggestion(patch: string): boolean {
  const trimmed = patch.trim();
  if (!trimmed) return false;
  if (trimmed.includes("...")) return false;
  if (/\bTODO\b/i.test(trimmed)) return false;
  if (trimmed.includes("```")) return false;
  return true;
}

function blobLink(
  serverUrl: string,
  owner: string,
  repo: string,
  headSha: string,
  file: string,
  line: number,
): string {
  const encodedPath = file
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${serverUrl}/${owner}/${repo}/blob/${headSha}/${encodedPath}#L${line}`;
}

export const MAX_INLINE_INSTANCES = 20;

/**
 * Normalize, deduplicate and cap the instances listed under an inline comment.
 * The primary anchor and locations already tracked as separate ledger findings
 * are omitted so the same problem is not presented twice.
 */
export function instancesForInlineComment(
  primary: { file: string; lineStart: number; lineEnd?: number },
  instances: InstanceRef[],
  existingLocations: InstanceRef[] = [],
): InstanceRef[] {
  const primaryFile = normalizePath(primary.file);
  const existingKeys = new Set(
    existingLocations.map(
      (location) => `${normalizePath(location.file)}\0${location.lineStart}`,
    ),
  );
  const seen = new Set<string>();
  const result: InstanceRef[] = [];
  for (const raw of instances) {
    const file = normalizePath(raw.file);
    const lineStart = raw.lineStart;
    const lineEnd = Math.max(lineStart, raw.lineEnd ?? lineStart);
    if (file === primaryFile && lineStart === primary.lineStart) {
      continue;
    }
    const key = `${file}\0${lineStart}`;
    if (seen.has(key)) continue;
    if (existingKeys.has(`${file}\0${lineStart}`)) continue;
    seen.add(key);
    result.push({ file, lineStart, lineEnd });
    if (result.length >= MAX_INLINE_INSTANCES) break;
  }
  return result;
}

export interface InstanceLinkOptions {
  headSha: string;
  owner: string;
  repo: string;
  serverUrl?: string;
  existingLocations?: InstanceRef[];
}

export function formatInstanceLinks(
  primary: { file: string; lineStart: number; lineEnd?: number },
  instances: InstanceRef[],
  opts: InstanceLinkOptions,
): string[] {
  const serverUrl = opts.serverUrl ?? "https://github.com";
  return instancesForInlineComment(
    primary,
    instances,
    opts.existingLocations,
  ).map(
    (instance) =>
      `- [${instance.file}:${instance.lineStart}](${blobLink(serverUrl, opts.owner, opts.repo, opts.headSha, instance.file, instance.lineStart)})`,
  );
}

export interface FormatInlineCommentOptions {
  headSha: string;
  owner: string;
  repo: string;
  instances: InstanceRef[];
  existingFingerprints: Set<string>;
  existingLocations?: InstanceRef[];
  serverUrl?: string;
}

export function formatInlineComment(
  finding: Finding,
  opts: FormatInlineCommentOptions,
): string {
  const serverUrl = opts.serverUrl ?? "https://github.com";
  const lines: string[] = [findingMarker(finding.fingerprint)];
  lines.push(
    `**${finding.severity}** · \`${finding.category}\` · confidence ${finding.confidence.toFixed(2)}`,
  );
  lines.push("");
  lines.push(
    `[${finding.file}:${finding.lineStart}](${blobLink(serverUrl, opts.owner, opts.repo, opts.headSha, finding.file, finding.lineStart)})`,
  );
  lines.push("");
  lines.push(sanitizeContent(finding.evidence));
  if (finding.suggestedFix) {
    lines.push("");
    lines.push(`**Suggested fix:** ${sanitizeContent(finding.suggestedFix)}`);
  }
  if (
    finding.suggestionPatch &&
    isCompleteSuggestion(finding.suggestionPatch)
  ) {
    lines.push("");
    lines.push("```suggestion");
    lines.push(finding.suggestionPatch);
    lines.push("```");
  }
  const instanceLinks = formatInstanceLinks(finding, opts.instances, {
    headSha: opts.headSha,
    owner: opts.owner,
    repo: opts.repo,
    serverUrl,
    existingLocations: opts.existingLocations,
  });
  if (instanceLinks.length > 0) {
    lines.push("");
    lines.push("**Also found at:**");
    lines.push(...instanceLinks);
  }
  return lines.join("\n");
}

export interface StickyImportantEntry {
  file: string;
  lineStart: number;
  category: Category;
  summary: string;
  instances?: InstanceRef[];
}

export interface StickyNitEntry {
  file: string;
  lineStart: number;
  summary: string;
}

export interface FormatStickyCommentInput {
  ledger: Ledger;
  round: number;
  verdict: Verdict;
  shownImportant: StickyImportantEntry[];
  nits: StickyNitEntry[];
  preExistingCount: number;
  suppressed: { repeats: number; outOfDelta: number };
  skippedReason?: SkipReason;
  escalation?: EscalationSummary;
  ruleNotes?: string[];
  headSha: string;
}

export function formatSkippedSummary(reason: SkipReason | string): string {
  switch (reason) {
    case "draft":
      return "Skipped: the pull request is a draft.";
    case "unsubscribed":
      return "Skipped: the pull request is not subscribed to automatic review.";
    case "converged":
      return "Skipped: the review has already converged.";
    case "escalated":
      return "Skipped: review already reached the round cap and escalated.";
    case "same-head":
      return "Skipped: this head commit was already reviewed.";
    case "no-change":
      return "Skipped: the pull request diff has not changed since the last review.";
    case "not-command":
      return "Skipped: the comment is not a review command.";
    case "not-pr":
      return "Skipped: the comment is not on a pull request.";
    case "permission-denied":
      return "Skipped: the command actor does not have permission.";
    case "bot-actor":
      return "Skipped: bot actors are not allowed to trigger review.";
    case "fork-refused":
      return "Skipped: pull requests from forks are not allowed.";
    case "unsupported-event":
      return "Skipped: this event is not supported for automated review.";
    case "command-stop":
      return "Skipped: automatic review was stopped for this pull request.";
    case "config-error":
      return "Review configuration is invalid.";
    case "error":
      return "Skipped: review preparation failed.";
    default:
      return `Skipped: ${reason}`;
  }
}

export function formatStickyComment(input: FormatStickyCommentInput): string {
  const lines: string[] = [STICKY_MARKER];
  lines.push("## Claude Code Review");
  lines.push("");
  lines.push(`**Verdict:** \`${input.verdict}\` · **Round:** ${input.round}`);
  lines.push(`**Head:** \`${input.headSha}\``);
  lines.push("");

  if (input.skippedReason) {
    lines.push(
      `**Status:** ${sanitizeContent(formatSkippedSummary(input.skippedReason))}`,
    );
    lines.push("");
  }

  lines.push("| Metric | Count |");
  lines.push("| --- | --- |");
  lines.push(`| Open Important | ${input.shownImportant.length} |`);
  lines.push(`| Nits shown | ${input.nits.length} |`);
  lines.push(`| Pre-existing | ${input.preExistingCount} |`);
  lines.push(
    `| Suppressed | ${input.suppressed.repeats + input.suppressed.outOfDelta} (repeats ${input.suppressed.repeats}, out-of-delta ${input.suppressed.outOfDelta}) |`,
  );
  lines.push("");
  lines.push(formatMetricsLine(input.ledger));
  lines.push("");

  if (input.shownImportant.length > 0) {
    lines.push("### Important findings");
    for (const finding of input.shownImportant.slice(0, 50)) {
      lines.push(
        `- \`${escapeHtml(finding.file)}:${finding.lineStart}\` (${finding.category}) — ${sanitizeContent(truncateLine(finding.summary, 200))}`,
      );
      for (const instance of (finding.instances ?? []).slice(0, 20)) {
        if (
          instance.file === finding.file &&
          instance.lineStart === finding.lineStart
        ) {
          continue;
        }
        lines.push(
          `  - still present at \`${escapeHtml(instance.file)}:${instance.lineStart}\``,
        );
      }
    }
    lines.push("");
  }

  if (input.nits.length > 0) {
    lines.push("### Nits");
    for (const nit of input.nits.slice(0, 50)) {
      lines.push(
        `- \`${escapeHtml(nit.file)}:${nit.lineStart}\` — ${sanitizeContent(truncateLine(nit.summary, 200))}`,
      );
    }
    lines.push("");
  }

  if (input.preExistingCount > 0) {
    lines.push(
      `### Pre-existing\n\n${input.preExistingCount} pre-existing finding(s) were noted and counted, but not posted inline.`,
    );
    lines.push("");
  }

  const outOfDeltaFindings = sortByLedgerLocation(
    input.ledger.findings.filter(
      (finding) =>
        finding.status === "deferred" &&
        finding.deferred_reason === "out_of_delta",
    ),
  );
  const outOfDeltaCount = Math.max(
    input.suppressed.outOfDelta,
    outOfDeltaFindings.length,
  );
  if (
    input.suppressed.repeats > 0 ||
    outOfDeltaCount > 0 ||
    outOfDeltaFindings.length > 0
  ) {
    lines.push("### Suppressed");
    lines.push(
      `- ${input.suppressed.repeats} repeat finding(s) already tracked and not posted again.`,
    );
    lines.push(
      `- ${outOfDeltaCount} finding(s) outside the scope of this re-review and not posted.`,
    );
    if (outOfDeltaFindings.length > 0) {
      lines.push("");
      lines.push("<details>");
      lines.push(
        `<summary>Out-of-delta findings not posted (${outOfDeltaFindings.length})</summary>`,
      );
      lines.push("");
      for (const finding of outOfDeltaFindings.slice(0, 20)) {
        const location = `${finding.file}:${finding.line_start ?? 1}`;
        lines.push(
          `- \`${escapeHtml(location)}\` (${finding.category}) — ${sanitizeContent(truncateLine(finding.summary ?? "", 200))}`,
        );
      }
      if (outOfDeltaFindings.length > 20) {
        lines.push(`- …and ${outOfDeltaFindings.length - 20} more`);
      }
      lines.push("");
      lines.push("</details>");
    }
    lines.push("");
  }

  if (input.ruleNotes && input.ruleNotes.length > 0) {
    lines.push("### Rule notes");
    for (const note of input.ruleNotes) {
      lines.push(`- ${sanitizeContent(note)}`);
    }
    lines.push("");
  }

  if (input.escalation) {
    lines.push(
      formatEscalationSection({
        openImportant: input.escalation.openImportant,
        roundsTried: input.escalation.roundsTried,
        maxRounds: input.escalation.maxRounds,
        ...(input.escalation.oscillations
          ? { oscillations: input.escalation.oscillations }
          : {}),
      }),
    );
    lines.push("");
  }

  const storage = trimLedgerForStorage(input.ledger);
  const marker = encodeLedgerMarker(storage.ledger);
  if (marker.length <= MAX_LEDGER_MARKER_CHARS) {
    lines.push(marker);
  } else {
    lines.push(
      "> Review Ledger marker omitted because it exceeds the GitHub comment size limit.",
    );
  }

  return lines.join("\n");
}

export function stickyImportantEntries(
  findings: LedgerFinding[],
): StickyImportantEntry[] {
  return findings.map((finding) => ({
    file: finding.file,
    lineStart: finding.line_start ?? 1,
    category: finding.category,
    summary: finding.summary ?? "",
    ...(finding.instances !== undefined
      ? { instances: finding.instances }
      : {}),
  }));
}

export function formatEscalationStickyComment(
  ledger: Ledger,
  headSha: string,
  maxRounds: number,
): string {
  return formatStickyComment({
    ledger,
    round: ledger.round,
    verdict: "escalated",
    shownImportant: stickyImportantEntries(sortOpenImportantFindings(ledger)),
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

export function formatErrorSummary(reason: string): string {
  return `## Claude Code Review\n\n**Verdict:** \`error\`\n\n${redactSecrets(reason)}\n\nNo review comments were posted.`;
}

/**
 * Step summary for a run stopped by a provider rate limit. Names the provider,
 * HTTP status and reset time, and states that no review state changed.
 */
export function formatRateLimitSummary(
  rateLimit: ProviderRateLimit,
  ledger: Ledger,
): string {
  const resetLine =
    rateLimit.reset_at !== null
      ? `- Reset time: \`${rateLimit.reset_at}\``
      : "- Reset time: unknown (no absolute reset time in the provider error)";
  const lines = [
    "## Claude Code Review",
    "",
    "**Verdict:** `rate_limited`",
    "",
    "The model provider rate-limited this review run (HTTP 429). This is not a review result: the Review Ledger, review round, and finding counts are unchanged.",
    "",
    `- Provider: \`${rateLimit.provider}\``,
    `- Status: \`${rateLimit.status}\``,
    resetLine,
  ];
  if (rateLimit.retry_after_seconds !== null) {
    lines.push(`- Retry after: \`${rateLimit.retry_after_seconds}\` seconds`);
  }
  if (rateLimit.attempts !== undefined) {
    lines.push(`- Attempts: \`${rateLimit.attempts}\``);
  }
  if (rateLimit.max_wait_seconds !== undefined) {
    lines.push(`- Max in-job wait: \`${rateLimit.max_wait_seconds}\` seconds`);
  }
  lines.push(
    "",
    `Provider message: ${sanitizeContent(rateLimit.message, 500)}`,
    "",
    `Round: ${ledger.round} · Open Important: ${openImportantCount(ledger)}`,
    "",
    formatMetricsLine(ledger),
    "",
    "No review comments were posted. Wait for the reset window, then re-run the review; this run does not consume a review round.",
  );
  return redactSecrets(lines.join("\n"));
}

export function formatHeadUnavailableSummary(): string {
  return formatErrorSummary(
    "Could not verify the pull request head before publishing.",
  );
}

export function formatStaleHeadSummary(
  fromHead: string,
  toHead: string,
): string {
  return `## Claude Code Review\n\nReview expired: head moved from ${fromHead} to ${toHead}. No comments were posted. 评审已过期。`;
}

export function formatConcurrentLedgerSummary(): string {
  return "## Claude Code Review\n\nReview expired: the sticky Review Ledger changed concurrently. No comments were posted. 评审已过期。";
}

export function formatSkipSummary(reason: string, ledger: Ledger): string {
  return [
    "## Claude Code Review",
    "",
    "**Verdict:** \`skipped\`",
    "",
    formatSkippedSummary(redactSecrets(reason)),
    "",
    `Round: ${ledger.round} · Open Important: ${openImportantCount(ledger)}`,
    "",
    formatMetricsLine(ledger),
  ].join("\n");
}

export function formatReviewSummary(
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
    "",
    formatMetricsLine(ledger),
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

export function formatEscalationOnlySummary(
  ledger: Ledger,
  maxRounds: number,
): string {
  return [
    "## Claude Code Review",
    "",
    `**Verdict:** \`escalated\` · **Round:** ${ledger.round}`,
    "",
    formatMetricsLine(ledger),
    "",
    formatEscalationSection(buildEscalationSummary(ledger, maxRounds)),
  ].join("\n");
}
