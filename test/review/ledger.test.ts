import { describe, expect, test } from "bun:test";
import {
  decodeLedgerMarker,
  emptyLedger,
  encodeLedgerMarker,
  MAX_LEDGER_MARKER_CHARS,
  parseLedgerFromComment,
  trimLedgerForStorage,
} from "../../src/review/ledger";
import type { Ledger, LedgerFinding } from "../../src/review/types";

const fp = (n: number) => n.toString(16).padStart(64, "0");

function finding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: fp(1),
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    ...overrides,
  };
}

describe("Review Ledger", () => {
  test("emptyLedger has version 1 and zeroed totals", () => {
    expect(emptyLedger()).toEqual({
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
      fixed_total: 0,
      dismissed_total: 0,
      first_round_completed: false,
      first_round_passed: null,
      first_round_open_important: null,
    });
  });

  test("ledger marker round-trips through parseLedgerFromComment", () => {
    const ledger: Ledger = {
      ...emptyLedger(),
      round: 2,
      last_reviewed_head_sha: "abc123",
      last_reviewed_change_hash: "def456",
      findings: [finding({ summary: "bad <tag> -->" })],
      totals: {
        posted_important: 1,
        suppressed_repeats: 2,
        out_of_delta_suppressed: 1,
      },
    };
    const marker = encodeLedgerMarker(ledger);
    expect(marker.startsWith("<!-- claude-review-ledger:v1:")).toBe(true);
    expect(marker.endsWith(" -->")).toBe(true);
    expect(marker).not.toContain("\n");
    const payload = marker.slice(
      "<!-- claude-review-ledger:v1:".length,
      -" -->".length,
    );
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(payload).not.toContain(">");

    const parsed = parseLedgerFromComment(`sticky body\n${marker}\n`);
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.found).toBe(true);
    expect(parsed.ledger).toEqual(ledger);
  });

  test("a body without a marker yields an empty ledger, not a rebuild warning", () => {
    const parsed = parseLedgerFromComment("just a comment");
    expect(parsed.ledger).toEqual(emptyLedger());
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.warning).toBeUndefined();
  });

  test.each([
    ["bad payload", "<!-- claude-review-ledger:v1:aGVsbG8 -->"],
    ["invalid JSON", "<!-- claude-review-ledger:v1:bm90LWpzb24 -->"],
    [
      "unsupported version",
      "<!-- claude-review-ledger:v2:eyJ2ZXJzaW9uIjoyfQ -->",
    ],
    ["invalid schema", "<!-- claude-review-ledger:v1:eyJ2ZXJzaW9uIjoxfQ -->"],
  ])("damaged marker (%s) rebuilds an empty ledger safely", (_name, marker) => {
    const parsed = parseLedgerFromComment(marker);
    expect(parsed.ledger).toEqual(emptyLedger());
    expect(parsed.rebuilt).toBe(true);
    expect(parsed.warning).toBeDefined();
  });

  test("uses the last marker when several are present", () => {
    const first = { ...emptyLedger(), round: 1 };
    const second = { ...emptyLedger(), round: 3, status: "converged" as const };
    const body = `${encodeLedgerMarker(first)}\n${encodeLedgerMarker(second)}`;
    expect(decodeLedgerMarker(body).ledger?.round).toBe(3);
  });

  test("trims oversized ledgers so the marker stays valid and within the limit", () => {
    const findings: LedgerFinding[] = [];
    for (let i = 0; i < 120; i++) {
      findings.push(
        finding({
          fingerprint: fp(1000 + i),
          status: i % 2 === 0 ? "open" : "fixed",
          first_seen_round: 1,
          last_seen_round: 1 + (i % 5),
          summary: "x".repeat(500),
          suggestion_summary: "y".repeat(500),
          instances: Array.from({ length: 20 }, (_, k) => ({
            file: `src/file-${i}-${k}.ts`,
            lineStart: 1,
            lineEnd: 1,
          })),
        }),
      );
    }
    const ledger: Ledger = { ...emptyLedger(), round: 3, findings };
    expect(encodeLedgerMarker(ledger).length).toBeGreaterThan(
      MAX_LEDGER_MARKER_CHARS,
    );

    const result = trimLedgerForStorage(ledger);
    expect(result.trimmed).toBe(true);
    expect(result.warning).toBeDefined();
    const marker = encodeLedgerMarker(result.ledger);
    expect(marker.length).toBeLessThanOrEqual(MAX_LEDGER_MARKER_CHARS);
    const parsed = parseLedgerFromComment(marker);
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.ledger.findings.length).toBeLessThan(120);
    // Original input is not mutated.
    expect(ledger.findings).toHaveLength(120);
  });

  test("keeps high priority open findings when even open findings overflow", () => {
    const findings = Array.from({ length: 50 }, (_, i) =>
      finding({
        fingerprint: fp(2000 + i),
        severity: i === 0 ? "Important" : i === 1 ? "Nit" : "Pre-existing",
        first_seen_round: i + 1,
        last_seen_round: i + 1,
        summary: "z".repeat(500),
        suggestion_summary: "z".repeat(500),
        instances: Array.from({ length: 20 }, (_, k) => ({
          file: `src/very-long-file-name-${i}-${k}.ts`,
          lineStart: 1000 + k,
          lineEnd: 2000 + k,
        })),
      }),
    );
    const ledger: Ledger = { ...emptyLedger(), findings };
    const result = trimLedgerForStorage(ledger);
    expect(result.trimmed).toBe(true);
    expect(encodeLedgerMarker(result.ledger).length).toBeLessThanOrEqual(
      MAX_LEDGER_MARKER_CHARS,
    );
    expect(result.ledger.findings[0]?.fingerprint).toBe(fp(2000));
    expect(result.ledger.findings[0]?.severity).toBe("Important");
  });

  test("a ledger that already fits is returned unchanged", () => {
    const ledger = emptyLedger();
    const result = trimLedgerForStorage(ledger);
    expect(result.trimmed).toBe(false);
    expect(result.ledger).toBe(ledger);
  });
});
