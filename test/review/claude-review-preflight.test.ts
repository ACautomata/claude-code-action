import { afterEach, describe, expect, test } from "bun:test";
import { YAML } from "bun";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const REPO = "octo/repo";
const PR_NUMBER = "77";
const GH_TOKEN_PLACEHOLDER = "gh-token-must-not-leak-6d5c4b";
const API_KEY_PLACEHOLDER = "anthropic-key-must-not-leak-7c6b5a";

const MOCK_GH_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" != "api" ]; then
  echo "unexpected gh invocation: $*" >&2
  exit 2
fi
shift
while [ "$#" -gt 0 ] && [[ "$1" == --* ]]; do
  shift
done
endpoint="\${1:-}"
printf '%s\\n' "$endpoint" >> "$GH_FIXTURE_DIR/gh-calls.log"

if [ "$endpoint" != "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER" ]; then
  echo "mock gh: unexpected endpoint $endpoint" >&2
  exit 2
fi

attempts=0
if [ -f "$GH_FIXTURE_DIR/pr-attempts" ]; then
  attempts=$(cat "$GH_FIXTURE_DIR/pr-attempts")
fi
attempts=$((attempts + 1))
printf '%s' "$attempts" > "$GH_FIXTURE_DIR/pr-attempts"

fail_times=0
if [ -f "$GH_FIXTURE_DIR/gh-fail-times" ]; then
  fail_times=$(cat "$GH_FIXTURE_DIR/gh-fail-times")
fi
if [ "$attempts" -le "$fail_times" ] || [ ! -f "$GH_FIXTURE_DIR/pr.json" ]; then
  echo '{"message":"Not Found"}' >&2
  exit 1
fi

cat "$GH_FIXTURE_DIR/pr.json"
`;

// Stub sleep so the retry backoff loop is verified via its log, without real waits.
const MOCK_SLEEP_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_FIXTURE_DIR/sleep-calls.log"
`;

interface PreflightEnv {
  dir: string;
  fixtures: string;
  script: string;
  baseEnv: Record<string, string>;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function loadPreflightStep(): Record<string, any> {
  const workflow = YAML.parse(
    readFileSync(join(root, ".github/workflows/claude-review.yml"), "utf8"),
  ) as Record<string, any>;
  const steps = workflow.jobs.review.steps as Array<Record<string, any>>;
  const preflight = steps.find(
    (step) => step.name === "Validate manual dispatch target and secrets",
  );
  if (!preflight) {
    throw new Error("claude-review.yml is missing its preflight step");
  }
  expect(preflight.if).toBe("github.event_name == 'workflow_dispatch'");
  expect(preflight.shell).toBe("bash");
  return preflight;
}

function createPreflightEnv(overrides?: Record<string, string>): PreflightEnv {
  const dir = mkdtempSync(join(tmpdir(), "claude-review-preflight-"));
  tempDirs.push(dir);
  const binDir = join(dir, "bin");
  const fixtures = join(dir, "fixtures");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(fixtures, { recursive: true });

  for (const [name, body] of [
    ["gh", MOCK_GH_SCRIPT],
    ["sleep", MOCK_SLEEP_SCRIPT],
  ] as const) {
    const file = join(binDir, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }

  writeFileSync(
    join(fixtures, "pr.json"),
    JSON.stringify({
      number: Number(PR_NUMBER),
      state: "open",
      draft: false,
      head: { sha: "abc123", repo: { full_name: REPO, fork: false } },
      base: { sha: "def456", repo: { full_name: REPO, fork: false } },
    }),
  );

  const preflight = loadPreflightStep();
  return {
    dir,
    fixtures,
    script: preflight.run,
    baseEnv: {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      GH_FIXTURE_DIR: fixtures,
      GITHUB_REPOSITORY: REPO,
      GH_TOKEN: GH_TOKEN_PLACEHOLDER,
      PR_NUMBER,
      CONFIRM_TEST_PR: "true",
      ANTHROPIC_API_KEY_CHECK: API_KEY_PLACEHOLDER,
      ANTHROPIC_BASE_URL_CHECK: "https://glm.example.invalid/api/anthropic",
      ...overrides,
    },
  };
}

function runPreflight(envInfo: PreflightEnv) {
  const scriptPath = join(
    envInfo.dir,
    `preflight-${Math.random().toString(36).slice(2)}.sh`,
  );
  writeFileSync(scriptPath, envInfo.script, { mode: 0o755 });
  const syntax = Bun.spawnSync(["bash", "-n", scriptPath]);
  expect(syntax.exitCode).toBe(0);
  const result = Bun.spawnSync(["bash", scriptPath], {
    cwd: envInfo.dir,
    env: envInfo.baseEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function readCount(fixtures: string, fileName: string): number {
  const file = join(fixtures, fileName);
  if (!existsSync(file)) return 0;
  const content = readFileSync(file, "utf8").trim();
  return content === "" ? 0 : Number(content.split("\n").length);
}

function readAttempts(fixtures: string): number {
  const file = join(fixtures, "pr-attempts");
  return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
}

describe("claude-review.yml manual preflight script (execution)", () => {
  test("accepts a non-fork open PR, calls gh api once, and never leaks secrets", () => {
    const envInfo = createPreflightEnv();
    const res = runPreflight(envInfo);
    expect(res.exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(
      0,
    );
    expect(res.stdout).toContain(
      `Manual PR Review preflight OK: non-fork PR #${PR_NUMBER} (open).`,
    );
    expect(readAttempts(envInfo.fixtures)).toBe(1);
    expect(readCount(envInfo.fixtures, "gh-calls.log")).toBe(1);
    const combined = res.stdout + res.stderr;
    expect(combined).not.toContain(GH_TOKEN_PLACEHOLDER);
    expect(combined).not.toContain(API_KEY_PLACEHOLDER);
  });

  test("retries a transient gh api failure and succeeds on the next attempt", () => {
    const envInfo = createPreflightEnv();
    writeFileSync(join(envInfo.fixtures, "gh-fail-times"), "1");
    const res = runPreflight(envInfo);
    expect(res.exitCode, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(
      0,
    );
    expect(readAttempts(envInfo.fixtures)).toBe(2);
    expect(readCount(envInfo.fixtures, "sleep-calls.log")).toBe(1);
    expect(res.stdout).toContain("Manual PR Review preflight OK");
  });

  test("fails after 3 failed gh api attempts, sleeps only between attempts, and reports a clear ::error::", () => {
    const envInfo = createPreflightEnv();
    writeFileSync(join(envInfo.fixtures, "gh-fail-times"), "3");
    const res = runPreflight(envInfo);
    expect(res.exitCode).toBe(1);
    expect(readAttempts(envInfo.fixtures)).toBe(3);
    expect(readCount(envInfo.fixtures, "sleep-calls.log")).toBe(2);
    expect(res.stdout + res.stderr).toContain("::error::");
    expect(res.stdout + res.stderr).toContain(
      `Could not load pull request #${PR_NUMBER}`,
    );
    expect(res.stdout).not.toContain("Manual PR Review preflight OK");
  });

  test.each(["false", ""])(
    "rejects confirm_test_pr=%p before calling gh",
    (confirm) => {
      const envInfo = createPreflightEnv({ CONFIRM_TEST_PR: confirm });
      const res = runPreflight(envInfo);
      expect(res.exitCode).toBe(1);
      expect(res.stdout + res.stderr).toContain("confirm_test_pr=true");
      expect(res.stdout + res.stderr).toContain("::error::");
      expect(readCount(envInfo.fixtures, "gh-calls.log")).toBe(0);
    },
  );

  test.each(["0", "-3", "abc", "12x", ""])(
    "rejects non-positive/non-integer pr_number=%p before calling gh",
    (prNumber) => {
      const envInfo = createPreflightEnv({ PR_NUMBER: prNumber });
      const res = runPreflight(envInfo);
      expect(res.exitCode).toBe(1);
      expect(res.stdout + res.stderr).toContain(
        "pr_number must be a positive integer",
      );
      expect(readCount(envInfo.fixtures, "gh-calls.log")).toBe(0);
    },
  );

  test.each(["ANTHROPIC_API_KEY_CHECK", "ANTHROPIC_BASE_URL_CHECK"])(
    "fails when %s is empty before calling gh",
    (key) => {
      const envInfo = createPreflightEnv({ [key]: "" });
      const res = runPreflight(envInfo);
      expect(res.exitCode).toBe(1);
      expect(res.stdout + res.stderr).toContain("is not configured");
      expect(readCount(envInfo.fixtures, "gh-calls.log")).toBe(0);
    },
  );

  test("rejects a fork head repo via real jq field paths", () => {
    const envInfo = createPreflightEnv();
    const pr = JSON.parse(
      readFileSync(join(envInfo.fixtures, "pr.json"), "utf8"),
    );
    pr.head.repo = { full_name: "attacker/repo", fork: true };
    writeFileSync(join(envInfo.fixtures, "pr.json"), JSON.stringify(pr));

    const res = runPreflight(envInfo);
    expect(res.exitCode).toBe(1);
    expect(res.stdout + res.stderr).toContain(
      "is from a fork or external base",
    );
    expect(res.stdout).not.toContain("Manual PR Review preflight OK");
  });

  test("rejects an external base repo via real jq field paths", () => {
    const envInfo = createPreflightEnv();
    const pr = JSON.parse(
      readFileSync(join(envInfo.fixtures, "pr.json"), "utf8"),
    );
    pr.base.repo.full_name = "other/repo";
    writeFileSync(join(envInfo.fixtures, "pr.json"), JSON.stringify(pr));

    const res = runPreflight(envInfo);
    expect(res.exitCode).toBe(1);
    expect(res.stdout + res.stderr).toContain(
      "is from a fork or external base",
    );
    expect(res.stdout).not.toContain("Manual PR Review preflight OK");
  });

  test("rejects a closed PR via real jq field paths", () => {
    const envInfo = createPreflightEnv();
    const pr = JSON.parse(
      readFileSync(join(envInfo.fixtures, "pr.json"), "utf8"),
    );
    pr.state = "closed";
    writeFileSync(join(envInfo.fixtures, "pr.json"), JSON.stringify(pr));

    const res = runPreflight(envInfo);
    expect(res.exitCode).toBe(1);
    expect(res.stdout + res.stderr).toContain(
      `PR #${PR_NUMBER} is closed; manual PR Review requires an open test PR.`,
    );
    expect(res.stdout).not.toContain("Manual PR Review preflight OK");
  });

  test("rejects an open draft PR like review-smoke preflight and never leaks secrets", () => {
    const envInfo = createPreflightEnv();
    const prPath = join(envInfo.fixtures, "pr.json");
    const pr = JSON.parse(readFileSync(prPath, "utf8"));
    pr.state = "open";
    pr.draft = true;
    writeFileSync(prPath, JSON.stringify(pr));

    const res = runPreflight(envInfo);
    expect(res.exitCode).toBe(1);
    expect(res.stdout + res.stderr).toContain("::error::");
    expect(res.stdout + res.stderr).toContain("draft");
    expect(res.stdout).not.toContain("Manual PR Review preflight OK");
    expect(res.stdout + res.stderr).not.toContain(GH_TOKEN_PLACEHOLDER);
    expect(res.stdout + res.stderr).not.toContain(API_KEY_PLACEHOLDER);
  });

  test("treats an absent draft field as non-draft (jq .draft // false)", () => {
    const envInfo = createPreflightEnv();
    const prPath = join(envInfo.fixtures, "pr.json");
    const pr = JSON.parse(readFileSync(prPath, "utf8"));
    delete pr.draft;
    writeFileSync(prPath, JSON.stringify(pr));

    const res = runPreflight(envInfo);
    expect(res.exitCode, `stdout:\n${res.stdout}`).toBe(0);
  });
});
