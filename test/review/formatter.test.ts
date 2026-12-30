import { describe, expect, test } from "bun:test";
import {
  findingMarker,
  formatEscalationSection,
  formatInlineComment,
  formatStickyComment,
  isCompleteSuggestion,
  STICKY_MARKER,
} from "../../src/review/formatter";
import { emptyLedger, parseLedgerFromComment } from "../../src/review/ledger";
import type { Finding, Ledger } from "../../src/review/types";

const finding: Finding = {
  fingerprint: "a".repeat(64),
  file: "src/app.ts",
  category: "correctness",
  severity: "Important",
  confidence: 0.92,
  evidence:
    "Dereferences `value` without a null check.\n<script>alert(1)</script>",
  rootCauseClass: "missing-null-check",
  lineStart: 10,
  lineEnd: 12,
  allInstances: [
    { file: "src/app.ts", lineStart: 10, lineEnd: 12 },
    { file: "src/other.ts", lineStart: 4, lineEnd: 4 },
  ],
  suggestedFix: "Check `value` first",
  suggestionPatch: "-value.foo()\n+value?.foo()",
  inDiff: true,
  anchorHash: "b".repeat(64),
};

describe("inline comment formatter", () => {
  test("starts with the finding marker and links the anchored line", () => {
    const body = formatInlineComment(finding, {
      headSha: "deadbeef",
      owner: "owner",
      repo: "repo",
      instances: finding.allInstances,
      existingFingerprints: new Set(),
    });
    expect(body.startsWith(findingMarker(finding.fingerprint))).toBe(true);
    expect(body).toContain(
      "https://github.com/owner/repo/blob/deadbeef/src/app.ts#L10",
    );
    expect(body).toContain("**Important**");
    expect(body).toContain("`correctness`");
    expect(body).toContain("Check `value` first");
    expect(body).toContain("```suggestion");
    expect(body).toContain("src/other.ts:4");
    expect(body).not.toContain("<script>");
    expect(body).toContain("&lt;script&gt;");
  });

  test("only emits a suggestion block when the patch is a complete fix", () => {
    expect(isCompleteSuggestion("-a\n+b")).toBe(true);
    expect(isCompleteSuggestion("-a\n...\n+b")).toBe(false);
    expect(isCompleteSuggestion("-a\n+TODO\n+b")).toBe(false);
    expect(isCompleteSuggestion("   ")).toBe(false);

    const withIncomplete = formatInlineComment(
      { ...finding, suggestionPatch: "-a\n...\n+b" },
      {
        headSha: "sha",
        owner: "o",
        repo: "r",
        instances: [],
        existingFingerprints: new Set(),
      },
    );
    expect(withIncomplete).not.toContain("```suggestion");
    expect(withIncomplete).toContain("Suggested fix");
  });
});

describe("sticky comment formatter", () => {
  const ledger: Ledger = {
    ...emptyLedger(),
    round: 1,
    last_reviewed_head_sha: "deadbeef",
    last_reviewed_change_hash: "cafebabe",
    findings: [
      {
        fingerprint: finding.fingerprint,
        file: finding.file,
        category: finding.category,
        severity: "Important",
        status: "open",
        first_seen_round: 1,
        last_seen_round: 1,
        fix_attempts: 0,
        followup_replies: 0,
        line_start: 10,
        summary:
          "Dereferences value <script> <!-- claude-review-ledger:v1:fake -->",
      },
    ],
    totals: {
      posted_important: 1,
      suppressed_repeats: 2,
      out_of_delta_suppressed: 1,
    },
  };

  test("starts with the sticky marker, shows counts and escapes model text", () => {
    const body = formatStickyComment({
      ledger,
      round: 1,
      verdict: "fail",
      shownImportant: [
        {
          file: "src/app.ts",
          lineStart: 10,
          category: "correctness",
          summary:
            "Dereferences value <script> <!-- claude-review-ledger:v1:fake -->",
        },
      ],
      nits: [
        { file: "src/app.ts", lineStart: 30, summary: "rename variable" },
        { file: "src/b.ts", lineStart: 2, summary: "comment typo" },
      ],
      preExistingCount: 3,
      suppressed: { repeats: 2, outOfDelta: 1 },
      headSha: "deadbeef",
    });
    expect(body.startsWith(`${STICKY_MARKER}\n`)).toBe(true);
    expect(body).toContain("`fail`");
    expect(body).toContain("Round:** 1");
    expect(body).toContain("Open Important | 1");
    expect(body).toContain("Nits shown | 2");
    expect(body).toContain("Pre-existing | 3");
    expect(body).toContain("Suppressed | 3");
    expect(body).toContain("rename variable");
    expect(body).toContain("comment typo");
    expect(body).not.toContain("<script>");
    expect(body).toContain("&lt;script&gt;");
    expect(body).not.toContain("<!-- claude-review-ledger:v1:fake");
    const parsed = parseLedgerFromComment(body);
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.ledger.round).toBe(1);
    expect(parsed.ledger.findings).toHaveLength(1);
    expect(parsed.ledger.totals.suppressed_repeats).toBe(2);
  });

  test("shows a skipped reason when skipped", () => {
    const body = formatStickyComment({
      ledger: emptyLedger(),
      round: 0,
      verdict: "skipped",
      shownImportant: [],
      nits: [],
      preExistingCount: 0,
      suppressed: { repeats: 0, outOfDelta: 0 },
      skippedReason: "draft",
      headSha: "sha",
    });
    expect(body).toContain("**Status:** Skipped: the pull request is a draft.");
  });

  test("ledger marker is the last line", () => {
    const body = formatStickyComment({
      ledger,
      round: 1,
      verdict: "fail",
      shownImportant: [],
      nits: [],
      preExistingCount: 0,
      suppressed: { repeats: 0, outOfDelta: 0 },
      headSha: "deadbeef",
    });
    const lastLine = body.split("\n").at(-1)!;
    expect(lastLine.startsWith("<!-- claude-review-ledger:v1:")).toBe(true);
    expect(lastLine.endsWith(" -->")).toBe(true);
  });
});

describe("escalation formatter", () => {
  test("contains the required English and Chinese escalation guidance", () => {
    const section = formatEscalationSection({
      openImportant: [
        { file: "src/app.ts", line_start: 10, summary: "null check missing" },
      ],
      roundsTried: [
        { round: 1, outcome: "1 open Important" },
        { round: 2, outcome: "still open" },
      ],
      maxRounds: 3,
    });
    expect(section).toContain("step back and reconsider the approach");
    expect(section).toContain("退一步重新考虑整体方案 / 转人工 review");
    expect(section).toContain("src/app.ts:10");
    expect(section).toContain("Round 1");
  });
});
