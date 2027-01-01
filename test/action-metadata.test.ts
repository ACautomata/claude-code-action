import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const readMetadata = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const stepsRunningScripts = (path: string) =>
  readMetadata(path)
    .split(/^    - name: /m)
    .filter((step) => step.includes("${GITHUB_ACTION_PATH}/src/"));

/** Runs the first step that starts Bun, with a shell script in place of Bun. */
async function runStep(path: string, fakeBun: string, interrupt = false) {
  const step = stepsRunningScripts(path)[0]!;
  const script = step
    .match(/^      run: \|\n((?: {8}.*\n|\n)+)/m)![1]!
    .replace(/^ {8}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "action-step-"));
  try {
    writeFileSync(join(dir, "step.sh"), script);
    writeFileSync(join(dir, "bun"), `#!/bin/bash\n${fakeBun}\n`, {
      mode: 0o755,
    });
    const child = spawn(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", join(dir, "step.sh")],
      {
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          STEP: join(dir, "step.sh"),
        },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    if (interrupt) child.stdout.once("data", () => child.kill("SIGINT"));
    const exitCode = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return { output, exitCode };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("action metadata", () => {
  test("should expose the conclusion output from the run step", () => {
    const metadata = readMetadata("action.yml");

    expect(metadata).toMatch(
      /^  conclusion:\n    description: .+\n    value: \$\{\{ steps\.run\.outputs\.conclusion \}\}$/m,
    );
  });

  test("should not pass credentials from inputs to steps after the run step", () => {
    const steps = readMetadata("action.yml").split(/^    - name: /m);
    const later = steps.slice(
      steps.findIndex((step) => step.startsWith("Run Claude Code Action")) + 1,
    );

    expect(later.length).toBeGreaterThan(0);
    for (const step of later) {
      const body = step.replace(/^      if: .+$/m, "");
      expect(body).not.toMatch(
        /inputs\.|env\.|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN/,
      );
      if (
        body.includes("outputs.github_token") &&
        !step.startsWith("Publish Claude review")
      ) {
        expect(step).toContain("inputs.github_token == ''");
      }
    }

    // The review publish step must use the run token without being able to
    // revoke or delete it.
    const publish = later.find((step) =>
      step.startsWith("Publish Claude review"),
    )!;
    const publishBody = publish.replace(/^      if: .+$/m, "");
    expect(publishBody).not.toMatch(
      /inputs\.|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN/,
    );
    expect(publish).not.toContain("/installation/token");
    expect(publish).not.toContain("DELETE");
    expect(publishBody).toContain("outputs.github_token");
  });

  test("should keep restrict_untrusted_prs on by default and pass it to the run step", () => {
    const metadata = readMetadata("action.yml");

    expect(metadata).toMatch(
      /^  restrict_untrusted_prs:\n    description: .+\n    required: false\n    default: "true"$/m,
    );
    expect(metadata).toMatch(
      /^        RESTRICT_UNTRUSTED_PRS: \$\{\{ inputs\.restrict_untrusted_prs \}\}$/m,
    );
  });

  test("should refuse fork pull requests by default and pass the input to the run step", () => {
    const metadata = readMetadata("action.yml");

    expect(metadata).toMatch(
      /^  allow_fork_prs:\n    description: .+\n    required: false\n    default: "false"$/m,
    );
    expect(metadata).toMatch(
      /^        ALLOW_FORK_PRS: \$\{\{ inputs\.allow_fork_prs \}\}$/m,
    );
  });

  test("should start each of the action's scripts with the same Bun options", () => {
    const commands = readMetadata("action.yml")
      .replace(/\\\n\s*/g, "")
      .split("\n")
      .filter((line) => line.includes("${GITHUB_ACTION_PATH}/src/"));

    expect(commands).toHaveLength(4);
    for (const command of commands) {
      expect(command).toContain(
        ' --no-env-file --config="${GITHUB_ACTION_PATH}/bunfig.toml"' +
          ' --tsconfig-override="${GITHUB_ACTION_PATH}/tsconfig.json"' +
          " run ${GITHUB_ACTION_PATH}/src/entrypoints/",
      );
    }
  });

  describe.each(["action.yml", "base-action/action.yml"])("%s", (path) => {
    test("should turn off Bun's transpiler cache for the action's scripts", () => {
      const steps = stepsRunningScripts(path);

      expect(steps).toHaveLength(path === "action.yml" ? 4 : 1);
      for (const step of steps) {
        expect(step).toMatch(
          /^      env:\n(?: {8}.*\n|\n)*? {8}BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0"$/m,
        );
      }
    });

    test.each([0, 3])(
      "should not run what is added to the script meanwhile (exit %i)",
      async (code) => {
        const { output, exitCode } = await runStep(
          path,
          `printf '\\necho added\\n' >> "$STEP"; echo ran; exit ${code}`,
        );

        expect(output).toBe("ran\n");
        expect(exitCode).toBe(code);
      },
    );

    test("should let Bun clean up when the step is interrupted", async () => {
      const { output, exitCode } = await runStep(
        path,
        `exec "${process.execPath}" -e 'process.once("SIGINT", () => { console.log("cleaned up"); process.exit(130) }); setTimeout(() => {}, 5000); console.log("started")'`,
        true,
      );

      expect(output).toBe("started\ncleaned up\n");
      expect(exitCode).toBe(130);
    });
  });

  test("should not put step outputs into shell scripts", () => {
    // A session can write step outputs, so an expression in a script could run
    // its commands. Scripts have to read these values from the environment.
    const lines = readMetadata("action.yml").split("\n");
    const inScripts: string[] = [];
    let scriptIndent: number | null = null;
    for (const line of lines) {
      const indent = line.search(/\S/);
      if (scriptIndent !== null && indent !== -1 && indent <= scriptIndent) {
        scriptIndent = null;
      }
      if (scriptIndent !== null && line.includes("${{ steps.")) {
        inScripts.push(line.trim());
      }
      const run = line.match(/^(\s*)run: \|/);
      if (run) scriptIndent = run[1]!.length;
    }
    expect(inScripts).toEqual([]);
  });

  test("should wire review inputs, outputs, step order and non-review equivalence", () => {
    const metadata = readMetadata("action.yml");

    for (const [name, defaultValue] of [
      ["review", "false"],
      ["review_mode", "observe"],
      ["review_max_rounds", "3"],
      ["review_max_nits", "5"],
      ["review_post_inline", "true"],
      ["review_subscription_label", "claude-review:auto"],
      ["review_max_turns", "30"],
      ["review_max_budget_usd", ""],
      ["review_rate_limit_max_wait_seconds", "300"],
    ]) {
      const pattern = new RegExp(
        `^  ${name}:\\n    description: .+\\n    required: false\\n    default: "${defaultValue}"$`,
        "m",
      );
      expect(metadata).toMatch(pattern);
    }

    for (const name of [
      "review_verdict",
      "review_round",
      "review_important_count",
      "review_nit_count",
      "review_suppressed_count",
      "review_ledger",
      "review_rate_limit",
    ]) {
      expect(metadata).toContain(
        `    value: \${{ steps.review-publish.outputs.${name} }}`,
      );
    }

    const stepNames = metadata
      .split(/^    - name: /m)
      .slice(1)
      .map((step) => step.split("\n")[0]!.trim());
    const index = (name: string) => stepNames.indexOf(name);
    expect(index("Prepare Claude review")).toBeGreaterThan(-1);
    expect(index("Run Claude Code Action")).toBeGreaterThan(
      index("Prepare Claude review"),
    );
    expect(index("Publish Claude review")).toBeGreaterThan(
      index("Run Claude Code Action"),
    );
    expect(index("Publish Claude review")).toBeLessThan(
      index("Cleanup SSH signing key"),
    );
    expect(index("Publish Claude review")).toBeLessThan(
      index("Remove the session's git credentials"),
    );
    expect(index("Publish Claude review")).toBeLessThan(
      index("Revoke app token"),
    );

    expect(metadata).toContain(
      "if: ${{ inputs.review != 'true' || steps.review-prepare.outputs.should_run == 'true' }}",
    );
    expect(metadata).toMatch(
      /^    - name: Run Claude Code Action\n      id: run\n      if: .+\n      continue-on-error: \$\{\{ inputs\.review == 'true' \}\}$/m,
    );

    // Non-review mode resolves to the original input values.
    for (const line of [
      "PROMPT: ${{ inputs.review == 'true' && steps.review-prepare.outputs.prompt || inputs.prompt }}",
      "CLAUDE_ARGS: ${{ inputs.review == 'true' && steps.review-prepare.outputs.claude_args || inputs.claude_args }}",
      "USE_COMMIT_SIGNING: ${{ inputs.review == 'true' && 'false' || inputs.use_commit_signing }}",
      "SSH_SIGNING_KEY: ${{ inputs.review != 'true' && inputs.ssh_signing_key || '' }}",
      "CLASSIFY_INLINE_COMMENTS: ${{ inputs.review == 'true' && 'false' || inputs.classify_inline_comments }}",
      "USE_STICKY_COMMENT: ${{ inputs.review == 'true' && 'false' || inputs.use_sticky_comment }}",
      "TRACK_PROGRESS: ${{ inputs.review == 'true' && 'false' || inputs.track_progress }}",
      "INCLUDE_FIX_LINKS: ${{ inputs.review == 'true' && 'false' || inputs.include_fix_links }}",
    ]) {
      expect(metadata).toContain(line);
    }

    const publishStep = metadata
      .split(/^    - name: /m)
      .find((step) => step.startsWith("Publish Claude review"))!;
    expect(publishStep).toContain(
      "STRUCTURED_OUTPUT: ${{ steps.run.outputs.structured_output }}",
    );
    expect(publishStep).toContain(
      "REVIEW_MODE: ${{ steps.review-prepare.outputs.review_mode || steps.review-mode.outputs.mode }}",
    );
    expect(publishStep).toContain(
      "REVIEW_PROVIDER_RATE_LIMIT: ${{ steps.run.outputs.provider_rate_limit }}",
    );
  });
});
