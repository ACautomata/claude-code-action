import { describe, expect, test } from "bun:test";
import { YAML } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");

type Metadata = {
  inputs: Record<string, { default?: string }>;
  outputs: Record<string, { description?: string; value?: string }>;
};

type Workflow = {
  on?: Record<string, any>;
  concurrency?: Record<string, any> | string;
  jobs?: Record<string, any>;
};

function read(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function parseYaml(relativePath: string): any {
  return YAML.parse(read(relativePath));
}

function workflowSteps(workflow: Workflow): Array<Record<string, any>> {
  return Object.values(workflow.jobs ?? {}).flatMap((job: any) =>
    Array.isArray(job?.steps) ? job.steps : [],
  );
}

function reviewActionStep(workflow: Workflow): Record<string, any> | undefined {
  return workflowSteps(workflow).find(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("ACautomata/claude-code-action@v2"),
  );
}

function jobPermissions(workflow: Workflow): Record<string, string> {
  const jobs = Object.values(workflow.jobs ?? {});
  const job = jobs[0] as { permissions?: Record<string, string> } | undefined;
  const permissions = job?.permissions ?? {};
  return Object.fromEntries(
    Object.entries(permissions).map(([key, value]) => [key, String(value)]),
  );
}

function docsRow(label: string, docs: string): string | undefined {
  return docs.split("\n").find((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    return cells.length > 2 && cells[1] === `\`${label}\``;
  });
}

const metadata = parseYaml("action.yml") as Metadata;
const docs = read("docs/code-review.md");

describe("automated code review docs contract", () => {
  test("documents all nine review inputs with their action.yml defaults", () => {
    const inputs = Object.entries(metadata.inputs).filter(
      ([name]) => name === "review" || name.startsWith("review_"),
    );
    expect(inputs).toHaveLength(9);
    for (const [name, input] of inputs) {
      const row = docsRow(name, docs);
      expect(row, `missing docs table row for ${name}`).toBeDefined();
      const defaultValue = input.default ?? "";
      const expected = defaultValue === "" ? '`""`' : `\`${defaultValue}\``;
      expect(row).toContain(expected);
    }
  });

  test("documents all seven review outputs", () => {
    const outputs = Object.entries(metadata.outputs).filter(
      ([name]) => name === "review" || name.startsWith("review_"),
    );
    expect(outputs).toHaveLength(7);
    for (const [name] of outputs) {
      const row = docsRow(name, docs);
      expect(row, `missing docs table row for ${name}`).toBeDefined();
    }
  });

  test("describes commands, ledger markers, REVIEW.md and branch protection", () => {
    for (const required of [
      "@claude review",
      "@claude review always",
      "@claude review stop",
      "claude-review-summary:v1",
      "claude-review-ledger:v1",
      "claude-review-finding:v1",
      "What Important means here",
      "Cap the nits",
      "Do not report",
      "Always check",
      "step back and reconsider the approach",
      "退一步重新考虑整体方案 / 转人工 review",
      "Require conversation resolution before merging",
      "review_post_inline: false",
      "examples/REVIEW.md",
      "examples/code-review.yml",
      "examples/code-review-commands.yml",
    ]) {
      expect(docs).toContain(required);
    }
  });

  test("pull_request example is copy-paste ready", () => {
    const workflow = parseYaml("examples/code-review.yml") as Workflow;
    expect(workflow.on?.pull_request?.types).toEqual([
      "opened",
      "ready_for_review",
      "reopened",
      "synchronize",
    ]);
    const step = reviewActionStep(workflow);
    expect(step).toBeDefined();
    expect(String(step!.with?.review)).toBe("true");
    expect(String(step!.with?.claude_args)).toContain("--permission-mode auto");
    expect(String(step!.with?.claude_args)).not.toContain("mcp__github");
    expect(workflow.concurrency).toEqual({
      group: "claude-review-${{ github.event.pull_request.number }}",
      "cancel-in-progress": false,
    });
    expect(jobPermissions(workflow)).toMatchObject({
      contents: "read",
      "pull-requests": "write",
      issues: "write",
      "id-token": "write",
    });
  });

  test("issue_comment command example is copy-paste ready", () => {
    const workflow = parseYaml("examples/code-review-commands.yml") as Workflow;
    expect(workflow.on?.issue_comment?.types).toEqual(["created"]);
    const step = reviewActionStep(workflow);
    expect(step).toBeDefined();
    expect(String(step!.with?.review)).toBe("true");
    expect(String(step!.with?.claude_args)).toContain("--permission-mode auto");
    expect(jobPermissions(workflow)).toMatchObject({
      contents: "read",
      "pull-requests": "write",
      issues: "write",
      "id-token": "write",
    });
  });

  test("review_ledger description matches the skip and no-ledger behavior", () => {
    const description = metadata.outputs.review_ledger?.description ?? "";
    expect(description).toContain("empty ledger");
    expect(description).toContain("preserved");
  });

  test("documents runtime error exit 1 in both modes and gate decision logs", () => {
    const errorRow = docsRow("error", docs);
    expect(errorRow).toBeDefined();
    const cells = errorRow!.split("|").map((cell) => cell.trim());
    expect(cells[3]).toBe("`1`");
    expect(cells[4]).toBe("`1`");
    expect(docs).not.toContain("exit `0` in `observe`, `1` in `enforce`");
    expect(docs).not.toContain(
      "only a fatal configuration error fails in `observe`",
    );
    expect(docs).toContain("Review gate decision:");
  });

  test("documents the rate_limited verdict and review_rate_limit output", () => {
    const row = docsRow("rate_limited", docs);
    expect(row).toBeDefined();
    const cells = row!.split("|").map((cell) => cell.trim());
    expect(cells[3]).toBe("`1`");
    expect(cells[4]).toBe("`1`");
    expect(docs).toContain("review_rate_limit_max_wait_seconds");
    expect(docs).toContain("Provider rate limits");
    const outputRow = docsRow("review_rate_limit", docs);
    expect(outputRow).toBeDefined();
    expect(outputRow).toContain("provider");
    expect(outputRow).toContain("reset_at");
    expect(outputRow).toContain("retry_after_seconds");
    expect(docs).toContain("`rate_limited`");
  });

  test("documents metrics, identity, manual thread resolution and skip rules", () => {
    for (const required of [
      "fixed_total",
      "dismissed_total",
      "first_round_completed",
      "first_round_passed",
      "first_round_open_important",
      "**Metrics**",
      "GET /user",
      "manually resolves",
      "same-head",
      "no-change",
      "oscillation",
    ]) {
      expect(docs).toContain(required);
    }
  });

  test("README links to the code review guide", () => {
    expect(read("README.md")).toContain("./docs/code-review.md");
  });

  test("documented example files exist", () => {
    for (const path of [
      "docs/code-review.md",
      "examples/code-review.yml",
      "examples/code-review-commands.yml",
      "examples/REVIEW.md",
    ]) {
      expect(existsSync(join(root, path))).toBe(true);
    }
  });
});
