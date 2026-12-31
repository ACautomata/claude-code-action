import { describe, expect, test } from "bun:test";
import { YAML } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

describe("test-structured-output.yml timeout and retry bounds", () => {
  const workflow = YAML.parse(
    readFileSync(
      join(root, ".github/workflows/test-structured-output.yml"),
      "utf8",
    ),
  ) as Record<string, any>;

  test("caps API_TIMEOUT_MS at 300000ms instead of 3000000ms", () => {
    expect(String(workflow.env.API_TIMEOUT_MS)).toBe("300000");
    expect(Number(workflow.env.API_TIMEOUT_MS)).toBe(300000);
  });

  test("sets timeout-minutes on every job without dropping summary gating", () => {
    const jobs = workflow.jobs as Record<string, Record<string, any>>;
    expect(Object.keys(jobs).sort()).toEqual(
      [
        "test-basic-types",
        "test-complex-types",
        "test-edge-cases",
        "test-name-sanitization",
        "test-execution-file-structure",
        "test-summary",
      ].sort(),
    );

    for (const [id, job] of Object.entries(jobs)) {
      expect(typeof job["timeout-minutes"], `${id} timeout-minutes`).toBe(
        "number",
      );
      expect(job["timeout-minutes"], `${id} timeout-minutes`).toBe(10);
    }

    const testJobIds = Object.keys(jobs).filter((id) => id !== "test-summary");
    const summaryJob = jobs["test-summary"]!;
    expect(summaryJob.needs).toEqual(expect.arrayContaining(testJobIds));
    expect(String(summaryJob.if)).toContain("always()");

    // Preserve Claude-calling security hardening and fork-skip conditions.
    for (const id of testJobIds) {
      const job = jobs[id]!;
      expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
      expect(String(job.if)).toContain(
        "github.event.pull_request.head.repo.full_name == github.repository",
      );
      const claudeSteps = (job.steps as Array<Record<string, any>>).filter(
        (step) => String(step.uses ?? "").startsWith("./base-action"),
      );
      expect(claudeSteps.length).toBeGreaterThan(0);
      for (const step of claudeSteps) {
        expect(String(step.with.claude_args)).toContain(
          "--permission-mode auto",
        );
        expect(String(step.with.claude_args)).not.toContain(
          "--dangerously-skip-permissions",
        );
      }
    }
  });
});
