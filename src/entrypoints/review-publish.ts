import * as core from "@actions/core";
import { appendFile } from "node:fs/promises";
import { redactSecrets } from "../github/utils/sanitizer";
import { OctokitGitHubAdapter } from "../review/adapters/octokit-github";
import { StateFileStore } from "../review/adapters/state-file";
import { parsePublishEnv } from "../review/config";
import { emptyLedger } from "../review/ledger";
import { runPublishReview } from "../review/publish-review";

function fallbackLedger(): string {
  return JSON.stringify(emptyLedger());
}

async function main(): Promise<void> {
  const env = process.env;
  const publishEnv = parsePublishEnv(env);
  const store = new StateFileStore(publishEnv.stateDir);
  const preState = await store.read().catch(() => null);
  const [envOwner = "", envRepo = ""] = (env.GITHUB_REPOSITORY ?? "").split(
    "/",
  );
  const github = new OctokitGitHubAdapter({
    token: env.GITHUB_TOKEN || "",
    owner: preState?.pr.owner ?? envOwner,
    repo: preState?.pr.repo ?? envRepo,
    pullNumber: preState?.pr.pullNumber ?? 0,
  });

  let exitCode: 0 | 1 = 0;
  let outputs = {
    review_verdict: "error",
    review_round: "0",
    review_important_count: "0",
    review_nit_count: "0",
    review_suppressed_count: "0",
    review_ledger: fallbackLedger(),
    review_rate_limit: "",
  };
  let summary = "";

  try {
    const result = await runPublishReview({
      github,
      store,
      env,
      clock: { now: () => new Date().toISOString() },
      log: (message) => core.info(message),
    });
    outputs = result.outputs;
    exitCode = result.exitCode;
    summary = redactSecrets(result.summary);
  } catch (error) {
    const message = redactSecrets(
      error instanceof Error ? error.message : String(error),
    );
    core.warning(`Review publishing failed unexpectedly: ${message}`);
    exitCode = 1;
    summary = `## Claude Code Review\n\n**Verdict:** \`error\`\n\n${message.slice(0, 500)}`;
  }

  core.setOutput("review_verdict", outputs.review_verdict);
  core.setOutput("review_round", outputs.review_round);
  core.setOutput("review_important_count", outputs.review_important_count);
  core.setOutput("review_nit_count", outputs.review_nit_count);
  core.setOutput("review_suppressed_count", outputs.review_suppressed_count);
  core.setOutput("review_ledger", outputs.review_ledger);
  core.setOutput("review_rate_limit", outputs.review_rate_limit);

  if (summary && env.GITHUB_STEP_SUMMARY) {
    try {
      await appendFile(env.GITHUB_STEP_SUMMARY, `${summary}\n`, "utf8");
    } catch (error) {
      core.warning(`Could not write step summary: ${String(error)}`);
    }
  }

  process.exit(exitCode);
}

if (import.meta.main) {
  await main();
}
