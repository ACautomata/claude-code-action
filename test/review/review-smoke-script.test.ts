import { afterEach, describe, expect, test } from "bun:test";
import { YAML } from "bun";
import * as github from "@actions/github";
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
import {
  isEntityContext,
  isIssueCommentEvent,
  parseGitHubContext,
} from "../../src/github/context";
import { prepareContext } from "../../src/create-prompt";
import { resolveTriggerTimestamp } from "../../src/github/data/fetcher";
import { formatStickyComment } from "../../src/review/formatter";
import { emptyLedger } from "../../src/review/ledger";

const root = join(import.meta.dir, "../..");
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const PR_NUMBER = "77";
const REPO = "octo/repo";
const TRUST_LABEL = "review-smoke-approved";
const TRUST_LABEL_ACTOR = "maintainer-user";
const GH_TOKEN_PLACEHOLDER = "gh-token-must-not-leak-9f8e7d";

type WorkflowStep = Record<string, any>;

function loadSmokeSteps(): {
  preflight: WorkflowStep;
  review: WorkflowStep;
  assertStep: WorkflowStep;
} {
  const workflow = YAML.parse(
    readFileSync(join(root, ".github/workflows/review-smoke.yml"), "utf8"),
  ) as Record<string, any>;
  const steps = workflow.jobs["review-smoke"].steps as WorkflowStep[];
  const preflight = steps.find(
    (step) =>
      step.name ===
      "Validate dispatch, secrets, and target PR; write event payload",
  );
  const review = steps.find(
    (step) => step.name === "Claude Code Review (root action.yml review:true)",
  );
  const assertStep = steps.find(
    (step) => step.name === "Assert review completed and published",
  );
  if (!preflight || !review || !assertStep) {
    throw new Error("review-smoke.yml is missing expected steps");
  }
  return { preflight, review, assertStep };
}

// Minimal `gh api` stand-in. Only endpoint paths (and optional --paginate/--slurp
// flags) are used by review-smoke.yml so the mock stays faithful to real `gh`.
const MOCK_GH_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
if [ "$#" -lt 1 ] || [ "$1" != "api" ]; then
  echo "unexpected gh invocation: $*" >&2
  exit 2
fi
shift
slurp=0
while [ "$#" -gt 0 ] && [[ "$1" == --* ]]; do
  if [ "$1" = "--slurp" ]; then slurp=1; fi
  shift
done
endpoint="\${1:-}"
printf '%s\\n' "$endpoint" >> "$GH_FIXTURE_DIR/gh-calls.log"

case "$endpoint" in
  "repos/$GITHUB_REPOSITORY")
    cat "$GH_FIXTURE_DIR/repo.json"
    ;;
  "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER")
    cat "$GH_FIXTURE_DIR/pr.json"
    ;;
  "repos/$GITHUB_REPOSITORY/commits/"*)
    if [ -f "$GH_FIXTURE_DIR/fail-commit" ]; then
      echo '{"message":"mock commit API failure"}' >&2
      exit 1
    fi
    if [ -f "$GH_FIXTURE_DIR/commit.json" ]; then
      cat "$GH_FIXTURE_DIR/commit.json"
    else
      exit 1
    fi
    ;;
  users/*)
    if [ -f "$GH_FIXTURE_DIR/fail-users" ]; then
      echo '{"message":"mock users API failure"}' >&2
      exit 1
    fi
    name="\${endpoint#users/}"
    if [ -f "$GH_FIXTURE_DIR/users-$name.json" ]; then
      cat "$GH_FIXTURE_DIR/users-$name.json"
    else
      exit 1
    fi
    ;;
  user)
    # Installation tokens cannot call GET /user.
    echo '{"message":"Resource not accessible by integration"}' >&2
    exit 1
    ;;
  "repos/$GITHUB_REPOSITORY/issues?creator="*)
    if [ -f "$GH_FIXTURE_DIR/actor-issues.json" ]; then
      cat "$GH_FIXTURE_DIR/actor-issues.json"
    else
      echo "[]"
    fi
    ;;
  "repos/$GITHUB_REPOSITORY/collaborators/"*"/permission")
    if [ -f "$GH_FIXTURE_DIR/fail-permission" ]; then
      echo '{"message":"mock permission API failure"}' >&2
      exit 1
    fi
    perm_user="\${endpoint#repos/$GITHUB_REPOSITORY/collaborators/}"
    perm_user="\${perm_user%/permission}"
    if [ -f "$GH_FIXTURE_DIR/user-permission-$perm_user.json" ]; then
      cat "$GH_FIXTURE_DIR/user-permission-$perm_user.json"
    elif [ -f "$GH_FIXTURE_DIR/actor-permission.json" ]; then
      cat "$GH_FIXTURE_DIR/actor-permission.json"
    else
      exit 1
    fi
    ;;
  "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/events"*)
    if [ -f "$GH_FIXTURE_DIR/fail-events" ]; then
      echo '{"message":"mock events API failure"}' >&2
      exit 1
    fi
    events="[]"
    if [ -f "$GH_FIXTURE_DIR/issue-events.json" ]; then
      events="$(cat "$GH_FIXTURE_DIR/issue-events.json")"
    fi
    if [ "$slurp" -eq 1 ]; then
      printf '[%s]\\n' "$events"
    else
      printf '%s\\n' "$events"
    fi
    ;;
  "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/comments"*)
    comments="[]"
    if [ -f "$GH_FIXTURE_DIR/comments.json" ]; then
      comments="$(cat "$GH_FIXTURE_DIR/comments.json")"
    fi
    if [ "$slurp" -eq 1 ]; then
      printf '[%s]\\n' "$comments"
    else
      printf '%s\\n' "$comments"
    fi
    ;;
  *)
    echo "mock gh: unexpected endpoint $endpoint" >&2
    exit 1
    ;;
esac
`;

function makeStickyBody(headSha: string, round: number): string {
  // Build fixtures with the action's real sticky/ledger formatter so the smoke
  // assertion is tested against the exact format publish writes.
  return formatStickyComment({
    ledger: { ...emptyLedger(), round, last_reviewed_head_sha: headSha },
    round,
    verdict: "pass",
    shownImportant: [],
    nits: [],
    preExistingCount: 0,
    suppressed: { repeats: 0, outOfDelta: 0 },
    headSha,
  });
}

interface SmokeEnv {
  dir: string;
  binDir: string;
  runnerTemp: string;
  fixtures: string;
  preflight: WorkflowStep;
  review: WorkflowStep;
  assertStep: WorkflowStep;
  baseEnv: Record<string, string>;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSmokeEnv(options?: {
  actor?: { login: string; id: number; type: string };
  authorAssociation?: string;
  trustLabelPresent?: boolean;
  labelEvents?: Array<Record<string, unknown>>;
  labelActorPermission?: string;
  committerDate?: string | null;
}): SmokeEnv {
  const dir = mkdtempSync(join(tmpdir(), "review-smoke-script-"));
  tempDirs.push(dir);
  const binDir = join(dir, "bin");
  const runnerTemp = join(dir, "runner-temp");
  const fixtures = join(dir, "fixtures");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  mkdirSync(fixtures, { recursive: true });

  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, MOCK_GH_SCRIPT);
  chmodSync(ghPath, 0o755);
  // Stub sleep so 3-attempt retry loops record backoffs without real 5s waits.
  const sleepPath = join(binDir, "sleep");
  writeFileSync(
    sleepPath,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "$GH_FIXTURE_DIR/sleep-calls.log"\n`,
  );
  chmodSync(sleepPath, 0o755);

  const actor = options?.actor ?? {
    login: "octocat",
    id: 583231,
    type: "User",
  };
  const ownerType =
    REPO.split("/")[0] === actor.login ? "User" : "Organization";

  writeFileSync(
    join(fixtures, "repo.json"),
    JSON.stringify({
      name: REPO.split("/")[1],
      full_name: REPO,
      default_branch: "main",
      private: false,
      owner: { login: REPO.split("/")[0], id: 1001, type: ownerType },
    }),
  );
  const labelPresent = options?.trustLabelPresent ?? true;
  const labelEvents =
    options?.labelEvents ??
    (labelPresent
      ? [
          {
            event: "labeled",
            label: { name: TRUST_LABEL },
            actor: { login: TRUST_LABEL_ACTOR },
            created_at: "2026-12-30T12:00:00Z",
          },
        ]
      : []);
  writeFileSync(
    join(fixtures, "pr.json"),
    JSON.stringify({
      number: Number(PR_NUMBER),
      title: "Sandbox PR",
      body: "Manual review smoke target",
      state: "open",
      draft: false,
      user: { login: "pr-author", id: 2002, type: "User" },
      labels: labelPresent ? [{ name: TRUST_LABEL, color: "1d76db" }] : [],
      author_association: "CONTRIBUTOR",
      created_at: "2026-12-30T10:00:00Z",
      updated_at: "2026-12-30T11:00:00Z",
      head: {
        sha: HEAD_SHA,
        ref: "sandbox-branch",
        repo: { full_name: REPO, fork: false },
      },
      base: {
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ref: "main",
        repo: { full_name: REPO, fork: false },
      },
    }),
  );
  writeFileSync(
    join(fixtures, `users-${actor.login}.json`),
    JSON.stringify({
      login: actor.login,
      id: actor.id,
      node_id: "MDQ6VXNlcjU4MzIzMQ==",
      type: actor.type,
      avatar_url: "https://avatars.githubusercontent.com/u/583231",
    }),
  );
  const association = options?.authorAssociation ?? "CONTRIBUTOR";
  writeFileSync(
    join(fixtures, "actor-issues.json"),
    association
      ? JSON.stringify([{ number: 5, author_association: association }])
      : "[]",
  );
  writeFileSync(join(fixtures, "comments.json"), "[]");
  writeFileSync(
    join(fixtures, "issue-events.json"),
    JSON.stringify(labelEvents),
  );
  const labelActorPermission = options?.labelActorPermission ?? "admin";
  writeFileSync(
    join(fixtures, `user-permission-${TRUST_LABEL_ACTOR}.json`),
    JSON.stringify({
      permission: labelActorPermission,
      user: { login: TRUST_LABEL_ACTOR },
    }),
  );
  const committerDate =
    options?.committerDate === undefined
      ? "2026-12-30T10:00:00Z"
      : options.committerDate;
  writeFileSync(
    join(fixtures, "commit.json"),
    JSON.stringify(
      committerDate === null
        ? { sha: HEAD_SHA, commit: { committer: {} } }
        : {
            sha: HEAD_SHA,
            commit: {
              committer: { date: committerDate },
              author: { date: committerDate },
            },
          },
    ),
  );

  const steps = loadSmokeSteps();
  const githubEnvFile = join(dir, "github-env");
  writeFileSync(githubEnvFile, "");
  return {
    dir,
    binDir,
    runnerTemp,
    fixtures,
    ...steps,
    baseEnv: {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      GH_FIXTURE_DIR: fixtures,
      RUNNER_TEMP: runnerTemp,
      GITHUB_ENV: githubEnvFile,
      GITHUB_REPOSITORY: REPO,
      GITHUB_ACTOR: actor.login,
      GITHUB_RUN_ID: "123456789",
      GH_TOKEN: GH_TOKEN_PLACEHOLDER,
      PR_NUMBER,
      EXPECTED_HEAD_SHA: HEAD_SHA,
      CONFIRM_TEST_PR: "true",
      ANTHROPIC_API_KEY_CHECK: "anthropic-key-must-not-leak-123",
      ANTHROPIC_BASE_URL_CHECK: "https://glm.example.invalid/api/anthropic",
    },
  };
}

function runScript(
  script: string,
  env: Record<string, string>,
  cwd: string,
): { exitCode: number; stdout: string; stderr: string } {
  const scriptPath = join(cwd, `run-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const result = Bun.spawnSync(["bash", scriptPath], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function runPreflight(envInfo: SmokeEnv) {
  return runScript(envInfo.preflight.run, envInfo.baseEnv, envInfo.dir);
}

describe("review-smoke.yml preflight synthetic issue_comment payload", () => {
  test("synthesizes a payload that passes parseGitHubContext, prepareContext and yields a valid triggerTime", async () => {
    const envInfo = createSmokeEnv({
      authorAssociation: "CONTRIBUTOR",
    });
    const preflight = runPreflight(envInfo);
    expect(
      preflight.exitCode,
      `stdout:\n${preflight.stdout}\nstderr:\n${preflight.stderr}`,
    ).toBe(0);

    const eventPath = join(envInfo.runnerTemp, "review-smoke-event.json");
    expect(existsSync(eventPath)).toBe(true);
    const payload = JSON.parse(readFileSync(eventPath, "utf8"));

    // Finding 6: real identity fields from the public users/{actor} API, no hardcoded MEMBER.
    expect(payload.sender).toMatchObject({
      login: "octocat",
      id: 583231,
      type: "User",
    });
    expect(payload.comment.user).toMatchObject({
      login: "octocat",
      id: 583231,
      type: "User",
    });
    expect(payload.comment.author_association).toBe("CONTRIBUTOR");
    expect(Number.isInteger(payload.comment.id)).toBe(true);
    expect(payload.comment.id).toBeGreaterThan(0);
    expect(payload.comment.body).toBe("@claude review");
    expect(payload.issue.pull_request).toBeDefined();
    expect(payload.issue.number).toBe(Number(PR_NUMBER));

    // Finding 1: never call GET /user (unsupported by installation tokens); use public users/{actor}.
    const calls = readFileSync(join(envInfo.fixtures, "gh-calls.log"), "utf8")
      .trim()
      .split("\n");
    expect(calls).toContain("users/octocat");
    expect(calls).not.toContain("user");

    const savedEnv = {
      GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
      GITHUB_EVENT_PATH: process.env.GITHUB_EVENT_PATH,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
      GITHUB_ACTOR: process.env.GITHUB_ACTOR,
    };
    const savedContext = {
      payload: github.context.payload,
      eventName: github.context.eventName,
      actor: github.context.actor,
    };
    try {
      process.env.GITHUB_EVENT_NAME = "issue_comment";
      process.env.GITHUB_EVENT_PATH = eventPath;
      process.env.GITHUB_REPOSITORY = REPO;
      process.env.GITHUB_RUN_ID = "123456789";
      process.env.GITHUB_ACTOR = "octocat";
      github.context.eventName = "issue_comment";
      github.context.payload = payload;
      github.context.actor = "octocat";

      const context = parseGitHubContext();
      if (!isEntityContext(context) || !isIssueCommentEvent(context)) {
        throw new Error("expected parsed issue_comment entity context");
      }
      expect(context.isPR).toBe(true);
      expect(context.entityNumber).toBe(Number(PR_NUMBER));

      // Public seam used by tag/run preparation: must not throw TypeError on comment.id.
      const prepared = prepareContext(context, "999");
      expect(prepared.eventData.eventName).toBe("issue_comment");
      expect(prepared.triggerUsername).toBe("octocat");
      expect(prepared.triggerUserId).toBe(583231);
      if (prepared.eventData.eventName === "issue_comment") {
        expect(prepared.eventData.isPR).toBe(true);
        expect(prepared.eventData.commentId).toBe(String(payload.comment.id));
        expect(prepared.eventData.commentBody).toBe("@claude review");
      }

      const triggerTime = await resolveTriggerTimestamp(context, {} as never);
      expect(triggerTime).toBeDefined();
      expect(Number.isNaN(Date.parse(triggerTime!))).toBe(false);
      expect(Date.parse(triggerTime!)).toBe(
        Date.parse(payload.comment.created_at),
      );
      expect(Number.isNaN(Date.parse(payload.comment.updated_at))).toBe(false);
    } finally {
      github.context.payload = savedContext.payload;
      github.context.eventName = savedContext.eventName;
      github.context.actor = savedContext.actor;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("uses real API actor type and id for a bot dispatcher without hardcoding User/MEMBER", () => {
    const envInfo = createSmokeEnv({
      actor: { login: "release-bot[bot]", id: 424242, type: "Bot" },
      authorAssociation: "NONE",
    });
    const preflight = runPreflight(envInfo);
    expect(
      preflight.exitCode,
      `stdout:\n${preflight.stdout}\nstderr:\n${preflight.stderr}`,
    ).toBe(0);

    const payload = JSON.parse(
      readFileSync(join(envInfo.runnerTemp, "review-smoke-event.json"), "utf8"),
    );
    expect(payload.sender).toMatchObject({
      login: "release-bot[bot]",
      id: 424242,
      type: "Bot",
    });
    expect(payload.comment.user).toMatchObject({
      login: "release-bot[bot]",
      id: 424242,
      type: "Bot",
    });
    expect(payload.comment.author_association).toBe("NONE");
  });

  test("preflight fails cleanly without printing secrets when confirm_test_pr is false", () => {
    const envInfo = createSmokeEnv();
    const result = runScript(
      envInfo.preflight.run,
      { ...envInfo.baseEnv, CONFIRM_TEST_PR: "false" },
      envInfo.dir,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).not.toContain(GH_TOKEN_PLACEHOLDER);
    expect(result.stdout + result.stderr).not.toContain(
      "anthropic-key-must-not-leak-123",
    );
  });

  test("preflight passes a same-repository branch PR when the repository itself is a fork (head.repo.fork=true)", () => {
    const envInfo = createSmokeEnv();
    const prPath = join(envInfo.fixtures, "pr.json");
    const pr = JSON.parse(readFileSync(prPath, "utf8"));
    // Inside a forked repository, GitHub reports repo.fork=true for every branch,
    // even when head and base belong to the exact same repository full_name.
    pr.head.repo.fork = true;
    pr.base.repo.fork = true;
    writeFileSync(prPath, JSON.stringify(pr));

    const result = runPreflight(envInfo);
    expect(
      result.exitCode,
      `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    ).toBe(0);
    expect(result.stdout).toContain("Preflight OK");
    const eventPath = join(envInfo.runnerTemp, "review-smoke-event.json");
    expect(existsSync(eventPath)).toBe(true);
    const payload = JSON.parse(readFileSync(eventPath, "utf8"));
    expect(payload.issue.number).toBe(Number(PR_NUMBER));
    expect(result.stdout + result.stderr).not.toContain(GH_TOKEN_PLACEHOLDER);
    expect(result.stdout + result.stderr).not.toContain(
      "anthropic-key-must-not-leak-123",
    );
  });

  test("preflight exports REVIEW_EVENT_NAME and REVIEW_EVENT_PATH via GITHUB_ENV (not runner-overwritten GITHUB_EVENT_*)", () => {
    const envInfo = createSmokeEnv();
    const result = runPreflight(envInfo);
    expect(
      result.exitCode,
      `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    ).toBe(0);

    const eventPath = join(envInfo.runnerTemp, "review-smoke-event.json");
    expect(existsSync(eventPath)).toBe(true);
    expect(JSON.parse(readFileSync(eventPath, "utf8")).comment.body).toBe(
      "@claude review",
    );

    // Exact GITHUB_ENV entries: name and path only, never event contents/secrets.
    const githubEnvText = readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8");
    expect(githubEnvText).toBe(
      `REVIEW_EVENT_NAME=issue_comment\nREVIEW_EVENT_PATH=${eventPath}\n`,
    );

    const subsequentJobAndGithubEnv: Record<string, string> = {};
    for (const line of githubEnvText.trimEnd().split("\n")) {
      const idx = line.indexOf("=");
      subsequentJobAndGithubEnv[line.slice(0, idx)] = line.slice(idx + 1);
    }
    expect(subsequentJobAndGithubEnv.REVIEW_EVENT_NAME).toBe("issue_comment");
    expect(subsequentJobAndGithubEnv.REVIEW_EVENT_PATH).toBe(eventPath);
    expect(existsSync(subsequentJobAndGithubEnv.REVIEW_EVENT_PATH!)).toBe(true);
    expect(result.stdout + result.stderr).not.toContain(
      subsequentJobAndGithubEnv.REVIEW_EVENT_PATH!,
    );
  });

  test("preflight JSON drives real readEvent and runPrepareReview to run-full under ScriptHandler GITHUB_* override", async () => {
    const envInfo = createSmokeEnv();
    const preflight = runPreflight(envInfo);
    expect(preflight.exitCode).toBe(0);

    const eventPath = join(envInfo.runnerTemp, "review-smoke-event.json");
    // Mirror GitHub runner's WriteWebhookPayload: default GITHUB_EVENT_PATH file
    // holds the real workflow_dispatch webhook payload (no action/issue field).
    const defaultEventPath = join(
      envInfo.runnerTemp,
      "_github_workflow",
      "event.json",
    );
    mkdirSync(join(envInfo.runnerTemp, "_github_workflow"), {
      recursive: true,
    });
    writeFileSync(
      defaultEventPath,
      JSON.stringify({
        inputs: { pr_number: PR_NUMBER },
        repository: JSON.parse(
          readFileSync(join(envInfo.fixtures, "repo.json"), "utf8"),
        ),
        sender: { login: "octocat", type: "User" },
      }),
    );

    // Simulate ScriptHandler for Prepare Claude review (actions/runner v2.338.2):
    // 1. Merge global/job env plus preflight's GITHUB_ENV file.
    // 2. Apply composite embedded step env map (${{ env.X }} against env context).
    // 3. Apply IEnvironmentContextData overrides (GitHubContext yields
    //    GITHUB_EVENT_NAME/GITHUB_EVENT_PATH from github.event_name/event_path,
    //    ignoring step env overrides; see ScriptHandler.cs:290-300).
    const globalEnv: Record<string, string> = {
      ...envInfo.baseEnv,
      PATH: `${envInfo.binDir}:${process.env.PATH ?? ""}`,
      HOME: envInfo.dir,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_EVENT_PATH: defaultEventPath,
    };
    for (const line of readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8").split(
      "\n",
    )) {
      if (!line) continue;
      const idx = line.indexOf("=");
      globalEnv[line.slice(0, idx)] = line.slice(idx + 1);
    }

    const actionYaml = YAML.parse(
      readFileSync(join(root, "action.yml"), "utf8"),
    ) as Record<string, any>;
    const prepareStep = actionYaml.runs.steps.find(
      (step: Record<string, any>) => step.name === "Prepare Claude review",
    );
    const inputs: Record<string, string> = {
      review_mode: "observe",
      allow_fork_prs: "true",
      trigger_phrase: "@claude",
      ...Object.fromEntries(
        Object.entries(actionYaml.inputs as Record<string, any>).map(
          ([key, def]) => [key, String(def?.default ?? "")],
        ),
      ),
    };
    inputs.review_mode = "observe";
    inputs.allow_fork_prs = "true";
    inputs.trigger_phrase = "@claude";

    const stepEnv: Record<string, string> = { ...globalEnv };
    for (const [key, rawValue] of Object.entries(
      (prepareStep.env ?? {}) as Record<string, string>,
    )) {
      const expr = String(rawValue);
      const envMatch = expr.match(/^\$\{\{ env\.([A-Z_]+) \}\}$/);
      const inputMatch = expr.match(/^\$\{\{ inputs\.([a-z_]+) \}\}$/);
      if (envMatch) {
        stepEnv[key] = globalEnv[envMatch[1]!] ?? "";
      } else if (inputMatch) {
        stepEnv[key] = inputs[inputMatch[1]!] ?? "";
      } else {
        stepEnv[key] = expr;
      }
    }
    stepEnv.GITHUB_TOKEN = GH_TOKEN_PLACEHOLDER;
    stepEnv.REVIEW_STATE_DIR = join(envInfo.dir, "review-state");
    // ScriptHandler.cs:290-300 runtime context env override (after step env).
    stepEnv.GITHUB_EVENT_NAME = "workflow_dispatch";
    stepEnv.GITHUB_EVENT_PATH = defaultEventPath;

    // Fake `bun` shim on PATH runs a driver through real readEvent and
    // runPrepareReview with in-memory ports (no real GitHub API calls).
    const driverPath = join(envInfo.dir, "driver.ts");
    const driverOut = join(envInfo.dir, "driver-out.json");
    writeFileSync(
      driverPath,
      `
import { readFileSync, writeFileSync } from "node:fs";
import { readEvent } from ${JSON.stringify(join(root, "src/entrypoints/review-prepare.ts"))};
import { runPrepareReview } from ${JSON.stringify(join(root, "src/review/prepare-review.ts"))};
import { InMemoryGitHubPort, InMemoryGitPort, MemoryStateStore } from ${JSON.stringify(join(root, "test/review/fakes.ts"))};

const event = await readEvent();
const github = new InMemoryGitHubPort();
if (github.pr) github.pr = { ...github.pr, number: ${Number(PR_NUMBER)} };
const result = await runPrepareReview({
  github,
  git: new InMemoryGitPort(),
  store: new MemoryStateStore(),
  env: process.env,
  event,
  log: (message) => console.log(message),
});
const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
writeFileSync(process.env.DRIVER_OUT, JSON.stringify({
  eventName: event.name,
  eventAction: event.action,
  payloadAction: payload.action,
  eventPath: process.env.GITHUB_EVENT_PATH,
  stdoutShouldRun: result.outputs.should_run,
}));
`,
    );
    writeFileSync(
      join(envInfo.binDir, "bun"),
      `#!/usr/bin/env bash\nset -euo pipefail\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(driverPath)}\n`,
      { mode: 0o755 },
    );
    chmodSync(join(envInfo.binDir, "bun"), 0o755);
    stepEnv.PATH = `${envInfo.binDir}:${process.env.PATH ?? ""}`;
    stepEnv.GITHUB_ACTION_PATH = root;
    stepEnv.DRIVER_OUT = driverOut;

    const prepareRun = runScript(String(prepareStep.run), stepEnv, envInfo.dir);
    expect(
      prepareRun.exitCode,
      `stdout:\n${prepareRun.stdout}\nstderr:\n${prepareRun.stderr}`,
    ).toBe(0);
    expect(existsSync(driverOut)).toBe(true);
    const driverResult = JSON.parse(readFileSync(driverOut, "utf8"));
    expect(
      prepareRun.stdout + prepareRun.stderr,
      `driver saw ${JSON.stringify(driverResult)}`,
    ).toContain("reason=run-full");
    expect(driverResult).toMatchObject({
      eventName: "issue_comment",
      eventAction: "created",
      payloadAction: "created",
      eventPath,
      stdoutShouldRun: "true",
    });
  });

  test("preflight rejects a cross-repository head repo even when head.repo.fork is false", () => {
    const envInfo = createSmokeEnv();
    const prPath = join(envInfo.fixtures, "pr.json");
    const pr = JSON.parse(readFileSync(prPath, "utf8"));
    pr.head.repo = {
      full_name: "someone-else/claude-code-action",
      fork: false,
    };
    writeFileSync(prPath, JSON.stringify(pr));

    const result = runPreflight(envInfo);
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain("::error::");
    expect(result.stdout + result.stderr).toContain(
      "someone-else/claude-code-action",
    );
    expect(result.stdout + result.stderr).toContain(REPO);
    expect(
      existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
    ).toBe(false);
    // Rejected preflight never exports an event path to later steps.
    expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
    expect(result.stdout + result.stderr).not.toContain(GH_TOKEN_PLACEHOLDER);
    expect(result.stdout + result.stderr).not.toContain(
      "anthropic-key-must-not-leak-123",
    );
  });

  test("preflight rejects a cross-repository base repo even when head.repo.fork is false", () => {
    const envInfo = createSmokeEnv();
    const prPath = join(envInfo.fixtures, "pr.json");
    const pr = JSON.parse(readFileSync(prPath, "utf8"));
    pr.base.repo = { full_name: "upstream/other-repo", fork: false };
    writeFileSync(prPath, JSON.stringify(pr));

    const result = runPreflight(envInfo);
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain("::error::");
    expect(result.stdout + result.stderr).toContain("upstream/other-repo");
    expect(result.stdout + result.stderr).toContain(REPO);
    expect(
      existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
    ).toBe(false);
    expect(result.stdout + result.stderr).not.toContain(GH_TOKEN_PLACEHOLDER);
  });

  describe("every preflight guard runs in bash with mocked gh", () => {
    function expectRejectedBeforeEvent(envInfo: SmokeEnv, expected: string) {
      const result = runPreflight(envInfo);
      const combined = result.stdout + result.stderr;
      expect(
        result.exitCode,
        `expected rejection for ${expected}:\n${combined}`,
      ).toBe(1);
      expect(combined).toContain("::error::");
      expect(combined).toContain(expected);
      expect(combined).not.toContain("Preflight OK");
      expect(combined).not.toContain(GH_TOKEN_PLACEHOLDER);
      expect(combined).not.toContain("anthropic-key-must-not-leak-123");
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
      ).toBe(false);
      expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
      return combined;
    }

    test.each(["0", "-3", "abc", "12x", ""])(
      "rejects non-positive/non-integer pr_number=%p before any gh call",
      (prNumber) => {
        const envInfo = createSmokeEnv();
        const combined = expectRejectedBeforeEvent(
          { ...envInfo, baseEnv: { ...envInfo.baseEnv, PR_NUMBER: prNumber } },
          "pr_number must be a positive integer",
        );
        expect(combined).not.toContain("gh-calls");
        expect(existsSync(join(envInfo.fixtures, "gh-calls.log"))).toBe(false);
      },
    );

    test.each(["ANTHROPIC_API_KEY_CHECK", "ANTHROPIC_BASE_URL_CHECK"])(
      "rejects missing secret configuration (%s empty) before any gh call",
      (key) => {
        const envInfo = createSmokeEnv();
        expectRejectedBeforeEvent(
          { ...envInfo, baseEnv: { ...envInfo.baseEnv, [key]: "" } },
          "is not configured",
        );
        expect(existsSync(join(envInfo.fixtures, "gh-calls.log"))).toBe(false);
      },
    );

    test("rejects confirm_test_pr=true with non-exact string (e.g. TRUE) before any gh call", () => {
      const envInfo = createSmokeEnv();
      const result = runScript(
        envInfo.preflight.run,
        { ...envInfo.baseEnv, CONFIRM_TEST_PR: "TRUE" },
        envInfo.dir,
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain("confirm_test_pr=true");
      expect(existsSync(join(envInfo.fixtures, "gh-calls.log"))).toBe(false);
    });

    test.each([
      ["closed", "closed"],
      ["merged/closed state string", "merged"],
    ])("rejects PR with state=%s", (_label, state) => {
      const envInfo = createSmokeEnv();
      const prPath = join(envInfo.fixtures, "pr.json");
      const pr = JSON.parse(readFileSync(prPath, "utf8"));
      pr.state = state;
      writeFileSync(prPath, JSON.stringify(pr));
      expectRejectedBeforeEvent(envInfo, `state=${state}`);
    });

    test("rejects a draft PR even when state is open", () => {
      const envInfo = createSmokeEnv();
      const prPath = join(envInfo.fixtures, "pr.json");
      const pr = JSON.parse(readFileSync(prPath, "utf8"));
      pr.draft = true;
      writeFileSync(prPath, JSON.stringify(pr));
      expectRejectedBeforeEvent(envInfo, "draft=true");
    });

    test("rejects a fork head from another repository even when labels and secrets are present", () => {
      const envInfo = createSmokeEnv();
      const prPath = join(envInfo.fixtures, "pr.json");
      const pr = JSON.parse(readFileSync(prPath, "utf8"));
      pr.head.repo = {
        full_name: "someone-else/claude-code-action",
        fork: true,
      };
      writeFileSync(prPath, JSON.stringify(pr));
      const combined = expectRejectedBeforeEvent(
        envInfo,
        "cross-repository fork PRs are not allowed in review smoke",
      );
      expect(combined).toContain("someone-else/claude-code-action");
    });
  });

  describe("expected_head_sha immutable checkout binding", () => {
    function expectNoEventOrEnv(envInfo: SmokeEnv) {
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
      ).toBe(false);
      expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-head-before.sha")),
      ).toBe(false);
    }

    test("rejects a valid 40-hex expected_head_sha that differs from current PR .head.sha before snapshot/event/env writes", () => {
      const envInfo = createSmokeEnv();
      const differentSha = "f".repeat(40);
      const result = runScript(
        envInfo.preflight.run,
        { ...envInfo.baseEnv, EXPECTED_HEAD_SHA: differentSha },
        envInfo.dir,
      );
      const combined = result.stdout + result.stderr;
      expect(result.exitCode).toBe(1);
      expect(combined).toContain("::error::");
      expect(combined).toContain("expected_head_sha");
      expect(combined).not.toContain("Preflight OK");
      expect(combined).not.toContain(GH_TOKEN_PLACEHOLDER);
      expect(combined).not.toContain("anthropic-key-must-not-leak-123");
      expectNoEventOrEnv(envInfo);
    });

    test.each([
      "",
      "abc123",
      HEAD_SHA.slice(0, 39),
      `${HEAD_SHA}0`,
      "g".repeat(40),
      "main",
      `refs/pull/${PR_NUMBER}/head`,
      `${HEAD_SHA.slice(0, 39)}$`,
    ])(
      "rejects malformed expected_head_sha %p before any gh call",
      (badSha) => {
        const envInfo = createSmokeEnv();
        const result = runScript(
          envInfo.preflight.run,
          { ...envInfo.baseEnv, EXPECTED_HEAD_SHA: badSha },
          envInfo.dir,
        );
        const combined = result.stdout + result.stderr;
        expect(result.exitCode).toBe(1);
        expect(combined).toContain("::error::");
        expect(combined).toContain("expected_head_sha");
        expect(existsSync(join(envInfo.fixtures, "gh-calls.log"))).toBe(false);
        expectNoEventOrEnv(envInfo);
      },
    );

    test("rejects unset EXPECTED_HEAD_SHA and rejects when PR .head.sha field itself is not a full SHA", () => {
      const unsetEnv = createSmokeEnv();
      const unsetResult = runScript(
        unsetEnv.preflight.run,
        { ...unsetEnv.baseEnv, EXPECTED_HEAD_SHA: "" },
        unsetEnv.dir,
      );
      expect(unsetResult.exitCode).toBe(1);
      expectNoEventOrEnv(unsetEnv);

      const envInfo = createSmokeEnv();
      const prPath = join(envInfo.fixtures, "pr.json");
      const pr = JSON.parse(readFileSync(prPath, "utf8"));
      pr.head.sha = "abc123";
      writeFileSync(prPath, JSON.stringify(pr));
      const result = runPreflight(envInfo);
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain("::error::");
      expectNoEventOrEnv(envInfo);
    });

    test("normalizes uppercase hex input of the same SHA to the lowercase API head SHA", () => {
      const envInfo = createSmokeEnv();
      const result = runScript(
        envInfo.preflight.run,
        { ...envInfo.baseEnv, EXPECTED_HEAD_SHA: HEAD_SHA.toUpperCase() },
        envInfo.dir,
      );
      expect(
        result.exitCode,
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ).toBe(0);
      expect(result.stdout).toContain("Preflight OK");
    });

    test("workflow checks out the immutable expected_head_sha and verifies git HEAD before model steps", () => {
      const workflow = YAML.parse(
        readFileSync(join(root, ".github/workflows/review-smoke.yml"), "utf8"),
      ) as Record<string, any>;
      const input = workflow.on.workflow_dispatch.inputs.expected_head_sha;
      expect(input).toMatchObject({ required: true, type: "string" });

      const steps = workflow.jobs["review-smoke"].steps as WorkflowStep[];
      const names = steps.map((s) => s.name);
      const checkoutIdx = names.indexOf("Checkout pull request head");
      const verifyIdx = names.indexOf(
        "Verify checkout matches expected head SHA",
      );
      const reviewIdx = names.indexOf(
        "Claude Code Review (root action.yml review:true)",
      );
      expect(checkoutIdx).toBeGreaterThanOrEqual(0);
      expect(verifyIdx).toBeGreaterThan(checkoutIdx);
      expect(reviewIdx).toBeGreaterThan(verifyIdx);

      const checkout = steps[checkoutIdx]!;
      expect(checkout.with.ref).toBe("${{ inputs.expected_head_sha }}");
      expect(String(checkout.with.ref)).not.toContain("refs/pull/");
      expect(String(checkout.with["persist-credentials"])).toBe("false");

      const review = steps[reviewIdx]!;
      // Model step keeps default success() gating (no always()), so a failed
      // checkout verification prevents it from running.
      expect(String(review.if ?? "")).not.toContain("always()");

      const preflightEnv = steps.find((s) =>
        s.name?.startsWith("Validate dispatch"),
      )!.env;
      expect(preflightEnv.EXPECTED_HEAD_SHA).toBe(
        "${{ inputs.expected_head_sha }}",
      );
    });

    test("checkout verification script passes on exact git HEAD and blocks the model step on mismatch", () => {
      const envInfo = createSmokeEnv();
      const workflow = YAML.parse(
        readFileSync(join(root, ".github/workflows/review-smoke.yml"), "utf8"),
      ) as Record<string, any>;
      const steps = workflow.jobs["review-smoke"].steps as WorkflowStep[];
      const verify = steps.find(
        (s) => s.name === "Verify checkout matches expected head SHA",
      )!;
      expect(verify).toBeDefined();
      expect(String(verify.run)).not.toContain("${{");
      expect(verify.env.EXPECTED_HEAD_SHA).toBe(
        "${{ inputs.expected_head_sha }}",
      );

      writeFileSync(
        join(envInfo.binDir, "git"),
        '#!/usr/bin/env bash\nif [ "$1" = "rev-parse" ] && [ "$2" = "HEAD" ]; then printf "%s\\n" "$FAKE_GIT_HEAD"; else exit 2; fi\n',
        { mode: 0o755 },
      );
      chmodSync(join(envInfo.binDir, "git"), 0o755);

      const modelMarker = join(envInfo.dir, "model-step-ran");
      const chained = `${verify.run}\ntouch "${modelMarker}"\n`;

      const ok = runScript(
        chained,
        {
          ...envInfo.baseEnv,
          EXPECTED_HEAD_SHA: HEAD_SHA,
          FAKE_GIT_HEAD: HEAD_SHA,
        },
        envInfo.dir,
      );
      expect(ok.exitCode).toBe(0);
      expect(existsSync(modelMarker)).toBe(true);

      rmSync(modelMarker);
      const mismatch = runScript(
        chained,
        {
          ...envInfo.baseEnv,
          EXPECTED_HEAD_SHA: HEAD_SHA,
          FAKE_GIT_HEAD: "f".repeat(40),
        },
        envInfo.dir,
      );
      expect(mismatch.exitCode).toBe(1);
      expect(mismatch.stdout + mismatch.stderr).toContain("::error::");
      expect(existsSync(modelMarker)).toBe(false);
    });
  });

  describe("maintainer label trust boundary", () => {
    test("rejects when the PR lacks review-smoke-approved and never exports an event or leaks secrets", () => {
      const envInfo = createSmokeEnv({ trustLabelPresent: false });
      const result = runPreflight(envInfo);
      const combined = result.stdout + result.stderr;
      expect(combined).toContain("::error::");
      expect(combined).toContain(TRUST_LABEL);
      expect(combined).not.toContain(GH_TOKEN_PLACEHOLDER);
      expect(combined).not.toContain("anthropic-key-must-not-leak-123");
      expect(result.exitCode).toBe(1);
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
      ).toBe(false);
      expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
    });

    test("rejects when a regular write collaborator last applied the label", () => {
      const envInfo = createSmokeEnv({
        labelEvents: [
          {
            event: "labeled",
            label: { name: TRUST_LABEL },
            actor: { login: TRUST_LABEL_ACTOR },
          },
        ],
        labelActorPermission: "write",
      });
      const result = runPreflight(envInfo);
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain("::error::");
      expect(result.stdout + result.stderr).toContain(TRUST_LABEL_ACTOR);
      expect(result.stdout + result.stderr).toContain("write");
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
      ).toBe(false);
      expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
    });

    test.each(["maintain", "admin"])(
      "accepts when a %s actor applied the label, even if the dispatcher differs",
      (permission) => {
        const envInfo = createSmokeEnv({
          actor: { login: "write-dispatcher", id: 4242, type: "User" },
          labelActorPermission: permission,
        });
        const result = runPreflight(envInfo);
        expect(
          result.exitCode,
          `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        ).toBe(0);
        expect(result.stdout).toContain("Preflight OK");
        expect(
          existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
        ).toBe(true);
      },
    );

    test("rejects a label re-applied by a write user after an admin removed or previously added it", () => {
      const envInfo = createSmokeEnv({
        labelEvents: [
          {
            event: "labeled",
            label: { name: TRUST_LABEL },
            actor: { login: TRUST_LABEL_ACTOR },
          },
          { event: "unlabeled", label: { name: TRUST_LABEL } },
          {
            event: "labeled",
            label: { name: TRUST_LABEL },
            actor: { login: "write-relabeler" },
          },
        ],
      });
      writeFileSync(
        join(envInfo.fixtures, "user-permission-write-relabeler.json"),
        JSON.stringify({ permission: "write" }),
      );
      const result = runPreflight(envInfo);
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain("write-relabeler");
    });

    test("ignores labeled events for other labels", () => {
      const envInfo = createSmokeEnv({
        trustLabelPresent: false,
        labelEvents: [
          {
            event: "labeled",
            label: { name: "bug" },
            actor: { login: TRUST_LABEL_ACTOR },
          },
        ],
      });
      const result = runPreflight(envInfo);
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(TRUST_LABEL);
    });

    test("rejects cross-repository head PRs even when the label was applied by an admin", () => {
      const envInfo = createSmokeEnv({ labelActorPermission: "admin" });
      const prPath = join(envInfo.fixtures, "pr.json");
      const pr = JSON.parse(readFileSync(prPath, "utf8"));
      pr.head.repo = { full_name: "attacker/fork", fork: true };
      writeFileSync(prPath, JSON.stringify(pr));

      const result = runPreflight(envInfo);
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain("attacker/fork");
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
      ).toBe(false);
      expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
    });
  });
});

describe("review-smoke.yml label approval commit-time freshness", () => {
  function labeledEvent(createdAt: unknown, login = TRUST_LABEL_ACTOR) {
    return {
      event: "labeled",
      label: { name: TRUST_LABEL },
      actor: { login },
      ...(createdAt === undefined ? {} : { created_at: createdAt }),
    };
  }

  function expectFreshnessRejected(envInfo: SmokeEnv): string {
    const result = runPreflight(envInfo);
    const combined = result.stdout + result.stderr;
    expect(result.exitCode, `expected exit 1:\n${combined}`).toBe(1);
    expect(combined).toContain("::error::");
    expect(combined).not.toContain("Preflight OK");
    expect(
      existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
    ).toBe(false);
    expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
    return combined;
  }

  test("parses commit and label timestamps portably with jq (no GNU date -d)", () => {
    const { preflight } = loadSmokeSteps();
    expect(preflight.run).toContain("fromdateiso8601");
    expect(preflight.run).toContain("/commits/");
    expect(preflight.run).not.toContain("date -d");
    expect(preflight.run).not.toContain("${{");
  });

  test("rejects an old label applied before a new head commit's committer timestamp (ordinary push invalidates approval)", () => {
    const envInfo = createSmokeEnv({
      committerDate: "2026-12-30T15:00:00Z",
      labelEvents: [labeledEvent("2026-12-30T12:00:00Z")],
    });
    const combined = expectFreshnessRejected(envInfo);
    expect(combined).toContain(TRUST_LABEL);
    expect(
      readFileSync(join(envInfo.fixtures, "gh-calls.log"), "utf8"),
    ).toContain(`repos/${REPO}/commits/${HEAD_SHA}`);
  });

  test("rejects when label timestamp equals the commit committer timestamp (must be strictly later)", () => {
    const envInfo = createSmokeEnv({
      committerDate: "2026-12-30T12:00:00Z",
      labelEvents: [labeledEvent("2026-12-30T12:00:00Z")],
    });
    expectFreshnessRejected(envInfo);
  });

  test("passes when a maintainer/admin removes and re-applies the label after push", () => {
    const envInfo = createSmokeEnv({
      committerDate: "2026-12-30T15:00:00Z",
      labelActorPermission: "maintain",
      labelEvents: [
        {
          ...labeledEvent("2026-12-30T12:00:00Z"),
        },
        { event: "unlabeled", label: { name: TRUST_LABEL } },
        labeledEvent("2026-12-30T15:05:00Z"),
      ],
    });
    const result = runPreflight(envInfo);
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("Preflight OK");
    expect(
      existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
    ).toBe(true);
  });

  test("rejects when an older post-push admin label was superseded by a pre-push latest label timestamp", () => {
    // Latest labeled event is authoritative: even if an admin once labeled the
    // PR, a later labeling at/before the commit committer date fails closed.
    const envInfo = createSmokeEnv({
      committerDate: "2026-12-30T15:00:00Z",
      labelEvents: [
        labeledEvent("2026-12-30T15:10:00Z"),
        labeledEvent("2026-12-30T14:00:00Z"),
      ],
    });
    expectFreshnessRejected(envInfo);
  });

  test.each([
    ["missing created_at", undefined],
    ["null created_at", null],
    ["non-date created_at", "not-a-timestamp"],
    ["non-string created_at", 1798632300],
  ])("fails closed when latest labeled event has %s", (_label, createdAt) => {
    const envInfo = createSmokeEnv({
      labelEvents: [labeledEvent(createdAt)],
    });
    expectFreshnessRejected(envInfo);
  });

  test.each([
    ["invalid committer date", "invalid-date"],
    ["missing committer date", null],
  ])("fails closed when commit fixture has %s", (_label, committerDate) => {
    const envInfo = createSmokeEnv({
      committerDate: committerDate as string | null,
    });
    const combined = expectFreshnessRejected(envInfo);
    expect(combined).toContain("committer");
  });

  test("commit API failing all 3 attempts fails closed with 2 sleeps and no outputs", () => {
    const envInfo = createSmokeEnv();
    writeFileSync(join(envInfo.fixtures, "fail-commit"), "1");
    const combined = expectFreshnessRejected(envInfo);
    expect(combined).toContain("Could not load commit");
    const log = readFileSync(join(envInfo.fixtures, "gh-calls.log"), "utf8");
    expect(
      log.split("\n").filter((l) => l.startsWith(`repos/${REPO}/commits/`))
        .length,
    ).toBe(3);
    expect(
      readFileSync(join(envInfo.fixtures, "sleep-calls.log"), "utf8")
        .split("\n")
        .filter(Boolean),
    ).toHaveLength(2);
  });
});

describe("review-smoke.yml preflight maintainer gate fail-closed", () => {
  function expectFailClosedNoOutputs(envInfo: SmokeEnv): string {
    const result = runPreflight(envInfo);
    const combined = result.stdout + result.stderr;
    expect(result.exitCode, `expected fail-closed exit 1:\n${combined}`).toBe(
      1,
    );
    expect(combined).toContain("::error::");
    expect(combined).not.toContain("Preflight OK");
    expect(combined).not.toContain(GH_TOKEN_PLACEHOLDER);
    expect(combined).not.toContain("anthropic-key-must-not-leak-123");
    expect(
      existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
    ).toBe(false);
    expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toBe("");
    return combined;
  }

  function countGhCalls(
    fixtures: string,
    predicate: (line: string) => boolean,
  ): number {
    const log = join(fixtures, "gh-calls.log");
    if (!existsSync(log)) return 0;
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "" && predicate(line)).length;
  }

  function readSleepCount(fixtures: string): number {
    const log = join(fixtures, "sleep-calls.log");
    if (!existsSync(log)) return 0;
    return readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  }

  test("permission lookup failing all 3 attempts fails closed with 2 sleeps and no outputs (never defaults to admin)", () => {
    const envInfo = createSmokeEnv({
      actor: { login: "write-user", id: 99, type: "User" },
      labelActorPermission: "write",
    });
    writeFileSync(join(envInfo.fixtures, "fail-permission"), "1");
    const combined = expectFailClosedNoOutputs(envInfo);
    expect(combined).toContain(TRUST_LABEL);
    expect(
      countGhCalls(envInfo.fixtures, (l) => l.includes("/permission")),
    ).toBe(3);
    expect(readSleepCount(envInfo.fixtures)).toBe(2);
  });

  test("permission API returning JSON without permission or non-maintainer roles fails closed", () => {
    const missingField = createSmokeEnv();
    writeFileSync(
      join(missingField.fixtures, `user-permission-${TRUST_LABEL_ACTOR}.json`),
      JSON.stringify({ message: "Not Found" }),
    );
    expectFailClosedNoOutputs(missingField);
    expect(readSleepCount(missingField.fixtures)).toBe(0);

    for (const permission of ["triage", "read", "none"]) {
      const envInfo = createSmokeEnv({ labelActorPermission: permission });
      const combined = expectFailClosedNoOutputs(envInfo);
      expect(combined).toContain(permission);
    }
  });

  test("events API failing all 3 attempts fails closed before permission lookup or any output writes", () => {
    const envInfo = createSmokeEnv();
    writeFileSync(join(envInfo.fixtures, "fail-events"), "1");
    expectFailClosedNoOutputs(envInfo);
    expect(
      countGhCalls(envInfo.fixtures, (l) =>
        l.includes(`/issues/${PR_NUMBER}/events`),
      ),
    ).toBe(3);
    expect(
      countGhCalls(envInfo.fixtures, (l) => l.includes("/permission")),
    ).toBe(0);
    expect(readSleepCount(envInfo.fixtures)).toBe(2);
  });

  test("users API failing all 3 attempts fails closed before label gate or any output writes", () => {
    const envInfo = createSmokeEnv();
    writeFileSync(join(envInfo.fixtures, "fail-users"), "1");
    const combined = expectFailClosedNoOutputs(envInfo);
    expect(combined).toContain(
      `Could not load user ${envInfo.baseEnv.GITHUB_ACTOR}`,
    );
    expect(countGhCalls(envInfo.fixtures, (l) => l.startsWith("users/"))).toBe(
      3,
    );
    expect(readSleepCount(envInfo.fixtures)).toBe(2);
  });

  test("fails closed when label is present on PR but issue events contain no labeled event for it", () => {
    const envInfo = createSmokeEnv({ labelEvents: [] });
    const combined = expectFailClosedNoOutputs(envInfo);
    expect(combined).toContain("labeled actor");
    expect(
      countGhCalls(envInfo.fixtures, (l) => l.includes("/permission")),
    ).toBe(0);
  });

  test.each([
    ["missing actor field", {}],
    ["empty actor login", { login: "" }],
    ["null actor", null],
  ])(
    "fails closed when latest labeled event has invalid actor (%s)",
    (_label, actor) => {
      const envInfo = createSmokeEnv({
        labelEvents: [
          { event: "labeled", label: { name: TRUST_LABEL }, actor },
        ],
      });
      expectFailClosedNoOutputs(envInfo);
      expect(
        countGhCalls(envInfo.fixtures, (l) => l.includes("/permission")),
      ).toBe(0);
    },
  );

  test.each([
    "evil user",
    "foo/bar",
    "$(id)",
    'a";id;"',
    "-leadinghyphen",
    "bad`id`",
  ])(
    "rejects unsafe latest labeled actor login %p before interpolating it into any URL",
    (login) => {
      const envInfo = createSmokeEnv({
        labelEvents: [
          { event: "labeled", label: { name: TRUST_LABEL }, actor: { login } },
        ],
      });
      expectFailClosedNoOutputs(envInfo);
      expect(
        countGhCalls(envInfo.fixtures, (l) => l.includes("/permission")),
      ).toBe(0);
    },
  );

  test("still accepts admin/maintain label actors alongside the fail-closed cases (control)", () => {
    for (const permission of ["admin", "maintain"]) {
      const envInfo = createSmokeEnv({ labelActorPermission: permission });
      const result = runPreflight(envInfo);
      expect(result.exitCode).toBe(0);
      expect(
        existsSync(join(envInfo.runnerTemp, "review-smoke-event.json")),
      ).toBe(true);
      expect(readFileSync(envInfo.baseEnv.GITHUB_ENV!, "utf8")).toContain(
        "REVIEW_EVENT_NAME=issue_comment",
      );
    }
  });
});
function runAssertScenario(options: {
  mode?: "observe" | "enforce";
  outcome: string;
  verdict: string;
  round?: string;
  importantCount?: string;
  preSticky?: { headSha: string; round: number } | null;
  postSticky?: { headSha?: string; round?: number } | null | "unchanged";
  headAfter?: string;
  envOverrides?: Record<string, string>;
}): { exitCode: number; stdout: string; stderr: string } {
  const envInfo = createSmokeEnv();
  if (options.preSticky) {
    writeFileSync(
      join(envInfo.fixtures, "comments.json"),
      JSON.stringify([
        {
          id: 501,
          user: { login: "github-actions[bot]", type: "Bot" },
          updated_at: "2026-12-31T02:00:00Z",
          body: makeStickyBody(
            options.preSticky.headSha,
            options.preSticky.round,
          ),
        },
      ]),
    );
  } else {
    writeFileSync(join(envInfo.fixtures, "comments.json"), "[]");
  }

  const pre = runPreflight(envInfo);
  expect(pre.exitCode, `preflight failed:\n${pre.stdout}\n${pre.stderr}`).toBe(
    0,
  );

  const headAfter = options.headAfter ?? HEAD_SHA;
  if (headAfter !== HEAD_SHA) {
    const prJson = JSON.parse(
      readFileSync(join(envInfo.fixtures, "pr.json"), "utf8"),
    );
    prJson.head.sha = headAfter;
    writeFileSync(join(envInfo.fixtures, "pr.json"), JSON.stringify(prJson));
  }

  if (options.postSticky !== "unchanged") {
    if (options.postSticky === null) {
      writeFileSync(join(envInfo.fixtures, "comments.json"), "[]");
    } else {
      const round = options.postSticky?.round ?? Number(options.round ?? "1");
      const headSha = options.postSticky?.headSha ?? HEAD_SHA;
      writeFileSync(
        join(envInfo.fixtures, "comments.json"),
        JSON.stringify([
          {
            id: 501,
            user: { login: "github-actions[bot]", type: "Bot" },
            updated_at: "2026-12-31T02:30:00Z",
            body: makeStickyBody(headSha, round),
          },
        ]),
      );
    }
  }

  const assertEnv: Record<string, string> = {
    ...envInfo.baseEnv,
    ACTION_OUTCOME: options.outcome,
    VERDICT: options.verdict,
    ROUND: options.round ?? "1",
    IMPORTANT_COUNT: options.importantCount ?? "0",
    REVIEW_MODE_INPUT: options.mode ?? "observe",
    ...options.envOverrides,
  };
  const result = runScript(envInfo.assertStep.run, assertEnv, envInfo.dir);
  const combined = result.stdout + result.stderr;
  expect(combined).not.toContain(GH_TOKEN_PLACEHOLDER);
  expect(combined).not.toContain("anthropic-key-must-not-leak-123");
  return result;
}

describe("review-smoke.yml final assert gating and sticky verification", () => {
  test("review step delegates job verdict to assert via continue-on-error and assert wires step outputs through env", () => {
    const { review, assertStep } = loadSmokeSteps();
    expect(review["continue-on-error"]).toBe(true);
    expect(assertStep.if).toBe("always()");
    expect(assertStep.env.ACTION_OUTCOME).toBe("${{ steps.review.outcome }}");
    expect(assertStep.env.VERDICT).toBe(
      "${{ steps.review.outputs.review_verdict || 'error' }}",
    );
    expect(assertStep.env.ROUND).toBe(
      "${{ steps.review.outputs.review_round || '0' }}",
    );
    expect(assertStep.env.IMPORTANT_COUNT).toBe(
      "${{ steps.review.outputs.review_important_count || '0' }}",
    );
    expect(assertStep.env.REVIEW_MODE_INPUT).toBe("${{ inputs.review_mode }}");
    expect(assertStep.env.PR_NUMBER).toBe("${{ inputs.pr_number }}");
    expect(assertStep.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(assertStep.run).not.toContain("${{");
    const { preflight } = loadSmokeSteps();
    expect(preflight.run).not.toContain("${{");
  });

  test("passes on observe pass/fail/escalated with outcome success and fresh sticky on current head", () => {
    for (const [verdict, importantCount] of [
      ["pass", "0"],
      ["fail", "2"],
      ["escalated", "1"],
    ] as const) {
      const res = runAssertScenario({
        mode: "observe",
        outcome: "success",
        verdict,
        round: "1",
        importantCount,
      });
      expect(res.exitCode, `${verdict}: ${res.stdout}\n${res.stderr}`).toBe(0);
      expect(res.stdout).toContain("Smoke PASSED");
    }
  });

  test("passes on enforce pass with outcome success", () => {
    const res = runAssertScenario({
      mode: "enforce",
      outcome: "success",
      verdict: "pass",
      round: "1",
      importantCount: "0",
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Smoke PASSED");
  });

  test("fails when enforce verdict fail or escalated with open Important exits zero instead of gating", () => {
    for (const verdict of ["fail", "escalated"]) {
      for (const importantCount of ["1", "3"]) {
        const res = runAssertScenario({
          mode: "enforce",
          outcome: "success",
          verdict,
          round: "2",
          importantCount,
        });
        expect(
          res.exitCode,
          `expected reverse findings-gate rejection for ${verdict}/${importantCount} with outcome success, got 0:\n${res.stdout}`,
        ).toBe(1);
        expect(res.stdout).not.toContain("Smoke PASSED");
        expect(res.stdout + res.stderr).toContain("::error::");
      }
    }

    // Controls: escalated without open Important legitimately exits 0 even in
    // enforce, and enforce findings gate non-zero / observe non-zero semantics
    // remain unchanged (covered above and below).
    const escalatedNoOpen = runAssertScenario({
      mode: "enforce",
      outcome: "success",
      verdict: "escalated",
      round: "3",
      importantCount: "0",
    });
    expect(escalatedNoOpen.exitCode).toBe(0);
    expect(escalatedNoOpen.stdout).toContain("Smoke PASSED");
  });

  test("accepts non-zero review outcome only for enforce findings-gate verdicts backed by open Important", () => {
    const failGate = runAssertScenario({
      mode: "enforce",
      outcome: "failure",
      verdict: "fail",
      round: "1",
      importantCount: "2",
    });
    expect(failGate.exitCode, failGate.stdout + failGate.stderr).toBe(0);
    expect(failGate.stdout).toContain("Smoke PASSED");

    const escalatedGate = runAssertScenario({
      mode: "enforce",
      outcome: "failure",
      verdict: "escalated",
      round: "3",
      importantCount: "1",
    });
    expect(
      escalatedGate.exitCode,
      escalatedGate.stdout + escalatedGate.stderr,
    ).toBe(0);
    expect(escalatedGate.stdout).toContain("Smoke PASSED");

    const rejected: Array<Parameters<typeof runAssertScenario>[0]> = [
      // observe must complete with outcome success even for findings verdicts.
      {
        mode: "observe",
        outcome: "failure",
        verdict: "fail",
        importantCount: "1",
      },
      {
        mode: "observe",
        outcome: "failure",
        verdict: "pass",
        importantCount: "0",
      },
      // runtime / config / non-success run conclude as error verdict with failure outcome.
      {
        mode: "enforce",
        outcome: "failure",
        verdict: "error",
        importantCount: "0",
      },
      {
        mode: "observe",
        outcome: "failure",
        verdict: "error",
        importantCount: "0",
      },
      // pass verdict must never pair with a failed review step outcome.
      {
        mode: "enforce",
        outcome: "failure",
        verdict: "pass",
        importantCount: "0",
      },
      // escalated without open Important exits 0 in enforce, so outcome failure is not the findings gate.
      {
        mode: "enforce",
        outcome: "failure",
        verdict: "escalated",
        importantCount: "0",
      },
      {
        mode: "enforce",
        outcome: "failure",
        verdict: "fail",
        importantCount: "0",
      },
      // skipped/cancelled review outcomes never pass.
      {
        mode: "observe",
        outcome: "skipped",
        verdict: "pass",
        importantCount: "0",
      },
      {
        mode: "enforce",
        outcome: "cancelled",
        verdict: "fail",
        importantCount: "1",
      },
      // skipped verdict is never a smoke pass.
      {
        mode: "observe",
        outcome: "success",
        verdict: "skipped",
        importantCount: "0",
      },
      {
        mode: "enforce",
        outcome: "success",
        verdict: "skipped",
        importantCount: "0",
      },
    ];
    for (const scenario of rejected) {
      const res = runAssertScenario(scenario);
      expect(
        res.exitCode,
        `expected failure for ${JSON.stringify(scenario)} but got 0:\n${res.stdout}`,
      ).toBe(1);
      expect(res.stdout + res.stderr).not.toContain("Smoke PASSED");
      expect(res.stdout + res.stderr).toContain("::error::");
    }
  });

  test("rejects skipped/error verdicts and invalid rounds", () => {
    for (const verdict of ["skipped", "error", "", "unknown"]) {
      const res = runAssertScenario({
        outcome: "success",
        verdict,
        round: "1",
      });
      expect(res.exitCode).toBe(1);
      expect(res.stdout + res.stderr).not.toContain("Smoke PASSED");
    }
    for (const round of ["0", "-1", "abc", ""]) {
      const res = runAssertScenario({
        outcome: "success",
        verdict: "pass",
        round,
      });
      expect(res.exitCode).toBe(1);
    }
  });

  test("fails when sticky Review Ledger is missing even if verdict/round claim completion", () => {
    for (const verdict of ["pass", "fail", "escalated"]) {
      const res = runAssertScenario({
        outcome: "success",
        verdict,
        round: "1",
        postSticky: null,
      });
      expect(res.exitCode, `expected failure for ${verdict}`).toBe(1);
      expect(res.stdout).not.toContain("Smoke PASSED");
      expect(res.stdout + res.stderr).toContain("::error::");
    }
  });

  test("fails when pre-existing sticky was not updated by this run", () => {
    const res = runAssertScenario({
      outcome: "success",
      verdict: "pass",
      round: "1",
      preSticky: { headSha: HEAD_SHA, round: 1 },
      postSticky: "unchanged",
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toContain("Smoke PASSED");
    expect(res.stdout + res.stderr).toContain("::error::");
  });

  test("passes when a pre-existing sticky is updated to this run's new round", () => {
    const res = runAssertScenario({
      outcome: "success",
      verdict: "pass",
      round: "2",
      preSticky: { headSha: HEAD_SHA, round: 1 },
      postSticky: { headSha: HEAD_SHA, round: 2 },
    });
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain("Smoke PASSED");
  });

  test("fails when sticky ledger head or round does not match current PR head and review_round", () => {
    const wrongRound = runAssertScenario({
      outcome: "success",
      verdict: "pass",
      round: "2",
      postSticky: { headSha: HEAD_SHA, round: 1 },
    });
    expect(wrongRound.exitCode).toBe(1);
    expect(wrongRound.stdout).not.toContain("Smoke PASSED");

    const otherHead = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const wrongHead = runAssertScenario({
      outcome: "success",
      verdict: "pass",
      round: "1",
      postSticky: { headSha: otherHead, round: 1 },
    });
    expect(wrongHead.exitCode).toBe(1);
    expect(wrongHead.stdout).not.toContain("Smoke PASSED");
  });

  test("fails when PR head moved during the smoke run", () => {
    const res = runAssertScenario({
      outcome: "success",
      verdict: "pass",
      round: "1",
      headAfter: "cccccccccccccccccccccccccccccccccccccccc",
    });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toContain("Smoke PASSED");
  });

  test("never interpolates untrusted structured outputs into shell", () => {
    const envInfo = createSmokeEnv();
    const marker = join(envInfo.dir, "injected");
    const malicious = `pass$(touch ${marker})`;
    const res = runScript(
      envInfo.assertStep.run,
      {
        ...envInfo.baseEnv,
        ACTION_OUTCOME: "success",
        VERDICT: malicious,
        ROUND: `1$(touch ${marker})`,
        IMPORTANT_COUNT: "0",
        REVIEW_MODE_INPUT: "observe",
      },
      envInfo.dir,
    );
    expect(res.exitCode).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });
});
