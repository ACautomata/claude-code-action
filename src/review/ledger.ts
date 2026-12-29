import { z } from "zod";
import type { Ledger, LedgerFinding } from "./types";

export const CategorySchema = z.enum([
  "correctness",
  "security",
  "data-loss",
  "error-handling",
  "concurrency",
  "type-safety",
  "rule-violation",
  "api-compat",
  "performance",
  "maintainability",
  "style",
  "other",
]);

export const SeveritySchema = z.enum(["Important", "Nit", "Pre-existing"]);

export const InstanceRefSchema = z
  .object({
    file: z.string().min(1).max(1024),
    lineStart: z.number().int().min(1),
    lineEnd: z.number().int().min(1),
  })
  .strict();

export const LedgerFindingSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    file: z.string().min(1).max(1024),
    category: CategorySchema,
    severity: SeveritySchema,
    status: z.enum(["open", "fixed", "dismissed", "deferred"]),
    first_seen_round: z.number().int().min(1),
    last_seen_round: z.number().int().min(1),
    fix_attempts: z.number().int().min(0),
    thread_id: z.string().max(200).optional(),
    thread_comment_id: z.number().int().optional(),
    followup_replies: z.number().int().min(0).max(1),
    line_start: z.number().int().min(1).optional(),
    line_end: z.number().int().min(1).optional(),
    root_cause_class: z.string().max(120).optional(),
    anchor_hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    summary: z.string().max(500).optional(),
    suggestion_summary: z.string().max(500).optional(),
    instances: z.array(InstanceRefSchema).max(20).optional(),
    deferred_reason: z
      .enum(["out_of_delta", "oscillation", "excluded", "pre_existing"])
      .optional(),
    last_seen_thread_comment_count: z.number().int().min(0).optional(),
  })
  .strict();

export const LedgerSchema = z
  .object({
    version: z.literal(1),
    round: z.number().int().min(0),
    last_reviewed_head_sha: z.string().nullable(),
    last_reviewed_change_hash: z.string().nullable(),
    status: z.enum(["active", "converged", "escalated", "unsubscribed"]),
    findings: z.array(LedgerFindingSchema).max(500),
    review_rules_sha: z.string().nullable(),
    totals: z
      .object({
        posted_important: z.number().int().min(0),
        suppressed_repeats: z.number().int().min(0),
        out_of_delta_suppressed: z.number().int().min(0),
      })
      .strict(),
    reason: z.string().max(300).optional(),
    updated_at: z.string().optional(),
  })
  .strict();

export const LEDGER_MARKER_PREFIX = "<!-- claude-review-ledger:v1:";
export const MAX_LEDGER_MARKER_CHARS = 32 * 1024;

const LEDGER_MARKER_RE =
  /<!--\s*claude-review-ledger:v(\d+):([A-Za-z0-9_-]+)\s*-->/g;
const MALFORMED_LEDGER_MARKER_RE = /<!--\s*claude-review-ledger:v\d+:/g;

export function emptyLedger(): Ledger {
  return {
    version: 1,
    round: 0,
    last_reviewed_head_sha: null,
    last_reviewed_change_hash: null,
    status: "active",
    findings: [],
    review_rules_sha: null,
    totals: {
      posted_important: 0,
      suppressed_repeats: 0,
      out_of_delta_suppressed: 0,
    },
  };
}

function deepCloneLedger(ledger: Ledger): Ledger {
  return JSON.parse(JSON.stringify(ledger)) as Ledger;
}

export function encodeLedgerMarker(ledger: Ledger): string {
  const json = JSON.stringify(ledger);
  const encoded = Buffer.from(json, "utf8").toString("base64url");
  return `<!-- claude-review-ledger:v1:${encoded} -->`;
}

export interface DecodedLedger {
  ledger: Ledger | null;
  warning?: string;
}

export function decodeLedgerMarker(body: string): DecodedLedger {
  if (typeof body !== "string" || body === "") return { ledger: null };
  const matches = [...body.matchAll(LEDGER_MARKER_RE)];
  let last = matches.at(-1);
  if (!last) {
    if (MALFORMED_LEDGER_MARKER_RE.test(body)) {
      MALFORMED_LEDGER_MARKER_RE.lastIndex = 0;
      return {
        ledger: null,
        warning:
          "Review Ledger marker is malformed; rebuilding a new Ledger from empty state.",
      };
    }
    return { ledger: null };
  }
  // A marker may be malformed even if an earlier valid one exists: the last
  // marker is always the one this Action wrote, so a damaged last marker wins.
  const allBegins = [...body.matchAll(MALFORMED_LEDGER_MARKER_RE)];
  const lastBegin = allBegins.at(-1);
  if (lastBegin && lastBegin.index !== undefined) {
    const lastValidIndex = last.index ?? -1;
    if (lastBegin.index > lastValidIndex) {
      MALFORMED_LEDGER_MARKER_RE.lastIndex = 0;
      return {
        ledger: null,
        warning:
          "Review Ledger marker is malformed; rebuilding a new Ledger from empty state.",
      };
    }
  }
  const version = last[1];
  const payload = last[2]!;
  if (version !== "1") {
    return {
      ledger: null,
      warning: `Unsupported Review Ledger version v${version}; rebuilding a new Ledger.`,
    };
  }
  try {
    const json = Buffer.from(payload, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    const result = LedgerSchema.safeParse(parsed);
    if (!result.success) {
      return {
        ledger: null,
        warning:
          "Review Ledger failed validation; rebuilding a new Ledger from empty state.",
      };
    }
    return { ledger: result.data as Ledger };
  } catch {
    return {
      ledger: null,
      warning:
        "Review Ledger marker could not be decoded; rebuilding a new Ledger from empty state.",
    };
  }
}

export interface ParsedLedger {
  ledger: Ledger;
  rebuilt: boolean;
  warning?: string;
  found: boolean;
}

export function parseLedgerFromComment(
  body: string | null | undefined,
): ParsedLedger {
  if (typeof body !== "string") {
    return { ledger: emptyLedger(), rebuilt: false, found: false };
  }
  const decoded = decodeLedgerMarker(body);
  if (decoded.ledger) {
    return { ledger: decoded.ledger, rebuilt: false, found: true };
  }
  if (!decoded.warning) {
    return { ledger: emptyLedger(), rebuilt: false, found: false };
  }
  return {
    ledger: emptyLedger(),
    rebuilt: true,
    warning: decoded.warning,
    found: true,
  };
}

export interface TrimLedgerResult {
  ledger: Ledger;
  trimmed: boolean;
  warning?: string;
}

const CLOSED_STATUSES = new Set(["fixed", "dismissed", "deferred"]);

function markerFits(ledger: Ledger): boolean {
  return encodeLedgerMarker(ledger).length <= MAX_LEDGER_MARKER_CHARS;
}

function truncateField(
  value: string | undefined,
  max: number,
): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function severityRank(finding: LedgerFinding): number {
  if (finding.severity === "Important") return 0;
  if (finding.severity === "Nit") return 1;
  return 2;
}

function sortOpenByPriority(findings: LedgerFinding[]): LedgerFinding[] {
  return [...findings].sort(
    (a, b) =>
      severityRank(a) - severityRank(b) ||
      a.first_seen_round - b.first_seen_round ||
      a.fingerprint.localeCompare(b.fingerprint),
  );
}

function sortClosedByRecency(findings: LedgerFinding[]): LedgerFinding[] {
  return [...findings].sort(
    (a, b) =>
      b.last_seen_round - a.last_seen_round ||
      b.first_seen_round - a.first_seen_round ||
      a.fingerprint.localeCompare(b.fingerprint),
  );
}

export function trimLedgerForStorage(input: Ledger): TrimLedgerResult {
  if (markerFits(input)) {
    return { ledger: input, trimmed: false };
  }

  let ledger = deepCloneLedger(input);
  let trimmed = false;

  const split = () => {
    const open = ledger.findings.filter((f) => !CLOSED_STATUSES.has(f.status));
    const closed = ledger.findings.filter((f) => CLOSED_STATUSES.has(f.status));
    return { open, closed };
  };

  // 1. Keep every open finding and the 20 most recent closed findings.
  let { open, closed } = split();
  ledger.findings = [...open, ...sortClosedByRecency(closed).slice(0, 20)];
  trimmed = true;
  if (markerFits(ledger)) {
    return {
      ledger,
      trimmed,
      warning:
        "Review Ledger was trimmed to fit the GitHub comment size limit.",
    };
  }

  // 2. Shorten long optional text fields.
  ledger.findings = ledger.findings.map((f) => ({
    ...f,
    summary: truncateField(f.summary, 200),
    suggestion_summary: truncateField(f.suggestion_summary, 200),
  }));
  if (markerFits(ledger)) {
    return {
      ledger,
      trimmed,
      warning:
        "Review Ledger was trimmed to fit the GitHub comment size limit.",
    };
  }

  // 3. Drop all closed findings.
  ({ open } = split());
  ledger.findings = [...open];
  if (markerFits(ledger)) {
    return {
      ledger,
      trimmed,
      warning:
        "Review Ledger was trimmed to fit the GitHub comment size limit.",
    };
  }

  // 4. Keep the highest-priority open findings that fit.
  const prioritized = sortOpenByPriority(open);
  while (
    prioritized.length > 0 &&
    !markerFits({ ...ledger, findings: prioritized })
  ) {
    prioritized.pop();
  }
  ledger.findings = prioritized;
  return {
    ledger,
    trimmed,
    warning: "Review Ledger was trimmed to fit the GitHub comment size limit.",
  };
}
