import { describe, expect, test } from "bun:test";
import { parseLedgerFromComment } from "../../src/review/ledger";
import { runPublishReview } from "../../src/review/publish-review";
import type { ReviewState } from "../../src/review/state";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  InMemoryGitHubPort,
  makeLedger,
  makeRawFinding,
  makeState,
  makeStickyBody,
  MemoryStateStore,
} from "./fakes";

const OPEN_FP = "a".repeat(64);

function openFinding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: OPEN_FP,
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
    summary: "null check missing",
    ...overrides,
  };
}

function prSnapshot(overrides: { headSha?: string; labels?: string[] } = {}) {
  return {
    number: 7,
    headSha: overrides.headSha ?? "head-sha",
    baseRef: "main",
    baseSha: "base-sha",
    title: "Add feature",
    body: "Implements the thing.",
    isDraft: false,
    authorLogin: "alice",
    authorType: "User" as const,
    headRepoIsFork: false,
    labels: overrides.labels ?? ["claude-review:auto"],
  };
}

function structured(): string {
  return JSON.stringify({
    findings: [makeRawFinding()],
    verifications: [],
  });
}

function makeGithub(
  options: {
    headSha?: string;
    stickyLedger?: Ledger;
    labels?: string[];
  } = {},
): InMemoryGitHubPort {
  const github = new InMemoryGitHubPort({
    pr: prSnapshot({
      headSha: options.headSha ?? "head-sha",
      labels: options.labels ?? ["claude-review:auto"],
    }),
  });
  if (options.stickyLedger) {
    github.addStickyComment(makeStickyBody(options.stickyLedger), 42);
  }
  return github;
}

async function publish(
  state: ReviewState,
  github: InMemoryGitHubPort,
  envOverrides: Record<string, string> = {},
) {
  const store = new MemoryStateStore();
  store.state = JSON.parse(JSON.stringify(state)) as ReviewState;
  const result = await runPublishReview({
    github,
    store,
    env: {
      REVIEW_MODE: state.config.mode,
      STRUCTURED_OUTPUT: structured(),
      REVIEW_RUN_CONCLUSION: "success",
      ...envOverrides,
    },
  });
  return { store, result };
}

describe("stale head expiration", () => {
  test("moved head discards the review, writes nothing and keeps the old ledger", async () => {
    const ledger = makeLedger({
      round: 2,
      status: "active",
      last_reviewed_head_sha: "head-sha",
      last_reviewed_change_hash: "change-2",
      findings: [openFinding()],
    });
    const state = makeState({
      ledgerBefore: ledger,
      pr: defaultPr({ headSha: "head-sha" }),
    });
    const github = makeGithub({ headSha: "moved-sha", stickyLedger: ledger });
    const before = github.comments[0]!.body;
    const { result } = await publish(state, github, {
      STRUCTURED_OUTPUT: structured(),
    });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.outputs.review_ledger).toBe(JSON.stringify(ledger));
    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain(
      "Review expired: head moved from head-sha to moved-sha",
    );
    expect(github.writeMethods()).toEqual([]);
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(before);
  });

  test("stale head is skipped with exit 0 in enforce mode as well", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "head-sha",
      findings: [openFinding()],
    });
    const state = makeState({
      config: defaultConfig({ mode: "enforce" }),
      ledgerBefore: ledger,
      pr: defaultPr({ headSha: "head-sha" }),
    });
    const github = makeGithub({ headSha: "moved-sha", stickyLedger: ledger });
    const { result } = await publish(state, github);
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
  });

  test("stale head blocks command-stop label and ledger writes", async () => {
    const ledger = makeLedger({
      round: 2,
      status: "active",
      last_reviewed_head_sha: "head-sha",
      findings: [openFinding()],
    });
    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "command-stop",
        trigger: "command_stop",
        command: { kind: "stop" },
        removeSubscriptionLabel: true,
        headSha: "head-sha",
      }),
      pr: defaultPr({ headSha: "head-sha", labels: ["claude-review:auto"] }),
      ledgerBefore: ledger,
    });
    const github = makeGithub({ headSha: "moved-sha", stickyLedger: ledger });
    const before = github.comments[0]!.body;
    const { result } = await publish(state, github);
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("Review expired");
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(before);
    expect(parseLedgerFromComment(before).ledger.status).toBe("active");
  });

  test("stale head blocks the @claude review always add-label side effect", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "head-sha",
    });
    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "same-head",
        trigger: "command_always",
        command: { kind: "always" },
        addSubscriptionLabel: true,
        headSha: "head-sha",
      }),
      pr: defaultPr({ headSha: "head-sha" }),
      ledgerBefore: ledger,
    });
    const github = makeGithub({ headSha: "moved-sha", stickyLedger: ledger });
    const { result } = await publish(state, github);
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("stale head blocks an escalation-only side effect", async () => {
    const ledger = makeLedger({
      round: 3,
      status: "active",
      last_reviewed_head_sha: "head-sha",
      findings: [openFinding()],
    });
    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "escalated",
        trigger: "synchronize",
        escalationOnly: true,
        removeSubscriptionLabel: true,
        headSha: "head-sha",
      }),
      pr: defaultPr({ headSha: "head-sha", labels: ["claude-review:auto"] }),
      ledgerBefore: ledger,
    });
    const github = makeGithub({ headSha: "moved-sha", stickyLedger: ledger });
    const { result } = await publish(state, github);
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.exitCode).toBe(0);
    expect(github.writes).toEqual([]);
  });
});

describe("concurrent sticky ledger changes", () => {
  test("a concurrently advanced round is treated as stale with zero writes", async () => {
    const ledger = makeLedger({
      round: 2,
      status: "active",
      last_reviewed_head_sha: "head-sha",
    });
    const state = makeState({ ledgerBefore: ledger });
    const changed = makeLedger({
      round: 3,
      status: "active",
      last_reviewed_head_sha: "head-sha",
    });
    const github = makeGithub({ stickyLedger: changed });
    const before = github.comments[0]!.body;
    const { result } = await publish(state, github);
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.outputs.review_ledger).toBe(JSON.stringify(ledger));
    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain(
      "sticky Review Ledger changed concurrently",
    );
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(before);
  });

  test("a concurrently changed head or status is treated as stale", async () => {
    const cases: Array<{ name: string; changed: Ledger }> = [
      {
        name: "head",
        changed: makeLedger({
          round: 2,
          status: "active",
          last_reviewed_head_sha: "other-head",
        }),
      },
      {
        name: "status",
        changed: makeLedger({
          round: 2,
          status: "unsubscribed",
          last_reviewed_head_sha: "head-sha",
        }),
      },
    ];
    for (const { changed } of cases) {
      const ledger = makeLedger({
        round: 2,
        status: "active",
        last_reviewed_head_sha: "head-sha",
      });
      const state = makeState({ ledgerBefore: ledger });
      const github = makeGithub({ stickyLedger: changed });
      const { result } = await publish(state, github);
      expect(result.outputs.review_verdict).toBe("skipped");
      expect(github.writes).toEqual([]);
      expect(result.summary).toContain(
        "sticky Review Ledger changed concurrently",
      );
    }
  });

  test("an unsupported ledger marker version is treated as stale", async () => {
    for (const ledger of [
      makeLedger({
        round: 1,
        status: "active",
        last_reviewed_head_sha: "head-sha",
      }),
      makeLedger(),
    ]) {
      const state = makeState({ ledgerBefore: ledger });
      const github = makeGithub();
      github.addStickyComment(
        `<!-- claude-review-summary:v1 -->\n## Claude Code Review\n\n<!-- claude-review-ledger:v2:AAAA -->`,
        42,
      );
      const { result } = await publish(state, github);
      expect(result.outputs.review_verdict).toBe("skipped");
      expect(result.summary).toContain(
        "sticky Review Ledger changed concurrently",
      );
      expect(github.writes).toEqual([]);
    }
  });

  test("a concurrent sticky change blocks stop and escalation side effects", async () => {
    const ledger = makeLedger({
      round: 2,
      status: "active",
      last_reviewed_head_sha: "head-sha",
      findings: [openFinding()],
    });
    const changed = makeLedger({
      round: 3,
      status: "active",
      last_reviewed_head_sha: "head-sha",
    });
    const gates = [
      defaultGate({
        shouldRun: false,
        reason: "command-stop",
        trigger: "command_stop",
        command: { kind: "stop" },
        removeSubscriptionLabel: true,
        headSha: "head-sha",
      }),
      defaultGate({
        shouldRun: false,
        reason: "escalated",
        trigger: "synchronize",
        escalationOnly: true,
        removeSubscriptionLabel: true,
        headSha: "head-sha",
      }),
    ];
    for (const gate of gates) {
      const state = makeState({
        gate,
        pr: defaultPr({ headSha: "head-sha", labels: ["claude-review:auto"] }),
        ledgerBefore: ledger,
      });
      const github = makeGithub({ stickyLedger: changed });
      const { result } = await publish(state, github);
      expect(result.outputs.review_verdict).toBe("skipped");
      expect(github.writes).toEqual([]);
      expect(result.summary).toContain(
        "sticky Review Ledger changed concurrently",
      );
    }
  });
});
