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
  });

  test("review-smoke.yml is manual-only, hardened, and asserts real review output", () => {
    const workflow = parseWorkflow(".github/workflows/review-smoke.yml");
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    const inputs = workflow.on.workflow_dispatch.inputs;
    expect(inputs.pr_number.required).toBe(true);
    expect(inputs.confirm_test_pr).toMatchObject({
      required: true,
      type: "boolean",
      default: false,
    });
    expect(inputs.review_mode.default).toBe("observe");

    const job = workflow.jobs["review-smoke"];
    expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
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
    for (const line of paragraphLines) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });
});
