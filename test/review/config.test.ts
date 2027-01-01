import { describe, expect, test } from "bun:test";
import {
  buildReviewClaudeArgs,
  parseReviewConfig,
  REVIEW_ALLOWED_TOOLS,
  sanitizeUserClaudeArgs,
} from "../../src/review/config";
import { parseClaudeArgsToExtraArgs } from "../../base-action/src/parse-sdk-options";
import { parseSdkOptions } from "../../base-action/src/parse-sdk-options";
import {
  STRUCTURED_OUTPUT_JSON_SCHEMA,
  structuredOutputJsonSchemaString,
} from "../../src/review/schema";
import { prepareMcpConfig } from "../../src/mcp/install-mcp-server";
import { createMockContext } from "../mockContext";

describe("parseReviewConfig", () => {
  test("applies the documented defaults", () => {
    const result = parseReviewConfig({});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toEqual({
      mode: "observe",
      maxRounds: 3,
      maxNits: 5,
      postInline: true,
      subscriptionLabel: "claude-review:auto",
      maxTurns: 30,
      rateLimitMaxWaitSeconds: 300,
      confidenceThreshold: 0.8,
      triggerPhrase: "@claude",
      allowedBots: "",
    });
  });

  test("parses valid configured values", () => {
    const result = parseReviewConfig({
      mode: "enforce",
      maxRounds: "2",
      maxNits: "0",
      postInline: "false",
      subscriptionLabel: "review:auto",
      maxTurns: "10",
      maxBudgetUsd: "1.5",
      rateLimitMaxWaitSeconds: "120",
      triggerPhrase: "/review",
      allowedBots: "dependabot[bot]",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.mode).toBe("enforce");
    expect(result.config.maxRounds).toBe(2);
    expect(result.config.maxNits).toBe(0);
    expect(result.config.postInline).toBe(false);
    expect(result.config.subscriptionLabel).toBe("review:auto");
    expect(result.config.maxTurns).toBe(10);
    expect(result.config.maxBudgetUsd).toBe(1.5);
    expect(result.config.rateLimitMaxWaitSeconds).toBe(120);
    expect(result.config.triggerPhrase).toBe("/review");
    expect(result.config.allowedBots).toBe("dependabot[bot]");
  });

  test.each([
    ["invalid mode", { mode: "strict" }, "review_mode"],
    ["zero rounds", { maxRounds: "0" }, "review_max_rounds"],
    ["negative rounds", { maxRounds: "-1" }, "review_max_rounds"],
    ["non-numeric rounds", { maxRounds: "abc" }, "review_max_rounds"],
    ["fractional rounds", { maxRounds: "1.5" }, "review_max_rounds"],
    ["empty rounds", { maxRounds: "" }, "review_max_rounds"],
    ["negative nits", { maxNits: "-1" }, "review_max_nits"],
    ["empty nits", { maxNits: "" }, "review_max_nits"],
    ["zero turns", { maxTurns: "0" }, "review_max_turns"],
    ["empty turns", { maxTurns: "" }, "review_max_turns"],
    ["zero budget", { maxBudgetUsd: "0" }, "review_max_budget_usd"],
    ["negative budget", { maxBudgetUsd: "-2" }, "review_max_budget_usd"],
    ["non-numeric budget", { maxBudgetUsd: "lots" }, "review_max_budget_usd"],
    [
      "negative rate limit wait",
      { rateLimitMaxWaitSeconds: "-1" },
      "review_rate_limit_max_wait_seconds",
    ],
    [
      "fractional rate limit wait",
      { rateLimitMaxWaitSeconds: "1.5" },
      "review_rate_limit_max_wait_seconds",
    ],
    [
      "non-numeric rate limit wait",
      { rateLimitMaxWaitSeconds: "abc" },
      "review_rate_limit_max_wait_seconds",
    ],
    [
      "empty rate limit wait",
      { rateLimitMaxWaitSeconds: "" },
      "review_rate_limit_max_wait_seconds",
    ],
  ])("rejects %s", (_name, inputs, field) => {
    const result = parseReviewConfig(inputs);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.configError).toContain(field);
    expect(result.reviewMode).toBe("observe");
  });

  test("an empty budget means unset", () => {
    const result = parseReviewConfig({ maxBudgetUsd: "" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.maxBudgetUsd).toBeUndefined();
  });

  test("accepts 0 to disable in-job rate-limit retry", () => {
    const result = parseReviewConfig({ rateLimitMaxWaitSeconds: "0" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.rateLimitMaxWaitSeconds).toBe(0);
  });
});

describe("review claude_args", () => {
  const args = buildReviewClaudeArgs({ maxTurns: 30 });
  const extra = parseClaudeArgsToExtraArgs(args);
  const splitAccumulated = (value: string | null | undefined) =>
    (value ?? "")
      .split("\u0000")
      .join(",")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

  test("contains read-only allowed tools and no MCP or write tools", () => {
    const allowed = splitAccumulated(extra["allowedTools"]);
    expect(allowed).toEqual([...REVIEW_ALLOWED_TOOLS]);
    for (const tool of allowed) {
      expect(tool).not.toMatch(/^mcp__/);
      expect(tool).not.toMatch(/Write|Edit|WebFetch|WebSearch/);
      expect(tool).not.toBe("Bash");
    }
  });

  test("adds explicit disallowed tools, permission mode auto, schema and max-turns", () => {
    expect(args).toContain("--permission-mode auto");
    expect(extra["permission-mode"]).toBe("auto");
    expect(extra["max-turns"]).toBe("30");
    expect(extra["json-schema"]).toBe(structuredOutputJsonSchemaString());
    expect(JSON.parse(extra["json-schema"]!)).toEqual(
      STRUCTURED_OUTPUT_JSON_SCHEMA,
    );
    const disallowed = splitAccumulated(extra["disallowedTools"]);
    expect(disallowed).toEqual(
      expect.arrayContaining([
        "Write",
        "Edit",
        "WebFetch",
        "WebSearch",
        "Bash(gh:*)",
        "Bash(curl:*)",
        "mcp__github",
        "mcp__github_inline_comment",
      ]),
    );
  });

  test("adds --max-budget-usd only when configured", () => {
    expect(parseClaudeArgsToExtraArgs(args)["max-budget-usd"]).toBeUndefined();
    const withBudget = buildReviewClaudeArgs({
      maxTurns: 12,
      maxBudgetUsd: 2.5,
    });
    const budgetExtra = parseClaudeArgsToExtraArgs(withBudget);
    expect(budgetExtra["max-budget-usd"]).toBe("2.5");
    expect(budgetExtra["max-turns"]).toBe("12");
  });

  test("round-trips a schema containing quotes and backslashes", () => {
    const schema = JSON.stringify({
      $schema: "http://json-schema.org/draft-07/schema#",
      pattern: "it's a \\ backslash",
    });
    // buildReviewClaudeArgs uses the fixed schema; check the escaping helper
    // through a user flag value round trip as well.
    const escaped = schema.replace(/'/g, "'\\''");
    const quoted = `--json-schema '${escaped}' --max-turns 30`;
    const parsed = parseClaudeArgsToExtraArgs(quoted);
    expect(JSON.parse(parsed["json-schema"]!)).toEqual(JSON.parse(schema));
  });

  test("parseSdkOptions sees the read-only allowed tools and json schema", () => {
    const parsed = parseSdkOptions({ claudeArgs: args });
    expect(parsed.hasJsonSchema).toBe(true);
    expect(parsed.sdkOptions.maxTurns).toBe(30);
    expect(parsed.sdkOptions.allowedTools).toEqual([...REVIEW_ALLOWED_TOOLS]);
    expect(parsed.sdkOptions.disallowedTools).toEqual(
      expect.arrayContaining(["Write", "Bash(gh:*)", "mcp__github"]),
    );
  });

  test("strips dangerous user flags but preserves model and fallback-model", () => {
    const user = [
      "--allowedTools 'Bash(gh:*)' Read",
      "--mcp-config /tmp/mcp.json",
      "--permission-mode bypassPermissions",
      "--dangerously-skip-permissions",
      "--json-schema '{}'",
      "--max-turns 1",
      "--max-budget-usd 100",
      "--system-prompt 'evil'",
      "--append-system-prompt 'evil'",
      "--settings /tmp/settings.json",
      "--model claude-sonnet-4-6",
      "--fallback-model claude-haiku-4-6",
      "--disallowedTools 'Bash(rm:*)'",
      "--some-unknown flag",
    ].join(" ");
    const result = buildReviewClaudeArgs({
      userClaudeArgs: user,
      maxTurns: 30,
    });
    const extra = parseClaudeArgsToExtraArgs(result);
    expect(extra["model"]).toBe("claude-sonnet-4-6");
    expect(extra["fallback-model"]).toBe("claude-haiku-4-6");
    expect(extra["permission-mode"]).toBe("auto");
    expect(extra["max-turns"]).toBe("30");
    expect(extra["max-budget-usd"]).toBeUndefined();
    expect(extra["mcp-config"]).toBeUndefined();
    expect(extra["settings"]).toBeUndefined();
    expect(extra["system-prompt"]).toBeUndefined();
    expect(result).not.toContain("bypassPermissions");
    expect(result).not.toContain("--settings");
    expect(result).not.toContain("some-unknown");

    const allowed = splitAccumulated(extra["allowedTools"]);
    expect(allowed).toEqual([...REVIEW_ALLOWED_TOOLS]);
    expect(allowed).not.toContain("Bash(gh:*)");
    const disallowed = splitAccumulated(extra["disallowedTools"]);
    expect(disallowed).toContain("Bash(rm:*)");
    expect(disallowed).toContain("Bash(gh:*)");

    const sdk = parseSdkOptions({ claudeArgs: result });
    expect(sdk.sdkOptions.allowedTools).toEqual([...REVIEW_ALLOWED_TOOLS]);
  });

  test("sanitizeUserClaudeArgs reports dropped flags without printing values", () => {
    const sanitized = sanitizeUserClaudeArgs(
      "--model claude-x --mcp-config /secret/path --verbose",
    );
    expect(sanitized.droppedFlags).toEqual(["--mcp-config", "--verbose"]);
    expect(sanitized.args).toContain("--model");
    expect(sanitized.args).not.toContain("/secret/path");
  });

  test("review allowed tools install no GitHub MCP servers", async () => {
    const context = createMockContext({
      eventName: "pull_request",
      isPR: true,
      entityNumber: 7,
      inputs: { useCommitSigning: false },
    });
    const config = await prepareMcpConfig({
      githubToken: "token",
      owner: "owner",
      repo: "repo",
      branch: "main",
      baseBranch: "main",
      allowedTools: [...REVIEW_ALLOWED_TOOLS],
      mode: "agent",
      context,
    });
    expect(JSON.parse(config)).toEqual({ mcpServers: {} });
  });
});
