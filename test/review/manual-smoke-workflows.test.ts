import { describe, expect, test } from "bun:test";
import { YAML } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");

function parseWorkflow(relativePath: string): Record<string, any> {
  return YAML.parse(readFileSync(join(root, relativePath), "utf8")) as Record<
    string,
    any
  >;
}

function findStep(
  steps: Array<Record<string, any>>,
  name: string,
): Record<string, any> {
  const step = steps.find((entry) => entry.name === name);
  if (!step) throw new Error(`missing step ${name}`);
  return step;
}

describe("manual PR review and review:true smoke workflows", () => {
  test("claude-review.yml keeps pull_request behavior and guards workflow_dispatch", () => {
    const text = readFileSync(
      join(root, ".github/workflows/claude-review.yml"),
      "utf8",
    );
    const workflow = YAML.parse(text) as Record<string, any>;
    expect(workflow.on.pull_request).toEqual({ types: ["opened"] });
    expect(workflow.on.workflow_dispatch.inputs.confirm_test_pr).toMatchObject({
      required: true,
      type: "boolean",
      default: false,
    });
    expect(workflow.on.workflow_dispatch.inputs.pr_number.required).toBe(true);

    const job = workflow.jobs.review;
    expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
    expect(job.permissions).toEqual({
      contents: "read",
      "pull-requests": "write",
    });
    expect(job.if).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    // Temporary GLM compatibility: client-side auto-mode classifier via
    // CLAUDE_CODE_AUTO_MODE_MODEL while keeping explicit --permission-mode auto.
    expect(String(job.env.CLAUDE_CODE_AUTO_MODE_SERVER)).toBe("0");
    expect(job.env.CLAUDE_CODE_AUTO_MODE_MODEL).toBe("glm-5.3-flash[1m]");
    expect(text).toContain("2027-02-16");

    const preflight = findStep(
      job.steps,
      "Validate manual dispatch target and secrets",
    );
    expect(preflight.if).toBe("github.event_name == 'workflow_dispatch'");
    for (const check of [
      "confirm_test_pr=true",
      "ANTHROPIC_API_KEY_CHECK",
      "ANTHROPIC_BASE_URL_CHECK",
      "head.repo.full_name",
    ]) {
      expect(preflight.run).toContain(check);
    }
    expect(preflight.run).toContain("::error::");
    expect(preflight.run).toContain("exit 1");

    const checkoutStep = findStep(job.steps, "Checkout repository");
    expect(checkoutStep.uses).toBe(
      "actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd",
    );
    expect(checkoutStep.with).toMatchObject({
      "fetch-depth": 1,
      "persist-credentials": false,
    });

    const claudeStep = findStep(job.steps, "PR Review with Progress Tracking");
    expect(claudeStep.uses).toBe("anthropics/claude-code-action@v1");
    expect(claudeStep.with.prompt).toContain(
      "${{ github.event.pull_request.number || inputs.pr_number }}",
    );
    expect(claudeStep.with.claude_args).toContain("--permission-mode auto");
    expect(claudeStep.with.claude_args).toContain(
      "mcp__github_inline_comment__create_inline_comment",
    );
    expect(claudeStep.with.claude_args).not.toContain(
      "--dangerously-skip-permissions",
    );
    expect(claudeStep.with.claude_args).not.toContain("bypassPermissions");
    expect(claudeStep.with.claude_args).not.toContain("acceptEdits");
  });

  test("review-smoke.yml is manual-only, hardened, and asserts real review output", () => {
    const smokePath = join(root, ".github/workflows/review-smoke.yml");
    const smokeText = readFileSync(smokePath, "utf8");
    const workflow = parseWorkflow(".github/workflows/review-smoke.yml");
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    const inputs = workflow.on.workflow_dispatch.inputs;
    expect(inputs.pr_number.required).toBe(true);
    expect(inputs.expected_head_sha).toMatchObject({
      required: true,
      type: "string",
    });
    expect(inputs.pr_number.description).toContain("trusted dedicated test PR");
    expect(inputs.pr_number.description).toContain(
      "head code runs with secrets",
    );
    expect(inputs.confirm_test_pr.description).toContain(
      "trusted dedicated test PR",
    );
    expect(inputs.confirm_test_pr.description).toContain("ANTHROPIC_API_KEY");
    expect(inputs.confirm_test_pr).toMatchObject({
      required: true,
      type: "boolean",
      default: false,
    });
    expect(inputs.review_mode.default).toBe("observe");

    const job = workflow.jobs["review-smoke"];
    expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
    expect(job["timeout-minutes"]).toBe(90);
    expect(job.permissions).toEqual({
      contents: "read",
      "pull-requests": "write",
      issues: "write",
    });
    expect(job.if).toBeUndefined();
    expect(job.env.ANTHROPIC_BASE_URL).toBe("${{ vars.ANTHROPIC_BASE_URL }}");
    expect(job.env.ANTHROPIC_AUTH_TOKEN).toBe(
      "${{ secrets.ANTHROPIC_API_KEY }}",
    );
    expect(JSON.stringify(job)).not.toContain("anthropic_federation_rule_id");

    const preflight = findStep(
      job.steps,
      "Validate dispatch, secrets, and target PR; write event payload",
    );
    for (const check of [
      "confirm_test_pr=true",
      "ANTHROPIC_API_KEY_CHECK",
      "ANTHROPIC_BASE_URL_CHECK",
      "head.repo.full_name",
      "draft",
      "review-smoke-event.json",
    ]) {
      expect(preflight.run).toContain(check);
    }
    expect(preflight.run).toContain("trusted dedicated test PR");

    const headerComment = smokeText.slice(
      0,
      smokeText.indexOf("name: Review Smoke"),
    );
    expect(headerComment).toContain("trusted");
    expect(headerComment).toContain("expected_head_sha");
    expect(headerComment).not.toContain("ref: refs/pull/");
    expect(headerComment).toContain("ANTHROPIC_API_KEY");

    const checkoutStep = findStep(job.steps, "Checkout pull request head");
    expect(checkoutStep.with.ref).toBe("${{ inputs.expected_head_sha }}");
    const verifyCheckoutStep = findStep(
      job.steps,
      "Verify checkout matches expected head SHA",
    );
    expect(verifyCheckoutStep.run).toContain("git rev-parse HEAD");
    expect(verifyCheckoutStep.run).not.toContain("${{");

    const reviewStep = findStep(
      job.steps,
      "Claude Code Review (root action.yml review:true)",
    );
    expect(reviewStep.uses).toBe("./");
    expect(String(reviewStep.with.review)).toBe("true");
    expect(reviewStep.env.GITHUB_EVENT_NAME).toBe("issue_comment");
    expect(reviewStep.env.GITHUB_EVENT_PATH).toContain(
      "review-smoke-event.json",
    );
    expect(reviewStep.with.claude_args).toContain("--permission-mode auto");
    expect(reviewStep.with.claude_args).toContain("--disallowedTools");
    expect(reviewStep.with.claude_args).toContain('--model "claude-opus-4-7"');

    const assertStep = findStep(
      job.steps,
      "Assert review completed and published",
    );
    expect(assertStep.if).toBe("always()");
    expect(assertStep.env.VERDICT).toBe(
      "${{ steps.review.outputs.review_verdict || 'error' }}",
    );
    expect(assertStep.run).toContain("pass|fail|escalated)");
    expect(assertStep.run).toContain("skipped)");
    expect(assertStep.run).toContain("exit 1");
  });

  test("review-smoke.yml job env matches claude-review.yml client classifier and model config with a single source", () => {
    const review = parseWorkflow(".github/workflows/claude-review.yml");
    const smoke = parseWorkflow(".github/workflows/review-smoke.yml");
    const reviewText = readFileSync(
      join(root, ".github/workflows/claude-review.yml"),
      "utf8",
    );
    const smokeText = readFileSync(
      join(root, ".github/workflows/review-smoke.yml"),
      "utf8",
    );
    const reviewEnv = review.jobs.review.env as Record<string, unknown>;
    const smokeEnv = smoke.jobs["review-smoke"].env as Record<string, unknown>;

    const classifierKeys = [
      "CLAUDE_CODE_AUTO_MODE_SERVER",
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      "CLAUDE_CODE_AUTO_MODE_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
      "API_TIMEOUT_MS",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    ];
    for (const key of classifierKeys) {
      expect(smokeEnv[key], `smoke job env ${key}`).toBe(reviewEnv[key]);
    }
    expect(String(smokeEnv.CLAUDE_CODE_AUTO_MODE_SERVER)).toBe("0");
    expect(smokeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("512000");
    expect(smokeEnv.CLAUDE_CODE_AUTO_MODE_MODEL).toBe("glm-5.3-flash[1m]");
    expect(smokeEnv.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("glm-5.4[1m]");
    for (const key of [
      "CLAUDE_CODE_AUTO_MODE_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    ]) {
      expect(String(smokeEnv[key])).not.toContain("vars.");
    }

    expect(reviewText).toContain("2027-02-16");
    expect(smokeText).toContain("2027-02-16");
    expect(smokeText).toContain(
      "https://github.com/ACautomata/claude-code-action/issues/38",
    );

    // Single source: values live only in job env (inherited by composite run
    // steps), never duplicated in step env, settings, or claude_args where empty
    // overrides could clobber them.
    const reviewStep = findStep(
      smoke.jobs["review-smoke"].steps,
      "Claude Code Review (root action.yml review:true)",
    );
    expect(reviewStep.with.settings).toBeUndefined();
    for (const key of classifierKeys) {
      expect(reviewStep.env?.[key]).toBeUndefined();
      expect(String(reviewStep.with.claude_args)).not.toContain(key);
    }

    // Root action.yml's composite run step only shadows keys it lists in env;
    // these four are not listed there, so job env reaches Claude unshadowed.
    const actionYml = readFileSync(join(root, "action.yml"), "utf8");
    for (const key of [
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_AUTO_MODE_MODEL",
      "CLAUDE_CODE_AUTO_MODE_SERVER",
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    ]) {
      expect(actionYml).not.toContain(`${key}:`);
    }
  });

  test("CLAUDE.md points to the review contract and its three coupled files", () => {
    const claudeMd = readFileSync(join(root, "CLAUDE.md"), "utf8");
    for (const target of [
      "docs/code-review.md",
      "action.yml",
      "src/review/verdict.ts",
      "src/review/publish-review.ts",
    ]) {
      expect(claudeMd).toContain(target);
    }
  });

  test("CLAUDE.md review pointer states accurate exit semantics with short lines", () => {
    const claudeMd = readFileSync(join(root, "CLAUDE.md"), "utf8");
    const lines = claudeMd.split("\n");
    const start = lines.findIndex((line) =>
      line.startsWith("**Automated PR review (`review: true`)**"),
    );
    expect(start).toBeGreaterThanOrEqual(0);
    const paragraphLines: string[] = [];
    for (let i = start; i < lines.length && lines[i]!.trim() !== ""; i++) {
      paragraphLines.push(lines[i]!);
    }
    const paragraph = paragraphLines.join("\n");
    expect(paragraph).toContain("docs/code-review.md");
    expect(paragraph).not.toContain("swallows runtime errors");
    expect(paragraph).toContain("exit 1 in both modes");
    expect(paragraph).toContain("findings do not block in `observe`");
    expect(paragraph).toContain("pull_request: opened");
    expect(paragraph).toContain("Manual runs of both workflows");
    expect(paragraph).not.toContain("both `workflow_dispatch` only");
    for (const line of paragraphLines) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });
});
