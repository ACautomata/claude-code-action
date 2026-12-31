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
        test("configures classifier and model routing via job env and main model via one conditional --model line", () => {
          const stepsForJob = (
            (workflow.jobs as Record<string, Entry>)[target.jobId]!
              .steps as Entry[]
          ).filter((step) => step.uses === target.uses);
          expect(stepsForJob).toHaveLength(1);
          const step = stepsForJob[0]!;
          const job = (workflow.jobs as Record<string, Entry>)[target.jobId]!;

          // External composite steps inherit job env for keys upstream does not
          // override in its step env (ANTHROPIC_DEFAULT_FABLE_MODEL,
          // CLAUDE_CODE_AUTO_MODE_MODEL, CLAUDE_CODE_AUTO_COMPACT_WINDOW are not
          // in upstream's env block). Keep a single source per role.
          for (const [key, expr] of Object.entries(VARS_MODEL_ENV)) {
            expect(job.env[key], `job.env.${key}`).toBe(expr);
          }
          expect(String(job.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)).toBe(
            "512000",
          );
          expect(job.env.ANTHROPIC_MODEL).toBeUndefined();
          expect(step.with.settings).toBeUndefined();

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

  test.each([
    [".github/workflows/claude-review.yml", "review"],
    [".github/workflows/review-smoke.yml", "review-smoke"],
  ])(
    "%s keeps the temporary client-side GLM classifier switch in job env with expiry and issue #38",
    (workflowPath, jobId) => {
      const workflow = parseYaml(workflowPath);
      const job = (workflow.jobs as Record<string, Entry>)[jobId]!;
      expect(String(job.env.CLAUDE_CODE_AUTO_MODE_SERVER)).toBe("0");
      expect(job.env.CLAUDE_CODE_AUTO_MODE_MODEL).toBe(
        "${{ vars.CLAUDE_CODE_AUTO_MODE_MODEL }}",
      );
      expect(job.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe(
        "${{ vars.ANTHROPIC_DEFAULT_FABLE_MODEL }}",
      );
      const text = readText(workflowPath);
      expect(text).toContain("2027-02-16");
      expect(text).toContain(
        "https://github.com/ACautomata/claude-code-action/issues/38",
      );
    },
  );
});

// Maintainer note (this repository's CI model variables; kept out of the
// user-facing docs/configuration.md and docs/code-review.md):
// - vars.ANTHROPIC_MODEL: rendered as the single conditional --model line in
//   claude-review.yml, claude.yml, issue-triage.yml, and review-smoke.yml;
//   test-*.yml base-action workflows set workflow env ANTHROPIC_MODEL to
//   "${{ vars.ANTHROPIC_MODEL || 'opus' }}" (no --model in their claude_args).
// - vars.CLAUDE_CODE_AUTO_MODE_MODEL and vars.ANTHROPIC_DEFAULT_{OPUS,FABLE,SONNET,HAIKU}_MODEL:
//   job/workflow env "${{ vars.* }}" on all model workflows above; local ./ and
//   ./base-action also forward them via action.yml env blocks, and external
//   composite steps inherit job env for keys upstream's step env does not list.
// - CLAUDE_CODE_AUTO_MODE_SERVER: "0" (client classifier) lives in job env of
//   claude-review.yml and review-smoke.yml and workflow env of test-*.yml;
//   CLAUDE_CODE_AUTO_COMPACT_WINDOW: "512000" lives in job/workflow env of all
//   of those plus claude.yml and issue-triage.yml.
// - claude-review.yml runs external @v1 /review-pr with --disallowedTools WebSearch
//   and --max-turns 60 (unchecked WebSearch previously caused auto_mode_unchecked
//   loops). All jobs keep --permission-mode auto and ubuntu-24.04-firewall.

describe("workflow hardening script with model variables", () => {
  const MIN_CHECKED_JOBS = 18;

  function runHardeningScript(extraArgs: string[] = []) {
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
      return spawnSync(
        "python3",
        [
          join(root, ".github/scripts/check_workflow_hardening.py"),
          ...extraArgs,
        ],
        {
          cwd: root,
          env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("passes check_workflow_hardening.py having actually scanned the expected Claude jobs", () => {
    const result = runHardeningScript();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).not.toContain("OK: no workflow job calls Claude");
    const match = result.stdout.match(
      /OK: checked (\d+) job\(s\) that call Claude and found no problems\./,
    );
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(MIN_CHECKED_JOBS);
  }, 30_000);

  test("rejects resolved repository variable models that predate auto mode even alongside good models", () => {
    const oldModels = [
      "claude-sonnet-4-5",
      "claude-opus-4-5",
      "claude-haiku-4-5",
      "haiku",
      "claude-3-5-sonnet-latest",
    ];
    const result = runHardeningScript([
      "--resolved-model",
      "glm-5.4[1m]",
      ...oldModels.flatMap((model) => ["--resolved-model", model]),
    ]);
    expect(result.status).toBe(1);
    const output = result.stdout + result.stderr;
    for (const model of oldModels) {
      expect(output).toContain(model);
    }
    expect(output).toContain("::error::");
    expect(output).toContain("claude-opus-4-6");
  }, 30_000);

  test("accepts current claude models, gateway model IDs, and an empty (unset) model variable", () => {
    const okModels = [
      "claude-opus-4-6",
      "claude-opus-5[1m]",
      "glm-5.4[1m]",
      "glm-4.7",
      "",
    ];
    const result = runHardeningScript(
      okModels.flatMap((model) => ["--resolved-model", model]),
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("::error::");
    expect(result.stdout).toMatch(/OK: checked \d+ job\(s\)/);
  }, 30_000);

  test("workflow-hardening.yml runs the script on the resolved ANTHROPIC_MODEL variable via env", () => {
    const workflow = parseYaml(".github/workflows/workflow-hardening.yml");
    const job = workflow.jobs["workflow-hardening"];
    const steps = job.steps as Entry[];
    // The original static workflow check step is unchanged.
    expect(
      steps.some((s) =>
        String(s.run ?? "")
          .trim()
          .includes("python3 .github/scripts/check_workflow_hardening.py"),
      ),
    ).toBe(true);
    const resolvedStep = steps.find(
      (s) =>
        String(s.run ?? "").includes("--resolved-model") &&
        s.env?.RESOLVED_ANTHROPIC_MODEL === "${{ vars.ANTHROPIC_MODEL }}",
    );
    expect(resolvedStep).toBeDefined();
    // Value passed as quoted shell variable, never interpolated into run text.
    expect(String(resolvedStep!.run)).not.toContain("${{ vars.ANTHROPIC_MODEL");
    expect(String(resolvedStep!.run)).toContain('"$RESOLVED_ANTHROPIC_MODEL"');
  });

  test("user-facing docs state job env inheritance and avoid unverified or repo-only claims", () => {
    const doc = readText("docs/configuration.md");
    const start = doc.indexOf(
      "### Workflow model variables and composite action `env`",
    );
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = doc.slice(start);
    const end = rest.indexOf("\n## ");
    const section = end > 0 ? rest.slice(0, end) : rest;

    expect(section).not.toContain("the officially documented way");
    expect(section).not.toContain("do not rely on job `env`");
    expect(section).not.toContain("CLAUDE_CODE_AUTO_MODE_MODEL` model");
    expect(section).not.toMatch(
      /CLAUDE_CODE_AUTO_MODE_MODEL[^\n]*Empty value is treated as unset/,
    );
    // Repository-specific CI details live with maintainers, not downstream docs.
    for (const repoOnly of [
      "claude-review.yml",
      "review-smoke.yml",
      "issue-triage.yml",
      "ubuntu-24.04-firewall",
      ".github/egress-firewall.yaml",
      "check_workflow_hardening.py",
    ]) {
      expect(section).not.toContain(repoOnly);
    }
    expect(section).toContain("job `env`");
    expect(section).toContain("toJSON(");

    const codeReviewDoc = readText("docs/code-review.md");
    expect(codeReviewDoc).not.toContain(
      "so it reaches the CLI), and via job `env`",
    );
    expect(codeReviewDoc).not.toContain(
      "#workflow-model-variables-and-composite-action-env",
    );
  });
});
