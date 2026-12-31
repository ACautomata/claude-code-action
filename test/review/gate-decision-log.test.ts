import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  formatGateDecisionLine,
  runPrepareReview,
} from "../../src/review/prepare-review";
import type { ReviewEventInput } from "../../src/review/prepare-review";
import {
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  makeIssueCommentEvent,
  MemoryStateStore,
} from "./fakes";

function baseEnv(): Record<string, string> {
  return {
    GITHUB_REPOSITORY: "owner/repo",
    REVIEW_MODE: "observe",
    ALLOW_FORK_PRS: "false",
  };
}

describe("prepare review gate decision logging", () => {
  test("formatGateDecisionLine renders the documented Review gate decision contract", async () => {
    const line = formatGateDecisionLine({
      shouldRun: false,
      reason: "error",
    });
    expect(line).toBe("Review gate decision: shouldRun=false reason=error");

    const logs: string[] = [];
    await runPrepareReview({
      github: new InMemoryGitHubPort(),
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: baseEnv(),
      event: makeEventPayload({ action: "synchronize" }),
      log: (message) => logs.push(message),
    });
    const emitted = logs.filter((entry) =>
      entry.startsWith("Review gate decision:"),
    );
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toBe(
      formatGateDecisionLine({ shouldRun: false, reason: "unsubscribed" }),
    );
  });

  test("logs a clear shouldRun and reason line for an unsubscribed skip", async () => {
    const github = new InMemoryGitHubPort();
    github.pr = github.pr ? { ...github.pr, labels: [] } : github.pr;
    const logs: string[] = [];

    const result = await runPrepareReview({
      github,
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: baseEnv(),
      event: makeEventPayload({ action: "synchronize" }),
      log: (message) => logs.push(message),
    });

    expect(result.outputs.should_run).toBe("false");
    expect(result.exitCode).toBe(0);
    const decisionLines = logs.filter((line) => line.includes("shouldRun="));
    expect(decisionLines).toHaveLength(1);
    expect(decisionLines[0]).toContain("shouldRun=false");
    expect(decisionLines[0]).toContain("reason=unsubscribed");
  });

  test("logs Review gate input event and action without payload or secrets", async () => {
    const commentLogs: string[] = [];
    const commentEvent = makeIssueCommentEvent({
      action: "edited",
      body: "SECRET_BODY_DO_NOT_LOG",
    });
    await runPrepareReview({
      github: new InMemoryGitHubPort(),
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: { ...baseEnv(), GITHUB_TOKEN: "SECRET_TOKEN_DO_NOT_LOG" },
      event: commentEvent,
      log: (message) => commentLogs.push(message),
    });
    expect(commentLogs).toContain(
      "Review gate input: event=issue_comment action=edited",
    );

    const prLogs: string[] = [];
    await runPrepareReview({
      github: new InMemoryGitHubPort(),
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: baseEnv(),
      event: makeEventPayload({ action: "opened" }),
      log: (message) => prLogs.push(message),
    });
    expect(prLogs).toContain(
      "Review gate input: event=pull_request action=opened",
    );

    const dispatchLogs: string[] = [];
    const dispatchEvent: ReviewEventInput = {
      name: "workflow_dispatch",
      actor: "alice",
      repository: "owner/repo",
      payload: { inputs: { SECRET: "SECRET_INPUT_DO_NOT_LOG" } },
    };
    await runPrepareReview({
      github: new InMemoryGitHubPort(),
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: baseEnv(),
      event: dispatchEvent,
      log: (message) => dispatchLogs.push(message),
    });
    expect(dispatchLogs).toContain(
      "Review gate input: event=workflow_dispatch action=unset",
    );

    for (const line of [...commentLogs, ...prLogs, ...dispatchLogs]) {
      expect(line).not.toContain("SECRET_BODY_DO_NOT_LOG");
      expect(line).not.toContain("SECRET_TOKEN_DO_NOT_LOG");
      expect(line).not.toContain("SECRET_INPUT_DO_NOT_LOG");
    }
  });

  test("logs a gate decision line on a run decision, config error and load failure", async () => {
    const runLogs: string[] = [];
    const runResult = await runPrepareReview({
      github: new InMemoryGitHubPort(),
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: baseEnv(),
      event: makeEventPayload({ action: "opened" }),
      log: (message) => runLogs.push(message),
    });
    expect(runResult.outputs.should_run).toBe("true");
    const runDecisionLines = runLogs.filter((line) =>
      line.includes("shouldRun="),
    );
    expect(runDecisionLines).toHaveLength(1);
    expect(runDecisionLines[0]).toContain("shouldRun=true");
    expect(runDecisionLines[0]).toContain("reason=");

    const configLogs: string[] = [];
    const configResult = await runPrepareReview({
      github: new InMemoryGitHubPort(),
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: { ...baseEnv(), REVIEW_MODE: "bogus" },
      event: makeEventPayload({ action: "opened" }),
      log: (message) => configLogs.push(message),
    });
    expect(configResult.outputs.should_run).toBe("false");
    const configDecisionLines = configLogs.filter((line) =>
      line.includes("shouldRun="),
    );
    expect(configDecisionLines).toHaveLength(1);
    expect(configDecisionLines[0]).toContain("shouldRun=false");
    expect(configDecisionLines[0]).toContain("reason=config-error");

    const failingGithub = new InMemoryGitHubPort();
    failingGithub.pr = null;
    const errorLogs: string[] = [];
    const errorResult = await runPrepareReview({
      github: failingGithub,
      git: new InMemoryGitPort(),
      store: new MemoryStateStore(),
      env: baseEnv(),
      event: makeEventPayload({ action: "opened" }),
      log: (message) => errorLogs.push(message),
    });
    expect(errorResult.outputs.should_run).toBe("false");
    const errorDecisionLines = errorLogs.filter((line) =>
      line.includes("shouldRun="),
    );
    expect(errorDecisionLines).toHaveLength(1);
    expect(errorDecisionLines[0]).toContain("shouldRun=false");
    expect(errorDecisionLines[0]).toContain("reason=error");
  });

  test("review-prepare entrypoint exits non-zero and logs gate reason=error on unexpected throw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "review-prepare-catch-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json({ message: "Resource not accessible" }, { status: 403 }),
    });
    try {
      // Make REVIEW_STATE_DIR unwritable by placing a regular file on its parent path.
      const blockerFile = join(dir, "blocker");
      writeFileSync(blockerFile, "not a directory");
      const stateDir = join(blockerFile, "state");
      const eventPath = join(dir, "event.json");
      writeFileSync(
        eventPath,
        JSON.stringify({
          action: "created",
          repository: {
            name: "repo",
            owner: { login: "owner" },
            default_branch: "main",
          },
          issue: { number: 7, user: { login: "alice", type: "User" } },
          comment: { body: "hello", user: { login: "alice" } },
          sender: { login: "alice", type: "User" },
        }),
      );
      const outputPath = join(dir, "output");
      writeFileSync(outputPath, "");

      const child = Bun.spawn(
        [
          process.execPath,
          "run",
          join(import.meta.dir, "../../src/entrypoints/review-prepare.ts"),
        ],
        {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: process.env.PATH ?? "",
            HOME: dir,
            GITHUB_EVENT_NAME: "issue_comment",
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_REPOSITORY: "owner/repo",
            GITHUB_ACTOR: "alice",
            GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
            GITHUB_TOKEN: "token",
            GITHUB_OUTPUT: outputPath,
            REVIEW_MODE: "observe",
            REVIEW_STATE_DIR: stateDir,
          },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);

      expect(exitCode, `stdout:\n${stdout}\nstderr:\n${stderr}`).not.toBe(0);
      expect(stdout).toContain(
        formatGateDecisionLine({ shouldRun: false, reason: "error" }),
      );
      expect(stdout).toContain("shouldRun=false");
      expect(stdout).toContain("reason=error");
      const outputs = Object.fromEntries(
        [
          ...readFileSync(outputPath, "utf8").matchAll(
            /^([^=\n]+?)(?:=|<<(\S+)\n)(.*)$(?:\n\2$)?/gm,
          ),
        ].map(([, name, , value]) => [name, value]),
      );
      expect(outputs.should_run).toBe("false");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
