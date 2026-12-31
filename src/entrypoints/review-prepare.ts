import * as core from "@actions/core";
import { readFile } from "node:fs/promises";
import { OctokitGitHubAdapter } from "../review/adapters/octokit-github";
import { GitCliAdapter } from "../review/adapters/git-cli";
import { StateFileStore } from "../review/adapters/state-file";
import { parsePrepareEnv, parsePublishEnv } from "../review/config";
import { asRecord, asString, asStringOrUndefined } from "../review/json";
import type { ReviewEventInput } from "../review/prepare-review";
import {
  formatGateDecisionLine,
  runPrepareReview,
} from "../review/prepare-review";

export async function readEvent(): Promise<ReviewEventInput> {
  const name = process.env.GITHUB_EVENT_NAME || "";
  let payload = asRecord({});
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      payload = asRecord(JSON.parse(await readFile(eventPath, "utf8")));
    } catch (error) {
      core.warning(`Could not parse GitHub event payload: ${String(error)}`);
    }
  }
  const senderLogin = asStringOrUndefined(asRecord(payload.sender).login);
  return {
    name,
    action: asStringOrUndefined(payload.action),
    actor: process.env.GITHUB_ACTOR || senderLogin || undefined,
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
  const owner = asString(asRecord(repository.owner).login) || fromEnv[0] || "";
  const repo = asString(repository.name) || fromEnv[1] || "";
  const pullNumber =
    asRecord(payload.pull_request).number ??
    asRecord(payload.issue).number ??
    0;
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
  const store = new StateFileStore(parsePrepareEnv(env).stateDir);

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
    core.info(formatGateDecisionLine({ shouldRun: false, reason: "error" }));
    core.setOutput("should_run", "false");
    core.setOutput("prompt", "");
    core.setOutput("claude_args", "");
    core.setOutput("review_mode", parsePublishEnv(env).mode);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
