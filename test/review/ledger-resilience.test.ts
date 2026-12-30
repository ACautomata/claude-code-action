import { describe, expect, test } from "bun:test";
import { STICKY_MARKER } from "../../src/review/formatter";
import {
  decodeLedgerMarker,
  emptyLedger,
  encodeLedgerMarker,
  parseLedgerFromComment,
} from "../../src/review/ledger";
import { runPrepareReview } from "../../src/review/prepare-review";
import {
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

describe("Review Ledger parsing resilience", () => {
  test("missing marker degrades to an empty ledger without a rebuild warning", () => {
    for (const body of [
      "",
      "just a comment",
      `${STICKY_MARKER}\nno ledger here`,
    ]) {
      const parsed = parseLedgerFromComment(body);
      expect(parsed.ledger).toEqual(emptyLedger());
      expect(parsed.rebuilt).toBe(false);
      expect(parsed.found).toBe(false);
      expect(parsed.warning).toBeUndefined();
    }
  });

  test("malformed, truncated, or non-base64 markers rebuild an empty ledger safely", () => {
    const damaged = [
      "<!-- claude-review-ledger:v1:!!!not-base64!!! -->",
      "<!-- claude-review-ledger:v1:abc", // truncated, no closing tag
      "<!-- claude-review-ledger:v1: -->",
      "<!-- claude-review-ledger:v0:eyJ2ZXJzaW9uIjowfQ -->",
      "<!-- claude-review-ledger:v2:eyJ2ZXJzaW9uIjoyfQ -->",
    ];
    for (const marker of damaged) {
      const parsed = parseLedgerFromComment(marker);
      expect(parsed.ledger).toEqual(emptyLedger());
      expect(parsed.rebuilt).toBe(true);
      expect(parsed.warning).toBeDefined();
      expect(parsed.found).toBe(true);
    }
  });

  test("schema-invalid payloads (missing or extra fields) rebuild safely", () => {
    const payloads = [
      JSON.stringify({ version: 1 }),
      JSON.stringify({ ...emptyLedger(), extra: true }),
      JSON.stringify({
        ...emptyLedger(),
        round: -1,
      }),
      JSON.stringify({
        ...emptyLedger(),
        findings: [
          {
            fingerprint: "not-a-hash",
            file: "src/app.ts",
            category: "correctness",
            severity: "Important",
            status: "open",
            first_seen_round: 1,
            last_seen_round: 1,
            fix_attempts: 0,
            followup_replies: 0,
          },
        ],
      }),
    ];
    for (const payload of payloads) {
      const encoded = Buffer.from(payload, "utf8").toString("base64url");
      const parsed = parseLedgerFromComment(
        `<!-- claude-review-ledger:v1:${encoded} -->`,
      );
      expect(parsed.ledger).toEqual(emptyLedger());
      expect(parsed.rebuilt).toBe(true);
      expect(parsed.warning).toBeDefined();
    }
  });

  test("a damaged last marker wins over an earlier valid marker", () => {
    const valid = encodeLedgerMarker({ ...emptyLedger(), round: 2 });
    const body = `${valid}\n<!-- claude-review-ledger:v1:!!! -->`;
    const decoded = decodeLedgerMarker(body);
    expect(decoded.ledger).toBeNull();
    expect(decoded.warning).toBeDefined();
    const parsed = parseLedgerFromComment(body);
    expect(parsed.ledger).toEqual(emptyLedger());
    expect(parsed.rebuilt).toBe(true);
  });

  test("valid marker survives surrounding prose and picks the last valid marker", () => {
    const first = encodeLedgerMarker({ ...emptyLedger(), round: 1 });
    const second = encodeLedgerMarker({ ...emptyLedger(), round: 3 });
    const parsed = parseLedgerFromComment(
      `${STICKY_MARKER}\nprose\n${first}\nmore\n${second}\n`,
    );
    expect(parsed.rebuilt).toBe(false);
    expect(parsed.found).toBe(true);
    expect(parsed.ledger.round).toBe(3);
  });
});

describe("prepare flow with damaged or missing ledger", () => {
  function env(): Record<string, string> {
    return {
      GITHUB_REPOSITORY: "owner/repo",
      REVIEW_MODE: "observe",
      REVIEW_MAX_ROUNDS: "3",
      REVIEW_MAX_NITS: "5",
      REVIEW_POST_INLINE: "true",
      REVIEW_SUBSCRIPTION_LABEL: "claude-review:auto",
      REVIEW_MAX_TURNS: "30",
      REVIEW_MAX_BUDGET_USD: "",
      TRIGGER_PHRASE: "@claude",
      ALLOWED_BOTS: "",
      ALLOW_FORK_PRS: "false",
      USER_CLAUDE_ARGS: "",
    };
  }

  test("a damaged sticky marker falls back to a full round-1 review without crashing", async () => {
    const github = new InMemoryGitHubPort();
    github.addStickyComment(
      `${STICKY_MARKER}\n## Claude Code Review\n\n<!-- claude-review-ledger:v1:!!! -->`,
    );
    const store = new MemoryStateStore();
    const result = await runPrepareReview({
      github,
      git: new InMemoryGitPort({ diffText: SAMPLE_DIFF }),
      store,
      env: env(),
      event: makeEventPayload(),
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.should_run).toBe("true");
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(store.state?.ledgerBefore).toEqual(emptyLedger());
    expect(store.state?.gate.reason).toBe("run-full");
    expect(result.outputs.prompt).toContain("Round 1: full PR review");
    expect(result.outputs.prompt).not.toContain("Stage A");
    expect(github.writes).toEqual([]);
  });

  test("a sticky comment without a ledger marker also starts a full review", async () => {
    const github = new InMemoryGitHubPort();
    github.addStickyComment(
      `${STICKY_MARKER}\n## Claude Code Review\n\nno ledger`,
    );
    const store = new MemoryStateStore();
    const result = await runPrepareReview({
      github,
      git: new InMemoryGitPort({ diffText: SAMPLE_DIFF }),
      store,
      env: env(),
      event: makeEventPayload(),
    });
    expect(result.outputs.should_run).toBe("true");
    expect(store.state?.ledgerBefore).toEqual(emptyLedger());
    expect(result.outputs.prompt).toContain("Round 1: full PR review");
  });
});
