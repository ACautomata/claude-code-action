import type { EscalationSummary, Ledger, LedgerFinding } from "./types";

export interface EscalationFindingLike {
  file: string;
  line_start?: number;
  summary?: string;
}

export interface EscalationOscillationLike extends EscalationFindingLike {
  deferred_reason?: string;
}

export interface EscalationRoundAttempt {
  round: number;
  outcome: string;
}

export interface FormatEscalationSectionInput {
  openImportant: EscalationFindingLike[];
  roundsTried: EscalationRoundAttempt[];
  maxRounds: number;
  oscillations?: EscalationOscillationLike[];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeText(text: string, maxLength = 200): string {
  const cleaned = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const firstLine = cleaned.split("\n")[0] ?? "";
  const truncated =
    firstLine.length > maxLength
      ? `${firstLine.slice(0, maxLength)}…`
      : firstLine;
  return escapeHtml(truncated);
}

function compareFindings(a: LedgerFinding, b: LedgerFinding): number {
  return (
    a.file.localeCompare(b.file) ||
    (a.line_start ?? 1) - (b.line_start ?? 1) ||
    a.fingerprint.localeCompare(b.fingerprint)
  );
}

/**
 * Deterministic per-round summary derived from the ledger snapshot. The
 * ledger does not store historical counts, so each round reports findings
 * first seen and closed that round plus the current open Important count.
 */
export function buildRoundsTried(ledger: Ledger): EscalationRoundAttempt[] {
  const lastRound = Math.max(1, ledger.round);
  const openImportantNow = ledger.findings.filter(
    (finding) => finding.severity === "Important" && finding.status === "open",
  ).length;
  const attempts: EscalationRoundAttempt[] = [];
  for (let round = 1; round <= lastRound; round++) {
    const introducedImportant = ledger.findings.filter(
      (finding) =>
        finding.first_seen_round === round && finding.severity === "Important",
    ).length;
    const fixed = ledger.findings.filter(
      (finding) =>
        finding.last_seen_round === round && finding.status === "fixed",
    ).length;
    const dismissed = ledger.findings.filter(
      (finding) =>
        finding.last_seen_round === round && finding.status === "dismissed",
    ).length;
    const parts = [
      introducedImportant > 0
        ? `${introducedImportant} new Important finding(s)`
        : "no new Important findings",
    ];
    if (fixed > 0) parts.push(`${fixed} fixed`);
    if (dismissed > 0) parts.push(`${dismissed} dismissed`);
    if (round === lastRound) {
      parts.push(`${openImportantNow} open Important remaining`);
    }
    attempts.push({ round, outcome: parts.join(", ") });
  }
  return attempts;
}

export function buildEscalationSummary(
  ledger: Ledger,
  maxRounds: number,
): EscalationSummary {
  const openImportant = ledger.findings
    .filter(
      (finding) =>
        finding.severity === "Important" && finding.status === "open",
    )
    .sort(compareFindings);
  const oscillations = ledger.findings
    .filter((finding) => finding.deferred_reason === "oscillation")
    .sort(compareFindings);
  return {
    openImportant,
    roundsTried: buildRoundsTried(ledger),
    maxRounds,
    ...(oscillations.length > 0 ? { oscillations } : {}),
  };
}

/**
 * Render the escalation block shown in the sticky summary. It always includes
 * the English and Chinese instructions to step back and reconsider the
 * approach or hand off to a human reviewer.
 */
export function formatEscalationSection(
  input: FormatEscalationSectionInput,
): string {
  const lines: string[] = [];
  lines.push("### Escalation — review round cap reached");
  lines.push("");
  lines.push(
    `Automatic re-review stopped after ${input.maxRounds} round(s) with ${input.openImportant.length} open Important finding(s).`,
  );
  if (input.openImportant.length > 0) {
    lines.push("");
    lines.push("Open Important findings:");
    for (const finding of input.openImportant) {
      const location = `${finding.file}:${finding.line_start ?? 1}`;
      lines.push(
        `- \`${escapeHtml(location)}\` — ${sanitizeText(finding.summary ?? "")}`,
      );
    }
  }
  if (input.oscillations && input.oscillations.length > 0) {
    lines.push("");
    lines.push(
      "Oscillation detected (A→B→A): a new finding asked to reverse a previous fix and was deferred instead of looping automatically. Escalating to a human reviewer.",
    );
    for (const finding of input.oscillations) {
      const location = `${finding.file}:${finding.line_start ?? 1}`;
      lines.push(
        `- \`${escapeHtml(location)}\` — ${sanitizeText(finding.summary ?? "")} (deferred: oscillation)`,
      );
    }
    lines.push("检测到 A→B→A 震荡信号：已停止自动拉锯并转人工评审。");
  }
  if (input.roundsTried.length > 0) {
    lines.push("");
    lines.push("Rounds tried:");
    for (const attempt of input.roundsTried) {
      lines.push(
        `- Round ${attempt.round}: ${sanitizeText(attempt.outcome, 300)}`,
      );
    }
  }
  lines.push("");
  lines.push(
    "This is a signal to step back and reconsider the approach rather than keep patching individual symptoms.",
  );
  lines.push(
    "请退一步重新考虑整体方案 / 转人工 review，而不是继续自动循环修复细节。",
  );
  return lines.join("\n");
}
