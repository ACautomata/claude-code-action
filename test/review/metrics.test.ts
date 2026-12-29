import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { formatStickyComment, STICKY_MARKER } from "../../src/review/formatter";
import { emptyLedger, parseLedgerFromComment } from "../../src/review/ledger";
import { runPublishReview } from "../../src/review/publish-review";
import { reduceReview } from "../../src/review/reducer";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  InMemoryGitHubPort,
  makeLedger,
  makeOutcome,
  makeRawFinding,
  makeState,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

const diff = parseUnifiedDiff(SAMPLE_DIFF);

function openImportant(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: "a".repeat(64),
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
    root_cause_class: "missing-null-check",
    summary: "value.foo() dereferences maybe()",
    ...overrides,
  };
}

describe("Ledger v1 metrics fields", () => {
  test("an older v1 ledger without metric fields parses with safe defaults", () => {
    const oldLedger = {
      version: 1,
      round: 2,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: "old-change",
      status: "active",
      findings: [],
      review_rules_sha: null,
      totals: {
        posted_important: 1,
        suppressed_repeats: 2,
        out_of_delta_suppressed: 0,
      },
    };
    const encoded = Buffer.from(JSON.stringify(oldLedger), "utf8").toString(
      "base64url",
    );
    const parsed = parseLedgerFromComment(
      `${STICKY_MARKER}\nbody\n\n<!-- claude-review-ledger:v1:${encoded} -->`,
    );
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.found).toBe(true);
    expect(parsed.ledger.round).toBe(2);
    expect(parsed.ledger.fixed_total).toBe(0);
    expect(parsed.ledger.dismissed_total).toBe(0);
    expect(parsed.ledger.first_round_completed).toBe(false);
    expect(parsed.ledger.first_round_passed).toBeNull();
    expect(parsed.ledger.first_round_open_important).toBeNull();
  });

  test("accumulates fixed_total across rounds and never overwrites the first-round result", () => {
    const round1 = reduceReview({
      ledger: emptyLedger(),
      pr: defaultPr({ headSha: "h1", eventAction: "opened" }),
      config: defaultConfig({ maxRounds: 5 }),
      gate: defaultGate({
        headSha: "h1",
        changeHash: diff.changeHash,
      }),
      outcome: makeOutcome(
        [
          makeRawFinding({ line_start: 3, evidence: "first issue" }),
          makeRawFinding({
            line_start: 2,
            category: "security",
            evidence: "second issue",
          }),
        ],
        { diff },
      ),
      fullDiff: diff,
      fixDiff: null,
      existingThreads: [],
    });
    expect(round1.nextLedger.round).toBe(1);
    expect(round1.nextLedger.first_round_completed).toBe(true);
    expect(round1.nextLedger.first_round_passed).toBe(false);
    expect(round1.nextLedger.first_round_open_important).toBe(2);
    expect(round1.nextLedger.fixed_total).toBe(0);
    const fps = round1.nextLedger.findings.map(
      (finding) => finding.fingerprint,
    );
    expect(fps).toHaveLength(2);

    const round2 = reduceReview({
      ledger: round1.nextLedger,
      pr: defaultPr({ headSha: "h2", eventAction: "synchronize" }),
      config: defaultConfig({ maxRounds: 5 }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "h2",
        changeHash: diff.changeHash,
      }),
      outcome: {
        findings: [],
        verifications: [
          {
            fingerprint: fps[0]!,
            verdict: "FIXED",
            evidence: "fixed one",
            remainingInstances: [],
          },
          {
            fingerprint: fps[1]!,
            verdict: "NOT_FIXED",
            evidence: "still there",
            remainingInstances: [],
          },
        ],
      },
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [],
    });
    expect(round2.nextLedger.fixed_total).toBe(1);
    expect(round2.nextLedger.first_round_passed).toBe(false);
    expect(round2.nextLedger.first_round_open_important).toBe(2);
    expect(round2.nextLedger.status).toBe("active");

    const round3 = reduceReview({
      ledger: round2.nextLedger,
      pr: defaultPr({ headSha: "h3", eventAction: "synchronize" }),
      config: defaultConfig({ maxRounds: 5 }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "h3",
        changeHash: diff.changeHash,
      }),
      outcome: {
        findings: [],
        verifications: [
          {
            fingerprint: fps[1]!,
            verdict: "FIXED",
            evidence: "fixed too",
            remainingInstances: [],
          },
        ],
      },
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [],
    });
    expect(round3.nextLedger.fixed_total).toBe(2);
    expect(round3.nextLedger.round).toBe(3);
    expect(round3.nextLedger.status).toBe("converged");
    expect(round3.nextLedger.first_round_passed).toBe(false);
    expect(round3.nextLedger.first_round_open_important).toBe(2);
  });

  test("a first-round pass is recorded once and later findings do not overwrite it", () => {
    const round1 = reduceReview({
      ledger: emptyLedger(),
      pr: defaultPr({ headSha: "h1", eventAction: "opened" }),
      config: defaultConfig(),
      gate: defaultGate({ headSha: "h1", changeHash: diff.changeHash }),
      outcome: { findings: [], verifications: [] },
      fullDiff: diff,
      fixDiff: null,
      existingThreads: [],
    });
    expect(round1.nextLedger.first_round_completed).toBe(true);
    expect(round1.nextLedger.first_round_passed).toBe(true);
    expect(round1.nextLedger.first_round_open_important).toBe(0);

    const round2 = reduceReview({
      ledger: round1.nextLedger,
      pr: defaultPr({ headSha: "h2", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "h2",
        changeHash: diff.changeHash,
      }),
      outcome: makeOutcome([makeRawFinding()], { diff }),
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [],
    });
    expect(round2.nextLedger.first_round_completed).toBe(true);
    expect(round2.nextLedger.first_round_passed).toBe(true);
    expect(round2.nextLedger.first_round_open_important).toBe(0);
  });

  test("resetting an escalated budget preserves the original first-round metrics", () => {
    const fp = "a".repeat(64);
    const ledger = makeLedger({
      round: 3,
      status: "escalated",
      first_round_completed: true,
      first_round_passed: false,
      first_round_open_important: 1,
      findings: [
        openImportant({
          fingerprint: fp,
          first_seen_round: 1,
          last_seen_round: 3,
        }),
      ],
    });
    const reduction = reduceReview({
      ledger,
      pr: defaultPr({ headSha: "h4", eventAction: "opened" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-full",
        trigger: "command_review",
        resetBudget: true,
        headSha: "h4",
        changeHash: diff.changeHash,
      }),
      outcome: {
        findings: [],
        verifications: [
          {
            fingerprint: fp,
            verdict: "FIXED",
            evidence: "fixed now",
            remainingInstances: [],
          },
        ],
      },
      fullDiff: diff,
      fixDiff: null,
      existingThreads: [],
    });
    expect(reduction.nextLedger.round).toBe(1);
    expect(reduction.nextLedger.first_round_completed).toBe(true);
    expect(reduction.nextLedger.first_round_passed).toBe(false);
    expect(reduction.nextLedger.first_round_open_important).toBe(1);
    expect(reduction.nextLedger.fixed_total).toBe(1);
    expect(reduction.nextLedger.status).toBe("converged");
  });
});

describe("metrics rendering", () => {
  test("sticky summary includes the Metrics line", () => {
    const ledger = makeLedger({
      round: 2,
      fixed_total: 3,
      first_round_completed: true,
      first_round_passed: false,
      first_round_open_important: 1,
      totals: {
        posted_important: 4,
        suppressed_repeats: 2,
        out_of_delta_suppressed: 1,
      },
    });
    const body = formatStickyComment({
      ledger,
      round: 2,
      verdict: "fail",
      shownImportant: [],
      nits: [],
      preExistingCount: 0,
      suppressed: { repeats: 2, outOfDelta: 1 },
      headSha: "deadbeef",
    });
    expect(body).toContain("**Metrics:**");
    expect(body).toContain("round 2");
    expect(body).toContain("fixed total 3");
    expect(body).toContain("suppressed repeats 2");
    expect(body).toContain("first round: failed (1 open Important)");
  });

  test("publish step summary and review_ledger output carry the metrics", async () => {
    const fp = "a".repeat(64);
    const github = new InMemoryGitHubPort();
    const store = new MemoryStateStore();
    store.state = makeState({
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-sha",
        changeHash: diff.changeHash,
      }),
      pr: defaultPr({ eventAction: "synchronize" }),
      fixDiffIndex: diff,
      ledgerBefore: makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-change",
        fixed_total: 2,
        dismissed_total: 1,
        first_round_completed: true,
        first_round_passed: true,
        first_round_open_important: 0,
        findings: [openImportant({ fingerprint: fp })],
      }),
    });
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: JSON.stringify({
          findings: [],
          verifications: [
            {
              fingerprint: fp,
              verdict: "FIXED",
              evidence: "fixed now",
            },
          ],
        }),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    const ledger = JSON.parse(result.outputs.review_ledger) as Ledger;
    expect(ledger.fixed_total).toBe(3);
    expect(ledger.dismissed_total).toBe(1);
    expect(ledger.first_round_completed).toBe(true);
    expect(ledger.first_round_passed).toBe(true);
    expect(ledger.first_round_open_important).toBe(0);
    expect(result.summary).toContain("Metrics:");
    expect(result.summary).toContain("fixed total 3");
    expect(result.summary).toContain("first round: passed (0 open Important)");
    const sticky = github.writes.find(
      (write) => write.method === "createIssueComment",
    );
    expect(sticky?.args[1]).toContain("**Metrics:**");
    expect(sticky?.args[1]).toContain("fixed total 3");
  });
});
