import * as core from "@actions/core";
import { readFile } from "node:fs/promises";
import { OctokitGitHubAdapter } from "../review/adapters/octokit-github";
import { GitCliAdapter } from "../review/adapters/git-cli";
import { StateFileStore } from "../review/adapters/state-file";
import type { ReviewEventInput } from "../review/prepare-review";
import { runPrepareReview } from "../review/prepare-review";
import { stateDirFromEnv } from "../review/state";

type AnyRecord = Record<string, any>;

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === "object" ? (value as AnyRecord) : {};
}

async function readEvent(): Promise<ReviewEventInput> {
  const name = process.env.GITHUB_EVENT_NAME || "";
  let payload: AnyRecord = {};
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      payload = asRecord(JSON.parse(await readFile(eventPath, "utf8")));
    } catch (error) {
      core.warning(`Could not parse GitHub event payload: ${String(error)}`);
    }
  }
  return {
    name,
    action: typeof payload.action === "string" ? payload.action : undefined,
    actor:
      process.env.GITHUB_ACTOR ||
      (typeof asRecord(payload.sender).login === "string"
        ? String(asRecord(payload.sender).login)
        : undefined),
    repository: process.env.GITHUB_REPOSITORY,
    payload,
  };
}

function repoCoordinates(event: ReviewEventInput): {
  owner: string;
  repo: string;
  pullNumber: number;
} {
  const payload = asRecord(event.payload);
  const repository = asRecord(payload.repository);
  const fromEnv = (
    event.repository ??
    process.env.GITHUB_REPOSITORY ??
    ""
  ).split("/");
  const owner = String(repository.owner?.login ?? fromEnv[0] ?? "");
  const repo = String(repository.name ?? fromEnv[1] ?? "");
  const pullNumber = payload.pull_request?.number ?? payload.issue?.number ?? 0;
  return {
    owner,
    repo,
    pullNumber: typeof pullNumber === "number" ? pullNumber : 0,
  };
}

async function main(): Promise<void> {
  const env = process.env;
  const event = await readEvent();
  const { owner, repo, pullNumber } = repoCoordinates(event);
  const token = env.GITHUB_TOKEN || "";
  const github = new OctokitGitHubAdapter({
    token,
    owner,
    repo,
    pullNumber,
  });
  const git = new GitCliAdapter();
  const store = new StateFileStore(stateDirFromEnv(env));

  try {
    const result = await runPrepareReview({
      github,
      git,
      store,
      env,
      event,
      clock: { now: () => new Date().toISOString() },
      log: (message) => core.info(message),
    });
    for (const warning of result.warnings) {
      core.warning(warning);
    }
    core.setOutput("should_run", result.outputs.should_run);
    core.setOutput("prompt", result.outputs.prompt);
    core.setOutput("claude_args", result.outputs.claude_args);
    core.setOutput("review_mode", result.outputs.review_mode);
  } catch (error) {
    core.warning(
      `Review preparation failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
    );
    core.setOutput("should_run", "false");
    core.setOutput("prompt", "");
    core.setOutput("claude_args", "");
    core.setOutput(
      "review_mode",
      env.REVIEW_MODE === "enforce" ? "enforce" : "observe",
    );
  }
}

if (import.meta.main) {
  await main();
}
