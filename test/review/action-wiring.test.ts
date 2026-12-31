import { describe, expect, test } from "bun:test";
import { YAML } from "bun";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const metadataText = readFileSync(join(root, "action.yml"), "utf8");
const metadata = YAML.parse(metadataText) as {
  inputs: Record<string, { default?: string; required?: boolean }>;
  outputs: Record<string, { value: string }>;
  runs: { steps: Array<Record<string, any>> };
};
const steps: Array<Record<string, any>> = metadata.runs.steps;

function stepByName(name: string): Record<string, any> {
  const step = steps.find((entry) => entry.name === name);
  if (!step) throw new Error(`missing step ${name}`);
  return step;
}

function indexOfStep(name: string): number {
  return steps.findIndex((entry) => entry.name === name);
}

/** Evaluate the `cond && a || b` expressions used by action.yml. */
function evalTernary(
  expr: string,
  review: boolean,
  values: Record<string, string>,
): string {
  const match = expr.match(
    /^\$\{\{\s*(.+?)\s*&&\s*(.+?)\s*\|\|\s*(.+?)\s*\}\}$/,
  );
  if (!match) throw new Error(`unexpected expression: ${expr}`);
  const condition = match[1]!;
  const a = match[2]!;
  const b = match[3]!;
  const condValue =
    condition === "inputs.review == 'true'"
      ? review
      : condition === "inputs.review != 'true'"
        ? !review
        : (() => {
            throw new Error(`unexpected condition ${condition}`);
          })();
  const evalOperand = (operand: string): string => {
    const literal = operand.match(/^'(.*)'$/s);
    if (literal) return literal[1]!;
    const input = operand.match(/^inputs\.(.+)$/);
    if (input) return values[`inputs.${input[1]!}`] ?? "";
    const stepOutput = operand.match(/^steps\.(.+)\.outputs\.(.+)$/);
    if (stepOutput) return values[`${stepOutput[1]}.${stepOutput[2]}`] ?? "";
    throw new Error(`unexpected operand ${operand}`);
  };
  const left = condValue ? evalOperand(a) : false;
  if (left) return String(left);
  return evalOperand(b);
}

/** Evaluate `${{ a || b }}` step-output fallbacks used by action.yml. */
function evalFallback(expr: string, values: Record<string, string>): string {
  const match = expr.match(/^\$\{\{\s*(.+?)\s*\|\|\s*(.+?)\s*\}\}$/);
  if (!match) throw new Error(`unexpected expression: ${expr}`);
  for (const operand of [match[1]!, match[2]!]) {
    const stepOutput = operand.match(/^steps\.(.+)\.outputs\.(.+)$/);
    if (!stepOutput) throw new Error(`unexpected operand ${operand}`);
    const value = values[`${stepOutput[1]}.${stepOutput[2]}`];
    if (value) return value;
  }
  return "";
}

function runResolveReviewMode(input: string | undefined): {
  outputs: Record<string, string>;
  status: number | null;
} {
  const step = stepByName("Resolve review mode");
  const dir = mkdtempSync(join(tmpdir(), "resolve-review-mode-"));
  try {
    const outputFile = join(dir, "github-output");
    writeFileSync(outputFile, "");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      GITHUB_OUTPUT: outputFile,
    };
    if (input !== undefined) env.REVIEW_MODE_INPUT = input;
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", String(step.run)],
      { env, encoding: "utf8" },
    );
    const outputs: Record<string, string> = {};
    for (const line of readFileSync(outputFile, "utf8").split("\n")) {
      if (!line) continue;
      const separator = line.indexOf("=");
      outputs[line.slice(0, separator)] = line.slice(separator + 1);
    }
    return { outputs, status: result.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("review action wiring", () => {
  test("declares all eight review inputs with defaults and no collisions", () => {
    const expected: Record<string, string> = {
      review: "false",
      review_mode: "observe",
      review_max_rounds: "3",
      review_max_nits: "5",
      review_post_inline: "true",
      review_subscription_label: "claude-review:auto",
      review_max_turns: "30",
      review_max_budget_usd: "",
    };
    for (const [name, defaultValue] of Object.entries(expected)) {
      const input = metadata.inputs[name];
      expect(input).toBeDefined();
      expect(input!.required).toBe(false);
      expect(input!.default).toBe(defaultValue);
    }
    const reviewInputs = Object.keys(metadata.inputs).filter((name) =>
      name.startsWith("review"),
    );
    expect(reviewInputs.sort()).toEqual(Object.keys(expected).sort());
  });

  test("declares all six review outputs pointing at the publish step", () => {
    for (const name of [
      "review_verdict",
      "review_round",
      "review_important_count",
      "review_nit_count",
      "review_suppressed_count",
      "review_ledger",
    ]) {
      expect(metadata.outputs[name]?.value).toBe(
        `\${{ steps.review-publish.outputs.${name} }}`,
      );
    }
  });

  test("orders prepare before run and publish before cleanup and token revocation", () => {
    expect(indexOfStep("Resolve review mode")).toBeGreaterThan(-1);
    expect(indexOfStep("Resolve review mode")).toBeLessThan(
      indexOfStep("Prepare Claude review"),
    );
    expect(indexOfStep("Prepare Claude review")).toBeGreaterThan(-1);
    expect(indexOfStep("Prepare Claude review")).toBeLessThan(
      indexOfStep("Run Claude Code Action"),
    );
    expect(indexOfStep("Run Claude Code Action")).toBeLessThan(
      indexOfStep("Re-prepend system bin dirs to PATH"),
    );
    expect(indexOfStep("Re-prepend system bin dirs to PATH")).toBeLessThan(
      indexOfStep("Publish Claude review"),
    );
    expect(indexOfStep("Publish Claude review")).toBeLessThan(
      indexOfStep("Cleanup SSH signing key"),
    );
    expect(indexOfStep("Publish Claude review")).toBeLessThan(
      indexOfStep("Remove the session's git credentials"),
    );
    expect(indexOfStep("Publish Claude review")).toBeLessThan(
      indexOfStep("Revoke app token"),
    );
  });

  test("prepare step is gated on review=true and runs the prepare entrypoint", () => {
    const prepare = stepByName("Prepare Claude review");
    expect(prepare.id).toBe("review-prepare");
    expect(String(prepare.if)).toContain("inputs.review == 'true'");
    expect(String(prepare["continue-on-error"])).toContain(
      "inputs.review == 'true'",
    );
    expect(String(prepare.run)).toContain("exec bun --no-env-file");
    expect(String(prepare.run)).toContain("src/entrypoints/review-prepare.ts");
    expect(String(prepare.run)).not.toContain("${{");
    expect(prepare.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe("0");
    for (const name of [
      "REVIEW_MODE",
      "REVIEW_MAX_ROUNDS",
      "REVIEW_MAX_NITS",
      "REVIEW_POST_INLINE",
      "REVIEW_SUBSCRIPTION_LABEL",
      "REVIEW_MAX_TURNS",
      "REVIEW_MAX_BUDGET_USD",
      "USER_CLAUDE_ARGS",
      "REVIEW_STATE_DIR",
      "BOT_NAME",
    ]) {
      expect(prepare.env[name]).toBeDefined();
    }
    expect(String(prepare.env.REVIEW_STATE_DIR)).toContain("runner.temp");
    for (const key of [
      "GITHUB_TOKEN",
      "BASE_BRANCH",
      "ALLOWED_BOTS",
      "ALLOW_FORK_PRS",
      "TRIGGER_PHRASE",
      "BOT_NAME",
    ]) {
      expect(String(prepare.env[key])).toContain("inputs.");
    }
  });

  test("run step is skipped when prepare says should_run=false and keeps non-review behavior", () => {
    const run = stepByName("Run Claude Code Action");
    expect(run.id).toBe("run");
    expect(String(run.if)).toContain(
      "inputs.review != 'true' || steps.review-prepare.outputs.should_run == 'true'",
    );
    expect(String(run["continue-on-error"])).toContain(
      "inputs.review == 'true'",
    );

    const values: Record<string, string> = {
      "inputs.prompt": "user prompt",
      "inputs.claude_args": "--model user-model",
      "inputs.use_commit_signing": "true",
      "inputs.ssh_signing_key": "SECRET KEY",
      "inputs.classify_inline_comments": "true",
      "inputs.use_sticky_comment": "true",
      "inputs.track_progress": "true",
      "inputs.include_fix_links": "true",
      "review-prepare.prompt": "review prompt",
      "review-prepare.claude_args": "--permission-mode auto",
    };
    const mapping: Array<[string, string]> = [
      ["PROMPT", "prompt"],
      ["CLAUDE_ARGS", "claude_args"],
      ["USE_COMMIT_SIGNING", "use_commit_signing"],
      ["SSH_SIGNING_KEY", "ssh_signing_key"],
      ["CLASSIFY_INLINE_COMMENTS", "classify_inline_comments"],
      ["USE_STICKY_COMMENT", "use_sticky_comment"],
      ["TRACK_PROGRESS", "track_progress"],
      ["INCLUDE_FIX_LINKS", "include_fix_links"],
    ];

    for (const [envName, inputName] of mapping) {
      const expr = String(run.env[envName]);
      const nonReview = evalTernary(expr, false, {
        ...values,
        [`inputs.${inputName}`]: values[`inputs.${inputName}`] ?? "",
      });
      expect(nonReview).toBe(values[`inputs.${inputName}`] ?? "");
    }

    expect(evalTernary(String(run.env.PROMPT), true, values)).toBe(
      "review prompt",
    );
    expect(evalTernary(String(run.env.CLAUDE_ARGS), true, values)).toBe(
      "--permission-mode auto",
    );
    for (const name of [
      "USE_COMMIT_SIGNING",
      "CLASSIFY_INLINE_COMMENTS",
      "USE_STICKY_COMMENT",
      "TRACK_PROGRESS",
      "INCLUDE_FIX_LINKS",
    ]) {
      expect(evalTernary(String(run.env[name]), true, values)).toBe("false");
    }
    expect(evalTernary(String(run.env.SSH_SIGNING_KEY), true, values)).toBe("");
  });

  test("publish step runs always() in review mode before token revocation and keeps secrets out", () => {
    const publish = stepByName("Publish Claude review");
    expect(publish.id).toBe("review-publish");
    expect(String(publish.if)).toContain("always()");
    expect(String(publish.if)).toContain("inputs.review == 'true'");
    expect(publish["continue-on-error"]).toBeUndefined();
    expect(String(publish.env.GITHUB_TOKEN)).toContain(
      "steps.run.outputs.github_token",
    );
    expect(String(publish.env.GITHUB_TOKEN)).toContain("github.token");
    expect(String(publish.env.STRUCTURED_OUTPUT)).toBe(
      "${{ steps.run.outputs.structured_output }}",
    );
    expect(String(publish.env.REVIEW_RUN_CONCLUSION)).toBe(
      "${{ steps.run.outputs.conclusion }}",
    );
    expect(String(publish.env.REVIEW_MODE)).toBe(
      "${{ steps.review-prepare.outputs.review_mode || steps.review-mode.outputs.mode }}",
    );
    expect(publish.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe("0");
    expect(String(publish.run)).toContain("src/entrypoints/review-publish.ts");
    expect(String(publish.run)).not.toContain("${{");

    const body = String(publish.run) + JSON.stringify(publish.env);
    expect(body).not.toMatch(/ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN/);
    expect(body).not.toContain("/installation/token");
    expect(body).not.toContain("DELETE");
    expect(JSON.stringify(publish.env)).not.toMatch(/inputs\./);
    expect(JSON.stringify(publish.env)).not.toMatch(/env\./);
  });

  test("resolve review mode step normalizes the input before prepare runs", () => {
    const resolve = stepByName("Resolve review mode");
    expect(resolve.id).toBe("review-mode");
    expect(String(resolve.if)).toBe("inputs.review == 'true'");
    expect(String(resolve.env.REVIEW_MODE_INPUT)).toBe(
      "${{ inputs.review_mode }}",
    );
    expect(String(resolve.run)).not.toContain("${{");

    expect(runResolveReviewMode("enforce")).toEqual({
      outputs: { mode: "enforce" },
      status: 0,
    });
    expect(runResolveReviewMode(" ENFORCE ")).toEqual({
      outputs: { mode: "enforce" },
      status: 0,
    });
    for (const value of ["observe", "", "bogus", undefined]) {
      expect(runResolveReviewMode(value)).toEqual({
        outputs: { mode: "observe" },
        status: 0,
      });
    }
  });

  test("publish falls back to the resolved mode when prepare writes no output", () => {
    const publish = stepByName("Publish Claude review");
    const expr = String(publish.env.REVIEW_MODE);

    // Prepare crashed before writing review_mode: keep the resolved enforce.
    const resolvedEnforce = runResolveReviewMode("enforce").outputs;
    expect(
      evalFallback(expr, {
        "review-mode.mode": resolvedEnforce.mode ?? "",
      }),
    ).toBe("enforce");

    const resolvedObserve = runResolveReviewMode("observe").outputs;
    expect(
      evalFallback(expr, {
        "review-mode.mode": resolvedObserve.mode ?? "",
      }),
    ).toBe("observe");

    // Prepare output wins when it exists, and missing both is empty (observe).
    expect(
      evalFallback(expr, {
        "review-prepare.review_mode": "enforce",
        "review-mode.mode": "observe",
      }),
    ).toBe("enforce");
    expect(evalFallback(expr, {})).toBe("");
  });

  test("explicitly maps GITHUB_EVENT_NAME and GITHUB_EVENT_PATH into prepare and run steps", () => {
    const prepare = stepByName("Prepare Claude review");
    const run = stepByName("Run Claude Code Action");
    for (const step of [prepare, run]) {
      expect(step.env.GITHUB_EVENT_NAME).toBe("${{ env.GITHUB_EVENT_NAME }}");
      expect(step.env.GITHUB_EVENT_PATH).toBe("${{ env.GITHUB_EVENT_PATH }}");
    }
  });

  test("job-level composite env delivers smoke synthetic issue_comment event to prepare/run and keeps caller defaults otherwise", () => {
    const workflow = YAML.parse(
      readFileSync(join(root, ".github/workflows/review-smoke.yml"), "utf8"),
    ) as Record<string, any>;
    const smokeJob = workflow.jobs["review-smoke"];
    const smokeReviewStep = smokeJob.steps.find(
      (step: Record<string, any>) => step.uses === "./",
    )!;
    expect(smokeReviewStep).toBeDefined();

    const runnerTemp = "/runner/temp";
    const resolveOuterExpr = (value: string): string =>
      value.replace("${{ runner.temp }}", runnerTemp);

    // Composite embedded steps evaluate `${{ env.X }}` against the outer
    // step's merged environment (job/workflow env plus outer step env overrides).
    const resolveCompositeEnv = (
      innerEnvExpr: string,
      callerEnv: Record<string, string>,
    ): string => {
      const match = String(innerEnvExpr ?? "").match(
        /^\$\{\{ env\.([A-Z_]+) \}\}$/,
      );
      if (!match) throw new Error(`unexpected env expression ${innerEnvExpr}`);
      return callerEnv[match[1]!] ?? "";
    };

    const prepare = stepByName("Prepare Claude review");
    const run = stepByName("Run Claude Code Action");

    // Runner default event env, then job-level env (which enters the composite
    // env context). Outer uses-step env must not carry event overrides.
    const smokeCallerEnv: Record<string, string> = {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_EVENT_PATH: `${runnerTemp}/workflow-dispatch.json`,
      RUNNER_TEMP: runnerTemp,
    };
    for (const [key, value] of Object.entries(
      (smokeJob.env ?? {}) as Record<string, string>,
    )) {
      smokeCallerEnv[key] = resolveOuterExpr(String(value));
    }
    expect(smokeJob.env.GITHUB_EVENT_NAME).toBe("issue_comment");
    expect(smokeJob.env.GITHUB_EVENT_PATH).toBeUndefined();
    expect(JSON.stringify(smokeJob.env)).not.toMatch(/\brunner\s*\./);
    expect(smokeReviewStep.env?.GITHUB_EVENT_NAME).toBeUndefined();
    expect(smokeReviewStep.env?.GITHUB_EVENT_PATH).toBeUndefined();

    const preflightStep = smokeJob.steps.find((step: Record<string, any>) =>
      String(step.name).startsWith("Validate dispatch, secrets, and target PR"),
    )!;
    // Preflight exports GITHUB_EVENT_PATH via GITHUB_ENV for subsequent steps.
    expect(preflightStep.run).toContain(
      `'GITHUB_EVENT_PATH=%s\\n' "$RUNNER_TEMP/review-smoke-event.json" >> "$GITHUB_ENV"`,
    );
    const subsequentCallerEnv: Record<string, string> = {
      ...smokeCallerEnv,
      GITHUB_EVENT_PATH: `${runnerTemp}/review-smoke-event.json`,
    };
    expect(subsequentCallerEnv.GITHUB_EVENT_PATH).toBe(
      `${runnerTemp}/review-smoke-event.json`,
    );
    expect(subsequentCallerEnv.GITHUB_EVENT_NAME).toBe("issue_comment");

    for (const step of [prepare, run]) {
      expect(
        resolveCompositeEnv(step.env.GITHUB_EVENT_NAME, subsequentCallerEnv),
      ).toBe("issue_comment");
      expect(
        resolveCompositeEnv(step.env.GITHUB_EVENT_PATH, subsequentCallerEnv),
      ).toBe(`${runnerTemp}/review-smoke-event.json`);
    }

    // Ordinary callers that only set GITHUB_EVENT_* via default/job env keep
    // their event rather than a hard-coded event name.
    const defaultCallerEnv = {
      GITHUB_EVENT_NAME: "pull_request_target",
      GITHUB_EVENT_PATH: `${runnerTemp}/default-event.json`,
    };
    for (const step of [prepare, run]) {
      expect(
        resolveCompositeEnv(step.env.GITHUB_EVENT_NAME, defaultCallerEnv),
      ).toBe("pull_request_target");
      expect(
        resolveCompositeEnv(step.env.GITHUB_EVENT_PATH, defaultCallerEnv),
      ).toBe(`${runnerTemp}/default-event.json`);
    }
  });

  test("no step puts GitHub expressions inside a run script", () => {
    for (const step of steps) {
      if (typeof step.run === "string") {
        expect(step.run).not.toContain("${{");
      }
    }
  });
});
