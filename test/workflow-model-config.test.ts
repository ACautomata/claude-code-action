import { describe, expect, test } from "bun:test";
import { YAML } from "bun";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseShell } from "shell-quote";

const root = join(import.meta.dir, "..");

type Entry = Record<string, any>;

function readText(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function parseYaml(relativePath: string): Entry {
  return YAML.parse(readText(relativePath)) as Entry;
}

const FORWARDED_MODEL_ENV: Record<string, string> = {
  ANTHROPIC_MODEL: "${{ env.ANTHROPIC_MODEL }}",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "${{ env.ANTHROPIC_DEFAULT_OPUS_MODEL }}",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "${{ env.ANTHROPIC_DEFAULT_FABLE_MODEL }}",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "${{ env.ANTHROPIC_DEFAULT_SONNET_MODEL }}",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "${{ env.ANTHROPIC_DEFAULT_HAIKU_MODEL }}",
  CLAUDE_CODE_AUTO_MODE_MODEL: "${{ env.CLAUDE_CODE_AUTO_MODE_MODEL }}",
  CLAUDE_CODE_AUTO_MODE_SERVER: "${{ env.CLAUDE_CODE_AUTO_MODE_SERVER }}",
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "${{ env.CLAUDE_CODE_AUTO_COMPACT_WINDOW }}",
};

const VARS_MODEL_ENV: Record<string, string> = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: "${{ vars.ANTHROPIC_DEFAULT_OPUS_MODEL }}",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "${{ vars.ANTHROPIC_DEFAULT_FABLE_MODEL }}",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "${{ vars.ANTHROPIC_DEFAULT_SONNET_MODEL }}",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "${{ vars.ANTHROPIC_DEFAULT_HAIKU_MODEL }}",
  CLAUDE_CODE_AUTO_MODE_MODEL: "${{ vars.CLAUDE_CODE_AUTO_MODE_MODEL }}",
};

const VARS_MODEL_ENV_WITHOUT_HAIKU_SONNET_OPUS: Record<string, string> = {
  CLAUDE_CODE_AUTO_MODE_MODEL: "${{ vars.CLAUDE_CODE_AUTO_MODE_MODEL }}",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "${{ vars.ANTHROPIC_DEFAULT_FABLE_MODEL }}",
};

const CONDITIONAL_MODEL_LINE =
  "${{ vars.ANTHROPIC_MODEL != '' && format('--model \"{0}\"', vars.ANTHROPIC_MODEL) || '' }}";

type Target = {
  path: string;
  jobId: string;
  uses: string;
  kind: "external" | "root-local" | "base-local";
};

const EXTERNAL_TARGETS: Target[] = [
  {
    path: ".github/workflows/claude-review.yml",
    jobId: "review",
    uses: "anthropics/claude-code-action@v1",
    kind: "external",
  },
  {
    path: ".github/workflows/claude.yml",
    jobId: "claude",
    uses: "anthropics/claude-code-action@main",
    kind: "external",
  },
  {
    path: ".github/workflows/issue-triage.yml",
    jobId: "triage-issue",
    uses: "anthropics/claude-code-action@main",
    kind: "external",
  },
];

const LOCAL_TARGETS: Target[] = [
  {
    path: ".github/workflows/review-smoke.yml",
    jobId: "review-smoke",
    uses: "./",
    kind: "root-local",
  },
  ...[
    "test-base-action.yml",
    "test-custom-executables.yml",
    "test-mcp-servers.yml",
    "test-settings.yml",
    "test-structured-output.yml",
  ].map(
    (file): Target => ({
      path: `.github/workflows/${file}`,
      jobId: "",
      uses: "./base-action",
      kind: "base-local",
    }),
  ),
];

const ALL_TARGETS = [...EXTERNAL_TARGETS, ...LOCAL_TARGETS];

function claudeSteps(workflow: Entry, usesPrefix: string): Entry[] {
  const found: Entry[] = [];
  for (const job of Object.values(workflow.jobs as Record<string, Entry>)) {
    for (const step of job.steps ?? []) {
      if (String(step.uses ?? "").startsWith(usesPrefix)) found.push(step);
    }
  }
  return found;
}

/** Render claude_args with the GitHub conditional model expression resolved. */
function renderClaudeArgs(template: string, modelVar: string): string {
  return template
    .split("\n")
    .map((line) => {
      if (line.trim() !== CONDITIONAL_MODEL_LINE) return line;
      return modelVar === "" ? "" : `--model "${modelVar}"`;
    })
    .join("\n");
}

function argTokens(text: string): string[] {
  return parseShell(text).map((token) => String(token));
}

describe("model env manifest forwarding", () => {
  test.each(["action.yml", "base-action/action.yml"])(
    "%s forwards model and auto-mode env vars into its run step",
    (manifestPath) => {
      const manifest = parseYaml(manifestPath);
      const runStep = (manifest.runs.steps as Entry[]).find(
        (step) => step.name === "Run Claude Code Action",
      );
      expect(runStep).toBeDefined();
      for (const [key, expr] of Object.entries(FORWARDED_MODEL_ENV)) {
        expect(runStep!.env[key], `${manifestPath} env.${key}`).toBe(expr);
      }
    },
  );
});

describe("checked-in workflow model configuration", () => {
  for (const target of ALL_TARGETS) {
    describe(target.path, () => {
      const workflow = parseYaml(target.path);
      const steps = claudeSteps(workflow, target.uses);

      test("keeps the expected action ref, firewall runner, and explicit auto mode", () => {
        expect(steps.length).toBeGreaterThan(0);
        for (const step of steps) {
          expect(step.uses).toBe(target.uses);
          const args = String(step.with?.claude_args ?? "");
          expect(argTokens(renderClaudeArgs(args, ""))).toContain(
            "--permission-mode",
          );
          expect(args).toContain("--permission-mode auto");
          expect(args).not.toContain("--dangerously-skip-permissions");
          expect(args).not.toContain("bypassPermissions");
          expect(String(step.with?.settings ?? "")).not.toContain(
            "defaultMode",
          );
        }
        for (const job of Object.values(
          workflow.jobs as Record<string, Entry>,
        )) {
          if (!claudeSteps({ jobs: { j: job } }, target.uses).length) continue;
          expect(job["runs-on"]).toBe("ubuntu-24.04-firewall");
        }
      });

      test("has no hard-coded glm or versioned claude model values", () => {
        const envBlocks: Entry[] = [
          workflow.env ?? {},
          ...(Object.values(workflow.jobs as Record<string, Entry>).flatMap(
            (job) => [
              job.env ?? {},
              ...(job.steps ?? []).map((s: Entry) => s.env ?? {}),
            ],
          ) as Entry[]),
        ];
        for (const env of envBlocks) {
          for (const key of Object.keys(FORWARDED_MODEL_ENV)) {
            if (!(key in env)) continue;
            expect(String(env[key])).not.toMatch(/glm-|claude-[a-z]+-\d/i);
          }
        }
        for (const step of steps) {
          const args = String(step.with?.claude_args ?? "");
          expect(args).not.toMatch(/--model\s+["']?(?:glm-|claude-[a-z]+-\d)/i);
          expect(args).not.toContain("glm-");
          // Settings may steer classifier env, never the main model key.
          const settingsText = String(step.with?.settings ?? "").trim();
          if (settingsText.startsWith("{")) {
            const parsed = JSON.parse(settingsText) as Entry;
            expect(parsed.model).toBeUndefined();
            expect(parsed.permissions?.defaultMode).toBeUndefined();
          }
        }
      });

      if (target.path === ".github/workflows/claude-review.yml") {
        test("disallows WebSearch, caps --max-turns at 60, and preserves auto mode and allowedTools", () => {
          const step = steps[0]!;
          const args = String(step.with.claude_args);

          expect(args).toContain('--disallowedTools "WebSearch"');
          expect(args).toContain("--max-turns 60");

          // Check effective CLI tokens for both empty and custom model variables.
          for (const modelVar of ["", "custom-model-9"]) {
            const tokens = argTokens(renderClaudeArgs(args, modelVar));
            const valueAfter = (flag: string): string | undefined => {
              const idx = tokens.indexOf(flag);
              expect(idx).toBeGreaterThanOrEqual(0);
              return tokens[idx + 1];
            };
            expect(valueAfter("--permission-mode")).toBe("auto");
            expect(valueAfter("--allowedTools")).toBe(
              "mcp__github_inline_comment__create_inline_comment",
            );
            expect(valueAfter("--disallowedTools")).toBe("WebSearch");
            expect(valueAfter("--max-turns")).toBe("60");
            expect(tokens).not.toContain("--dangerously-skip-permissions");
            if (modelVar === "") {
              expect(tokens).not.toContain("--model");
            } else {
              expect(valueAfter("--model")).toBe(modelVar);
            }
          }
        });
      }

      if (target.kind === "external") {
        test("configures classifier via settings env and main model via one conditional --model line", () => {
          const stepsForJob = (
            (workflow.jobs as Record<string, Entry>)[target.jobId]!
              .steps as Entry[]
          ).filter((step) => step.uses === target.uses);
          expect(stepsForJob).toHaveLength(1);
          const step = stepsForJob[0]!;
          const job = (workflow.jobs as Record<string, Entry>)[target.jobId]!;

          // No second source for the classifier or Fable override in job env.
          expect(job.env.CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined();
          expect(job.env.ANTHROPIC_MODEL).toBeUndefined();
          expect(job.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();

          const settings = JSON.parse(String(step.with.settings)) as Entry;
          expect(settings.env).toMatchObject(
            VARS_MODEL_ENV_WITHOUT_HAIKU_SONNET_OPUS,
          );
          expect(String(settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)).toBe(
            "512000",
          );

          const args = String(step.with.claude_args);
          const matchingLines = args
            .split("\n")
            .filter((line) => line.trim() === CONDITIONAL_MODEL_LINE);
          expect(matchingLines).toEqual([CONDITIONAL_MODEL_LINE]);

          // Empty repository variable leaves a blank line, never a dangling --model.
          const defaultTokens = argTokens(renderClaudeArgs(args, ""));
          expect(defaultTokens).not.toContain("--model");
          expect(defaultTokens).toContain("--permission-mode");
          expect(defaultTokens).toContain("auto");

          // Custom model renders one complete --model flag and composes with fallback.
          const customTokens = argTokens(
            `${renderClaudeArgs(args, "custom-provider-model-9")}\n--fallback-model "fallback-alias"`,
          );
          const modelIndex = customTokens.indexOf("--model");
          expect(modelIndex).toBeGreaterThanOrEqual(0);
          expect(customTokens[modelIndex + 1]).toBe("custom-provider-model-9");
          const fallbackIndex = customTokens.indexOf("--fallback-model");
          expect(fallbackIndex).toBeGreaterThanOrEqual(0);
          expect(customTokens[fallbackIndex + 1]).toBe("fallback-alias");
        });
      }

      if (target.kind === "root-local") {
        test("uses repository variables in job env and conditional --model in claude_args", () => {
          const job = (workflow.jobs as Record<string, Entry>)[target.jobId]!;
          for (const [key, expr] of Object.entries(VARS_MODEL_ENV)) {
            expect(job.env[key]).toBe(expr);
          }
          expect(String(job.env.CLAUDE_CODE_AUTO_MODE_SERVER)).toBe("0");
          expect(String(job.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)).toBe(
            "512000",
          );

          const step = steps[0]!;
          const args = String(step.with.claude_args);
          expect(
            args
              .split("\n")
              .some((line) => line.trim() === CONDITIONAL_MODEL_LINE),
          ).toBe(true);
          expect(argTokens(renderClaudeArgs(args, ""))).not.toContain(
            "--model",
          );
          const customTokens = argTokens(renderClaudeArgs(args, "glm-5.4[1m]"));
          expect(customTokens).toContain("--model");
          expect(customTokens[customTokens.indexOf("--model") + 1]).toBe(
            "glm-5.4[1m]",
          );
        });
      }

      if (target.kind === "base-local") {
        test("uses ANTHROPIC_MODEL env with opus alias fallback and vars for model routing", () => {
          expect(workflow.env.ANTHROPIC_MODEL).toBe(
            "${{ vars.ANTHROPIC_MODEL || 'opus' }}",
          );
          for (const [key, expr] of Object.entries(VARS_MODEL_ENV)) {
            expect(workflow.env[key]).toBe(expr);
          }
          expect(String(workflow.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)).toBe(
            "512000",
          );
          // Single main-model source: base-action steps rely on ANTHROPIC_MODEL env.
          for (const step of steps) {
            expect(argTokens(String(step.with.claude_args))).not.toContain(
              "--model",
            );
          }
        });
      }
    });
  }

  test("claude-review keeps the temporary client-side GLM classifier switch in reachable settings env", () => {
    const workflow = parseYaml(".github/workflows/claude-review.yml");
    const job = workflow.jobs.review;
    const step = (job.steps as Entry[]).find(
      (entry) => entry.uses === "anthropics/claude-code-action@v1",
    )!;
    const settings = JSON.parse(String(step.with.settings)) as Entry;
    expect(settings.env.CLAUDE_CODE_AUTO_MODE_SERVER).toBe("0");
    expect(job.env.CLAUDE_CODE_AUTO_MODE_SERVER).toBeUndefined();
    expect(readText(".github/workflows/claude-review.yml")).toContain(
      "2027-02-16",
    );
  });
});

describe("workflow hardening script with model variables", () => {
  test("passes check_workflow_hardening.py", () => {
    const dir = mkdtempSync(join(tmpdir(), "model-hardening-"));
    try {
      const yqPath = join(dir, "yq");
      // Fallback yq shim in case PyYAML/yq are not installed locally.
      writeFileSync(
        yqPath,
        `#!/usr/bin/env bash
file="\${@: -1}"
exec "${process.execPath}" -e 'const fs = require("node:fs"); process.stdout.write(JSON.stringify(Bun.YAML.parse(fs.readFileSync(process.argv[1], "utf8"))));' "$file"
`,
        { mode: 0o755 },
      );
      chmodSync(yqPath, 0o755);
      const result = spawnSync(
        "python3",
        [join(root, ".github/scripts/check_workflow_hardening.py")],
        {
          cwd: root,
          env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("OK:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
