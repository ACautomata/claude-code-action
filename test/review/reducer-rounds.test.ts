import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { anchorHash, computeFingerprint } from "../../src/review/fingerprint";
import { reduceReview } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import type { Ledger } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  makeLedger,
  makeOutcome,
  makeRawFinding,
  OTHER_FILE_DIFF,
  SAMPLE_DIFF,
} from "./fakes";

const fullDiff = parseUnifiedDiff(SAMPLE_DIFF);
const nextDiff = parseUnifiedDiff(OTHER_FILE_DIFF);

describe("reducer round lifecycle", () => {
  test("round increments, head and change hashes update, and a fixed finding converges", () => {
    // Round 1: full review discovers one Important finding.
    const round1 = reduceReview({
      ledger: makeLedger({ review_rules_sha: "rules-sha-1" }),
      pr: defaultPr({ headSha: "head-1", eventAction: "opened" }),
      config: defaultConfig(),
      gate: defaultGate({
        headSha: "head-1",
        changeHash: fullDiff.changeHash,
      }),
      outcome: makeOutcome([makeRawFinding()], { diff: fullDiff }),
      fullDiff,
      fixDiff: null,
      existingThreads: [],
    });
    expect(round1.nextLedger.round).toBe(1);
    expect(round1.nextLedger.last_reviewed_head_sha).toBe("head-1");
    expect(round1.nextLedger.last_reviewed_change_hash).toBe(
      fullDiff.changeHash,
    );
    expect(round1.nextLedger.review_rules_sha).toBe("rules-sha-1");
    expect(round1.nextLedger.status).toBe("active");
    const fp = round1.nextLedger.findings[0]!.fingerprint;

    // Round 2: incremental re-review says NOT_FIXED.
    const round2Input: ReduceInput = {
      ledger: round1.nextLedger,
      pr: defaultPr({ headSha: "head-2", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-2",
        changeHash: nextDiff.changeHash,
      }),
      outcome: {
        findings: [],
        verifications: [
          {
            fingerprint: fp,
            verdict: "NOT_FIXED",
            evidence: "still present",
            remainingInstances: [],
          },
        ],
      },
      fullDiff: nextDiff,
      fixDiff: nextDiff,
      existingThreads: [],
    };
    const round2 = reduceReview(round2Input);
    expect(round2.nextLedger.round).toBe(2);
    expect(round2.nextLedger.last_reviewed_head_sha).toBe("head-2");
    expect(round2.nextLedger.last_reviewed_change_hash).toBe(
      nextDiff.changeHash,
    );
    expect(round2.nextLedger.review_rules_sha).toBe("rules-sha-1");
    expect(round2.nextLedger.status).toBe("active");
    expect(round2.nextLedger.findings[0]!.fix_attempts).toBe(1);
    expect(round2.disposition).toMatchObject({
      verdict: "fail",
      round: 2,
      importantCount: 1,
    });

    // Round 3: incremental re-review says FIXED -> converged.
    const round3 = reduceReview({
      ...round2Input,
      ledger: round2.nextLedger,
      pr: defaultPr({ headSha: "head-3", eventAction: "synchronize" }),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "head-3",
        changeHash: nextDiff.changeHash,
      }),
      outcome: {
        findings: [],
        verifications: [
          {
            fingerprint: fp,
            verdict: "FIXED",
            evidence: "fixed",
            remainingInstances: [],
          },
        ],
      },
    });
    expect(round3.nextLedger.round).toBe(3);
    expect(round3.nextLedger.last_reviewed_head_sha).toBe("head-3");
    expect(round3.nextLedger.findings[0]!.status).toBe("fixed");
    expect(round3.nextLedger.status).toBe("converged");
    expect(round3.disposition).toMatchObject({
      verdict: "pass",
      round: 3,
      importantCount: 0,
    });
  });

  test("sticky ledger after an incremental round round-trips with the incremented round", () => {
    const diff = parseUnifiedDiff(SAMPLE_DIFF);
    const fp = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: ["value.foo();"],
    });
    const reduction = reduceReview({
      ledger: makeLedger({
        round: 1,
        last_reviewed_head_sha: "old-head",
        last_reviewed_change_hash: "old-hash",
        findings: [
          {
            fingerprint: fp,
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
            anchor_hash: anchorHash(["value.foo();"]),
            summary: "value.foo() dereferences maybe()",
          },
        ],
      }),
      pr: defaultPr({ headSha: "new-head", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "new-head",
        changeHash: diff.changeHash,
      }),
      outcome: {
        findings: [],
        verifications: [
          {
            fingerprint: fp,
            verdict: "NOT_FIXED",
            evidence: "still present",
            remainingInstances: [
              { file: "src/app.ts", lineStart: 2, lineEnd: 2 },
            ],
          },
        ],
      },
      fullDiff: diff,
      fixDiff: diff,
      existingThreads: [],
    });
    expect(reduction.nextLedger.round).toBe(2);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    );
    if (sticky?.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.ledger.round).toBe(2);
    expect(sticky.body).toContain("Round:** 2");
    expect(sticky.body).toContain("still present at `src/app.ts:2`");
  });

  test("a finding that reverses a previous fix is deferred as oscillation", () => {
    const oldFp = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: ["old implementation"],
    });
    const ledger: Ledger = makeLedger({
      round: 1,
      last_reviewed_head_sha: "old-head",
      last_reviewed_change_hash: "old-hash",
      findings: [
        {
          fingerprint: oldFp,
          file: "src/app.ts",
          category: "correctness",
          severity: "Important",
          status: "fixed",
          first_seen_round: 1,
          last_seen_round: 1,
          fix_attempts: 1,
          followup_replies: 0,
          line_start: 2,
          root_cause_class: "missing-null-check",
          anchor_hash: anchorHash(["old implementation"]),
          summary: "old issue",
        },
      ],
    });
    const outcome = makeOutcome(
      [
        makeRawFinding({
          file: "src/app.ts",
          line_start: 2,
          line_end: 2,
          evidence: "restore old implementation",
          oscillation_of: oldFp,
        }),
      ],
      { diff: fullDiff },
    );
    const reduction = reduceReview({
      ledger,
      pr: defaultPr({ headSha: "new-head", eventAction: "synchronize" }),
      config: defaultConfig(),
      gate: defaultGate({
        reason: "run-incremental",
        trigger: "synchronize",
        headSha: "new-head",
        changeHash: fullDiff.changeHash,
      }),
      outcome,
      fullDiff,
      fixDiff: fullDiff,
      existingThreads: [],
    });
    const oscillation = reduction.nextLedger.findings.find(
      (entry) => entry.fingerprint !== oldFp,
    );
    expect(oscillation?.status).toBe("deferred");
    expect(oscillation?.deferred_reason).toBe("oscillation");
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition.importantCount).toBe(0);
  });
});
