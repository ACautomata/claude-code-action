import { describe, expect, test } from "bun:test";
import { emptyLedger } from "../../src/review/ledger";
import { runPublishReview } from "../../src/review/publish-review";
import {
  runWithProviderRateLimitRetry,
  type ProviderRateLimit,
} from "../../src/review/rate-limit";
import type { ReviewState } from "../../src/review/state";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  InMemoryGitHubPort,
  makeLedger,
  makeRawFinding,
  makeState,
  MemoryStateStore,
} from "./fakes";

const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);

const ghSecret = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
const glmSecret = `${"abcdef0123456789".repeat(2)}.${"AbCdEfGhIjKlMnOpQ"}`;
const anthropicSecret = ["sk-ant", "api03-0123456789abcdefghijkl"].join("-");

function openFinding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: "a".repeat(64),
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 2,
    fix_attempts: 1,
    followup_replies: 0,
    line_start: 3,
    root_cause_class: "missing-null-check",
    summary: "value.foo() dereferences maybe() without a null check",
    ...overrides,
  };
}

function ledgerAtRound(round: number, overrides: Partial<Ledger> = {}): Ledger {
  return makeLedger({
    round,
    status: "active",
    last_reviewed_head_sha: "head-sha",
    last_reviewed_change_hash: "change-1",
    findings: [openFinding()],
    ...overrides,
  });
}

const providerRateLimit: ProviderRateLimit = {
  provider: "open.bigmodel.cn",
  status: 429,
  reset_at: "2027-01-01T17:24:39.000Z",
  retry_after_seconds: null,
  message:
    "API Error: 429 rate_limit_error: quota exhausted; resets at 2027-01-01T17:24:39Z",
  attempts: 1,
  max_wait_seconds: 300,
};

function setup(options: {
  state: ReviewState;
  env?: Record<string, string | undefined>;
}) {
  const store = new MemoryStateStore();
  store.state = JSON.parse(JSON.stringify(options.state)) as ReviewState;
  const github = new InMemoryGitHubPort();
  const env: Record<string, string | undefined> = {
    REVIEW_MODE: options.state.config.mode,
    STRUCTURED_OUTPUT: "",
    REVIEW_RUN_CONCLUSION: "failure",
    REVIEW_PROVIDER_RATE_LIMIT: JSON.stringify(providerRateLimit),
    ...options.env,
  };
  return { store, github, env };
}

function writesNamed(github: InMemoryGitHubPort, method: string) {
  return github.writes.filter((write) => write.method === method);
}

describe("provider rate limit publish outcome", () => {
  for (const mode of ["observe", "enforce"] as const) {
    test(`long-window 429 publishes rate_limited with exit 1, zero writes and an unchanged ledger in ${mode}`, async () => {
      const ledger = ledgerAtRound(2);
      const state = makeState({
        config: defaultConfig({ mode }),
        gate: defaultGate({ reviewMode: mode }),
        ledgerBefore: ledger,
      });
      const { store, github, env } = setup({ state });
      const result = await runPublishReview({ github, store, env });

      expect(result.outputs.review_verdict).toBe("rate_limited");
      expect(result.exitCode).toBe(1);
      expect(github.writes).toEqual([]);
      expect(store.removed).toBe(true);

      // No Review Ledger, round or count mutation.
      expect(result.outputs.review_round).toBe("2");
      expect(result.outputs.review_important_count).toBe("1");
      expect(result.outputs.review_nit_count).toBe("0");
      expect(result.outputs.review_suppressed_count).toBe("0");
      expect(JSON.parse(result.outputs.review_ledger)).toEqual(ledger);
      const parsedLedger = JSON.parse(result.outputs.review_ledger) as Ledger;
      expect(parsedLedger.round).toBe(2);
      expect(parsedLedger.status).toBe("active");

      // Structured, machine-readable signal.
      const parsedRateLimit = JSON.parse(
        result.outputs.review_rate_limit,
      ) as ProviderRateLimit;
      expect(parsedRateLimit).toEqual({
        provider: "open.bigmodel.cn",
        status: 429,
        reset_at: "2027-01-01T17:24:39.000Z",
        retry_after_seconds: null,
        message: expect.stringContaining("quota exhausted"),
        attempts: 1,
        max_wait_seconds: 300,
      });

      // Summary names provider, status and reset time and is not a review result.
      expect(result.summary).toContain("`rate_limited`");
      expect(result.summary).toContain("open.bigmodel.cn");
      expect(result.summary).toContain("429");
      expect(result.summary).toContain("2027-01-01T17:24:39.000Z");
      expect(result.summary).toContain("No review comments were posted");
      expect(result.summary).not.toContain("`error`");
      expect(result.summary).not.toContain("`skipped`");
      expect(result.summary).not.toContain("`pass`");
    });
  }

  test("a rate limit at the round cap neither escalates nor consumes a round", async () => {
    const ledger = ledgerAtRound(3);
    const state = makeState({
      config: defaultConfig({ mode: "enforce", maxRounds: 3 }),
      gate: defaultGate({ reviewMode: "enforce" }),
      ledgerBefore: ledger,
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });

    expect(result.outputs.review_verdict).toBe("rate_limited");
    expect(result.exitCode).toBe(1);
    expect(github.writes).toEqual([]);
    expect(writesNamed(github, "addLabel")).toEqual([]);
    expect(writesNamed(github, "removeLabel")).toEqual([]);
    expect(writesNamed(github, "resolveReviewThread")).toEqual([]);
    const parsedLedger = JSON.parse(result.outputs.review_ledger) as Ledger;
    expect(parsedLedger.round).toBe(3);
    expect(parsedLedger.status).toBe("active");
    expect(result.summary).not.toContain("Escalation");
    expect(result.summary).not.toContain("escalated");
  });

  test("a rate limit without a parseable reset time reports reset_at null and keeps the excerpt", async () => {
    const state = makeState({ ledgerBefore: ledgerAtRound(1) });
    const { store, github, env } = setup({
      state,
      env: {
        REVIEW_PROVIDER_RATE_LIMIT: JSON.stringify({
          provider: "anthropic",
          status: 429,
          reset_at: null,
          retry_after_seconds: null,
          message: "API Error: 429 rate limit; reset at 23:24:39",
        }),
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("rate_limited");
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.outputs.review_rate_limit);
    expect(parsed.reset_at).toBeNull();
    expect(parsed.message).toContain("23:24:39");
    expect(result.summary).toContain("Reset time: unknown");
    expect(result.summary).toContain("23:24:39");
    expect(github.writes).toEqual([]);
  });

  test("secrets in the provider message are redacted in the output and summary", async () => {
    const state = makeState({ ledgerBefore: ledgerAtRound(1) });
    const { store, github, env } = setup({
      state,
      env: {
        REVIEW_PROVIDER_RATE_LIMIT: JSON.stringify({
          ...providerRateLimit,
          message: `API Error: 429 rate limit for ${ghSecret} ${glmSecret} ${anthropicSecret}`,
        }),
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("rate_limited");
    for (const text of [result.outputs.review_rate_limit, result.summary]) {
      for (const secret of [ghSecret, glmSecret, anthropicSecret]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(secret.slice(0, 12));
      }
      expect(text).toContain("[REDACTED_GITHUB_TOKEN]");
    }
  });
});

describe("review_rate_limit is empty outside rate-limited outcomes", () => {
  const validStructured = JSON.stringify({
    findings: [makeRawFinding()],
    verifications: [],
  });

  test("success path", async () => {
    const state = makeState({ ledgerBefore: emptyLedger() });
    const { store, github, env } = setup({
      state,
      env: {
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: validStructured,
        REVIEW_PROVIDER_RATE_LIMIT: undefined,
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("fail");
    expect(result.outputs.review_rate_limit).toBe("");
  });

  test("success path ignores a stale rate-limit value", async () => {
    const state = makeState({ ledgerBefore: emptyLedger() });
    const { store, github, env } = setup({
      state,
      env: {
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: validStructured,
      },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("fail");
    expect(result.outputs.review_rate_limit).toBe("");
  });

  test("skip path", async () => {
    const state = makeState({
      gate: defaultGate({ shouldRun: false, reason: "draft" }),
      ledgerBefore: ledgerAtRound(1),
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("skipped");
    expect(result.outputs.review_rate_limit).toBe("");
  });

  test("fatal configuration error path", async () => {
    const state = makeState({
      gate: defaultGate({
        shouldRun: false,
        reason: "config-error",
        error: "review_rate_limit_max_wait_seconds must be an integer >= 0",
      }),
      ledgerBefore: ledgerAtRound(1),
    });
    const { store, github, env } = setup({ state });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("error");
    expect(result.exitCode).toBe(1);
    expect(result.outputs.review_rate_limit).toBe("");
  });

  test("generic error path", async () => {
    const state = makeState({ ledgerBefore: ledgerAtRound(1) });
    const { store, github, env } = setup({
      state,
      env: { REVIEW_PROVIDER_RATE_LIMIT: undefined },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("error");
    expect(result.exitCode).toBe(1);
    expect(result.outputs.review_rate_limit).toBe("");
    expect(result.summary).toContain("did not succeed");
  });

  test("malformed rate-limit payload falls back to the generic error path", async () => {
    const state = makeState({ ledgerBefore: ledgerAtRound(1) });
    const { store, github, env } = setup({
      state,
      env: { REVIEW_PROVIDER_RATE_LIMIT: "{not json" },
    });
    const result = await runPublishReview({ github, store, env });
    expect(result.outputs.review_verdict).toBe("error");
    expect(result.exitCode).toBe(1);
    expect(result.outputs.review_rate_limit).toBe("");
    expect(github.writes).toEqual([]);
  });
});

describe("short-window retry produces a normal review outcome with one set of writes", () => {
  test("retries a Retry-After window, succeeds, and publishes once", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const retry = await runWithProviderRateLimitRetry({
      run: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error(
            'API Error: 429 {"error":{"type":"rate_limit_error"}} Retry-After: 2',
          );
        }
        return JSON.stringify({
          findings: [makeRawFinding()],
          verifications: [],
        });
      },
      provider: "anthropic",
      maxWaitSeconds: 300,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    expect(retry.kind).toBe("success");
    if (retry.kind !== "success") return;
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([2000]);

    const state = makeState({ ledgerBefore: emptyLedger() });
    const store = new MemoryStateStore();
    store.state = JSON.parse(JSON.stringify(state)) as ReviewState;
    const github = new InMemoryGitHubPort();
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: retry.value,
        REVIEW_PROVIDER_RATE_LIMIT: "",
      },
    });
    expect(result.outputs.review_verdict).toBe("fail");
    expect(result.exitCode).toBe(0);
    expect(result.outputs.review_round).toBe("1");
    expect(result.outputs.review_rate_limit).toBe("");
    expect(writesNamed(github, "createPullRequestReview")).toHaveLength(1);
    expect(writesNamed(github, "createIssueComment")).toHaveLength(1);
    expect(writesNamed(github, "updateIssueComment")).toHaveLength(0);
  });
});
