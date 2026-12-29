import { describe, expect, test } from "bun:test";
import {
  buildEscalationSummary,
  buildRoundsTried,
  formatEscalationSection,
} from "../../src/review/escalation-format";
import { formatEscalationSection as reexported } from "../../src/review/formatter";
import { formatStickyComment } from "../../src/review/formatter";
import type { Ledger, LedgerFinding } from "../../src/review/types";

function finding(
  overrides: Partial<LedgerFinding> & { fingerprint: string },
): LedgerFinding {
  return {
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 3,
    fix_attempts: 1,
    followup_replies: 0,
    line_start: 10,
    summary: "value.foo() dereferences maybe() without a null check",
    ...overrides,
  };
}

function escalationLedger(overrides: Partial<Ledger> = {}): Ledger {
  return {
    version: 1,
    round: 3,
    last_reviewed_head_sha: "head-3",
    last_reviewed_change_hash: "change-3",
    status: "escalated",
    findings: [
      finding({ fingerprint: "a".repeat(64), first_seen_round: 1 }),
      finding({
        fingerprint: "b".repeat(64),
        file: "src/other.ts",
        line_start: 4,
        first_seen_round: 2,
        summary: "second finding & <script>",
      }),
      finding({
        fingerprint: "c".repeat(64),
        status: "fixed",
        first_seen_round: 1,
        last_seen_round: 2,
        summary: "fixed in round two",
      }),
    ],
    review_rules_sha: null,
    totals: {
      posted_important: 2,
      suppressed_repeats: 0,
      out_of_delta_suppressed: 0,
    },
    fixed_total: 1,
    dismissed_total: 0,
    first_round_completed: true,
    first_round_passed: false,
    first_round_open_important: 2,
    ...overrides,
  };
}

describe("buildRoundsTried", () => {
  test("summarizes every round with new findings, closures and remaining open Important", () => {
    const attempts = buildRoundsTried(escalationLedger());
    expect(attempts.map((attempt) => attempt.round)).toEqual([1, 2, 3]);
    expect(attempts[0]!.outcome).toContain("2 new Important");
    expect(attempts[1]!.outcome).toContain("1 new Important");
    expect(attempts[1]!.outcome).toContain("1 fixed");
    expect(attempts[2]!.outcome).toContain("2 open Important remaining");
  });

  test("is deterministic and handles a fallback round 0 ledger", () => {
    const ledger = escalationLedger({ round: 0, findings: [] });
    expect(buildRoundsTried(ledger)).toEqual([
      {
        round: 1,
        outcome: "no new Important findings, 0 open Important remaining",
      },
    ]);
  });
});

describe("formatEscalationSection", () => {
  test("lists every open Important location and summary plus the required guidance", () => {
    const section = formatEscalationSection({
      openImportant: [
        { file: "src/app.ts", line_start: 10, summary: "null check missing" },
        { file: "src/other.ts", line_start: 4, summary: "second <script>" },
      ],
      roundsTried: [
        { round: 1, outcome: "2 new Important finding(s)" },
        { round: 2, outcome: "1 fixed" },
        { round: 3, outcome: "2 open Important remaining" },
      ],
      maxRounds: 3,
    });
    expect(section).toContain("step back and reconsider the approach");
    expect(section).toContain("退一步重新考虑整体方案 / 转人工 review");
    expect(section).toContain("src/app.ts:10");
    expect(section).toContain("null check missing");
    expect(section).toContain("src/other.ts:4");
    expect(section).not.toContain("<script>");
    expect(section).toContain("&lt;script&gt;");
    for (const round of [1, 2, 3]) {
      expect(section).toContain(`Round ${round}`);
    }
  });

  test("explains A→B→A oscillation deferred to a human instead of looping", () => {
    const section = formatEscalationSection({
      openImportant: [],
      oscillations: [
        {
          file: "src/app.ts",
          line_start: 12,
          summary: "revert the previous null-check fix",
          deferred_reason: "oscillation",
        },
      ],
      roundsTried: [{ round: 2, outcome: "no new Important findings" }],
      maxRounds: 3,
    });
    expect(section).toContain("Oscillation");
    expect(section).toContain("src/app.ts:12");
    expect(section).toContain("revert the previous null-check fix");
    expect(section).toContain("deferred instead of looping");
    expect(section).toContain("step back and reconsider the approach");
    expect(section).toContain("退一步重新考虑整体方案 / 转人工 review");
  });
});

describe("buildEscalationSummary", () => {
  test("collects sorted open Important findings, oscillations and rounds", () => {
    const ledger = escalationLedger({
      findings: [
        ...escalationLedger().findings,
        finding({
          fingerprint: "d".repeat(64),
          file: "src/osc.ts",
          line_start: 7,
          status: "deferred",
          deferred_reason: "oscillation",
          summary: "reverts fix",
        }),
      ],
    });
    const summary = buildEscalationSummary(ledger, 3);
    expect(summary.maxRounds).toBe(3);
    expect(summary.openImportant.map((entry) => entry.file)).toEqual([
      "src/app.ts",
      "src/other.ts",
    ]);
    expect(summary.roundsTried).toHaveLength(3);
    expect(summary.oscillations?.map((entry) => entry.file)).toEqual([
      "src/osc.ts",
    ]);
  });

  test("formatter re-exports the same escalation section implementation", () => {
    expect(reexported).toBe(formatEscalationSection);
  });

  test("sticky escalation summary carries locations, rounds and guidance", () => {
    const ledger = escalationLedger();
    const body = formatStickyComment({
      ledger,
      round: 3,
      verdict: "escalated",
      shownImportant: [
        {
          file: "src/app.ts",
          lineStart: 10,
          category: "correctness",
          summary: "null check missing",
        },
      ],
      nits: [],
      preExistingCount: 0,
      suppressed: { repeats: 0, outOfDelta: 0 },
      escalation: buildEscalationSummary(ledger, 3),
      headSha: "head-3",
    });
    expect(body).toContain("step back and reconsider the approach");
    expect(body).toContain("退一步重新考虑整体方案 / 转人工 review");
    expect(body).toContain("Round 1");
    expect(body).toContain("Round 3");
    expect(body).toContain("src/app.ts:10");
  });
});
