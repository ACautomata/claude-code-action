import { describe, expect, test } from "bun:test";
import { parseReviewConfig } from "../../src/review/config";
import { runPrepareReview } from "../../src/review/prepare-review";
import { runPublishReview } from "../../src/review/publish-review";
import { emptyLedger } from "../../src/review/ledger";
import {
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  MemoryStateStore,
} from "./fakes";

function baseEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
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
    ...overrides,
  };
}

async function runPrepareAndPublish(env: Record<string, string>) {
  const github = new InMemoryGitHubPort();
  const git = new InMemoryGitPort();
  const store = new MemoryStateStore();
  const prepare = await runPrepareReview({
    github,
    git,
    store,
    env,
    event: makeEventPayload({ action: "opened" }),
  });
  const publish = await runPublishReview({
    github,
    store,
    env: {
      REVIEW_MODE: prepare.outputs.review_mode,
      STRUCTURED_OUTPUT: "",
      REVIEW_RUN_CONCLUSION: "success",
    },
  });
  return { github, prepare, publish };
}

describe("review config validation matrix", () => {
  const invalidCases: Array<{
    name: string;
    input: Parameters<typeof parseReviewConfig>[0];
    field: string;
  }> = [
    { name: "mode strict", input: { mode: "strict" }, field: "review_mode" },
    { name: "mode empty", input: { mode: " " }, field: "review_mode" },
    {
      name: "max rounds zero",
      input: { maxRounds: "0" },
      field: "review_max_rounds",
    },
    {
      name: "max rounds negative",
      input: { maxRounds: "-1" },
      field: "review_max_rounds",
    },
    {
      name: "max rounds non-numeric",
      input: { maxRounds: "abc" },
      field: "review_max_rounds",
    },
    {
      name: "max rounds fractional",
      input: { maxRounds: "1.5" },
      field: "review_max_rounds",
    },
    {
      name: "max rounds empty",
      input: { maxRounds: "" },
      field: "review_max_rounds",
    },
    {
      name: "max nits negative",
      input: { maxNits: "-1" },
      field: "review_max_nits",
    },
    {
      name: "max nits fractional",
      input: { maxNits: "1.5" },
      field: "review_max_nits",
    },
    {
      name: "max nits non-numeric",
      input: { maxNits: "many" },
      field: "review_max_nits",
    },
    {
      name: "max turns zero",
      input: { maxTurns: "0" },
      field: "review_max_turns",
    },
    {
      name: "max turns negative",
      input: { maxTurns: "-3" },
      field: "review_max_turns",
    },
    {
      name: "max turns fractional",
      input: { maxTurns: "2.5" },
      field: "review_max_turns",
    },
    {
      name: "max budget zero",
      input: { maxBudgetUsd: "0" },
      field: "review_max_budget_usd",
    },
    {
      name: "max budget negative",
      input: { maxBudgetUsd: "-2" },
      field: "review_max_budget_usd",
    },
    {
      name: "max budget non-numeric",
      input: { maxBudgetUsd: "lots" },
      field: "review_max_budget_usd",
    },
    {
      name: "max budget infinity",
      input: { maxBudgetUsd: "Infinity" },
      field: "review_max_budget_usd",
    },
    {
      name: "rate limit wait negative",
      input: { rateLimitMaxWaitSeconds: "-1" },
      field: "review_rate_limit_max_wait_seconds",
    },
    {
      name: "rate limit wait fractional",
      input: { rateLimitMaxWaitSeconds: "1.5" },
      field: "review_rate_limit_max_wait_seconds",
    },
    {
      name: "rate limit wait non-numeric",
      input: { rateLimitMaxWaitSeconds: "wait" },
      field: "review_rate_limit_max_wait_seconds",
    },
    {
      name: "rate limit wait empty",
      input: { rateLimitMaxWaitSeconds: "" },
      field: "review_rate_limit_max_wait_seconds",
    },
  ];

  test.each(invalidCases)(
    "parseReviewConfig rejects $name and reports $field",
    ({ input, field }) => {
      const result = parseReviewConfig(input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.configError).toContain(field);
      expect(result.reviewMode).toBe("observe");
    },
  );

  test("accepts positive boundary values and trims mode case", () => {
    const result = parseReviewConfig({
      mode: "  ENFORCE ",
      maxRounds: "1",
      maxNits: "0",
      maxTurns: "1",
      maxBudgetUsd: "0.01",
      rateLimitMaxWaitSeconds: "0",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toMatchObject({
      mode: "enforce",
      maxRounds: 1,
      maxNits: 0,
      maxTurns: 1,
      maxBudgetUsd: 0.01,
      rateLimitMaxWaitSeconds: 0,
    });
  });

  test("valid enforce mode survives an unrelated config error for review_mode output", () => {
    const result = parseReviewConfig({ mode: "enforce", maxRounds: "0" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reviewMode).toBe("enforce");
    expect(result.config.mode).toBe("enforce");
    expect(result.config.maxRounds).toBe(3);
  });
});

describe("fatal config error flow", () => {
  const cases: Array<{
    name: string;
    env: Record<string, string>;
    field: string;
  }> = [
    {
      name: "review_max_rounds=0",
      env: { REVIEW_MAX_ROUNDS: "0" },
      field: "review_max_rounds",
    },
    {
      name: "review_max_rounds=1.5",
      env: { REVIEW_MAX_ROUNDS: "1.5" },
      field: "review_max_rounds",
    },
    {
      name: "review_max_nits=-1",
      env: { REVIEW_MAX_NITS: "-1" },
      field: "review_max_nits",
    },
    {
      name: "review_max_turns=0",
      env: { REVIEW_MAX_TURNS: "0" },
      field: "review_max_turns",
    },
    {
      name: "review_max_budget_usd=0",
      env: { REVIEW_MAX_BUDGET_USD: "0" },
      field: "review_max_budget_usd",
    },
    {
      name: "review_mode=strict",
      env: { REVIEW_MODE: "strict" },
      field: "review_mode",
    },
    {
      name: "review_rate_limit_max_wait_seconds=-1",
      env: { REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "-1" },
      field: "review_rate_limit_max_wait_seconds",
    },
    {
      name: "review_rate_limit_max_wait_seconds=1.5",
      env: { REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "1.5" },
      field: "review_rate_limit_max_wait_seconds",
    },
    {
      name: "review_rate_limit_max_wait_seconds=abc",
      env: { REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "abc" },
      field: "review_rate_limit_max_wait_seconds",
    },
  ];

  test.each(cases)(
    "$name is a fatal config error with zero writes and exit 1 in both modes",
    async ({ env, field }) => {
      for (const mode of ["observe", "enforce"] as const) {
        const effectiveEnv = baseEnv({ ...env });
        if (field !== "review_mode") effectiveEnv.REVIEW_MODE = mode;
        const { github, prepare, publish } =
          await runPrepareAndPublish(effectiveEnv);
        expect(prepare.outputs.should_run).toBe("false");
        expect(prepare.outputs.prompt).toBe("");
        expect(prepare.outputs.claude_args).toBe("");
        expect(prepare.outputs.review_mode).toBe(
          field === "review_mode" ? "observe" : mode,
        );
        expect(prepare.exitCode).toBe(0);
        expect(github.writes).toEqual([]);
        expect(publish.outputs.review_verdict).toBe("error");
        expect(publish.exitCode).toBe(1);
        expect(github.writes).toEqual([]);
        expect(publish.outputs.review_ledger).toBe(
          JSON.stringify(emptyLedger()),
        );
        expect(publish.summary).toContain("configuration error");
        expect(publish.summary).toContain(field);
      }
    },
  );

  test("config error does not overwrite an existing ledger", async () => {
    const github = new InMemoryGitHubPort();
    github.addStickyComment(
      "<!-- claude-review-summary:v1 -->\n## Claude Code Review\n\nsticky-body",
      42,
    );
    const git = new InMemoryGitPort();
    const store = new MemoryStateStore();
    const prepare = await runPrepareReview({
      github,
      git,
      store,
      env: baseEnv({ REVIEW_MAX_ROUNDS: "nope" }),
      event: makeEventPayload({ action: "opened" }),
    });
    expect(store.state?.gate.reason).toBe("config-error");
    expect(store.state?.gate.shouldRun).toBe(false);
    const publish = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: prepare.outputs.review_mode,
        STRUCTURED_OUTPUT: "",
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    expect(publish.outputs.review_verdict).toBe("error");
    expect(publish.exitCode).toBe(1);
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toContain("sticky-body");
  });
});
