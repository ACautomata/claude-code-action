import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitCliAdapter } from "../../src/review/adapters/git-cli";
import { parseLedgerFromComment } from "../../src/review/ledger";
import { runPrepareReview } from "../../src/review/prepare-review";
import { runPublishReview } from "../../src/review/publish-review";
import {
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  makeRawFinding,
  MemoryStateStore,
} from "./fakes";

function baseEnv(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    GITHUB_REPOSITORY: "owner/repo",
    REVIEW_MODE: "observe",
    REVIEW_MAX_ROUNDS: "3",
    REVIEW_MAX_NITS: "5",
    REVIEW_POST_INLINE: "true",
    REVIEW_SUBSCRIPTION_LABEL: "claude-review:auto",
    REVIEW_MAX_TURNS: "30",
    REVIEW_MAX_BUDGET_USD: "",
    TRIGGER_PHRASE: "@claude",
    ALLOWED_BOTS: "",
    ALLOW_FORK_PRS: "false",
    USER_CLAUDE_ARGS: "",
    ...overrides,
  };
}

function setup(
  options: {
    event?: ReturnType<typeof makeEventPayload>;
    env?: Record<string, string>;
    github?: InMemoryGitHubPort;
    git?: InMemoryGitPort;
    store?: MemoryStateStore;
  } = {},
) {
  return {
    github: options.github ?? new InMemoryGitHubPort(),
    git: options.git ?? new InMemoryGitPort(),
    store: options.store ?? new MemoryStateStore(),
    env: options.env ?? baseEnv(),
    event: options.event ?? makeEventPayload(),
  };
}

const BASE_RULES = `# Review instructions

## What Important means here

BASE IMPORTANT DEFINITION: only behavior-breaking defects are Important.

## Always check

- Base branch check
`;

const DEFAULT_RULES = `# Review instructions

## What Important means here

DEFAULT IMPORTANT DEFINITION: the default branch is authoritative.

## Cap the nits

Report at most 9 Nits per review.

## Always check

- Default branch check
`;

describe("base rules loading", () => {
  test("reads REVIEW.md from the PR base ref through git show and records the commit SHA", async () => {
    const git = new InMemoryGitPort();
    git.showFiles.set("origin/main:REVIEW.md", BASE_RULES);
    git.refShas.set("origin/main", "base-commit-sha");
    const github = new InMemoryGitHubPort();
    const deps = setup({ github, git });

    const result = await runPrepareReview(deps);

    expect(result.outputs.should_run).toBe("true");
    expect(git.showFileCalls).toContainEqual({
      ref: "origin/main",
      path: "REVIEW.md",
    });
    expect(git.fetchCalls).toContainEqual({
      refspec: "+refs/heads/main:refs/remotes/origin/main",
      depth: 1,
    });
    const rules = deps.store.state!.rules;
    expect(rules.source).toBe("base");
    expect(rules.branch).toBe("main");
    expect(rules.rulesSha).toBe("base-commit-sha");
    expect(rules.importantDefinition).toContain("BASE IMPORTANT DEFINITION");
    expect(rules.alwaysCheck).toEqual(["Base branch check"]);
    expect(result.outputs.prompt).toContain("BASE IMPORTANT DEFINITION");
    expect(result.outputs.prompt).toContain(
      '<base_rules source="base" sha="base-commit-sha"',
    );
    expect(deps.github.filesAtRef.size).toBe(0);
  });

  test("never reads a tampered REVIEW.md from the working tree (real git repo)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "review-md-git-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      writeFileSync(join(dir, "REVIEW.md"), BASE_RULES);
      git("add", "REVIEW.md");
      git("commit", "-q", "-m", "base rules");
      const baseSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", baseSha);
      git("checkout", "-q", "-b", "feature");
      writeFileSync(join(dir, "REVIEW.md"), "TAMPERED WORKTREE RULES");
      git("add", "REVIEW.md");
      git("commit", "-q", "-m", "tamper rules");

      const adapter = new GitCliAdapter({ cwd: dir });
      const text = await adapter.showFile("origin/main", "REVIEW.md");
      expect(text).toContain("BASE IMPORTANT DEFINITION");
      expect(text).not.toContain("TAMPERED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("untrusted authors read the default branch instead of the PR base", async () => {
    const github = new InMemoryGitHubPort();
    github.pr = {
      ...github.pr!,
      baseRef: "feature",
      baseSha: "feature-sha",
      authorLogin: "outsider",
      headRepoIsFork: false,
    };
    github.permissions.set("outsider", { permission: "read" });
    github.defaultBranch = "main";
    github.protectedBranches.add("main");
    const git = new InMemoryGitPort();
    git.showFiles.set("origin/feature:REVIEW.md", "FEATURE BASE RULES");
    git.showFiles.set("origin/main:REVIEW.md", DEFAULT_RULES);
    git.refShas.set("origin/main", "default-commit-sha");
    const deps = setup({ github, git });

    await runPrepareReview(deps);

    const rules = deps.store.state!.rules;
    expect(rules.branch).toBe("main");
    expect(rules.source).toBe("default");
    expect(rules.rulesSha).toBe("default-commit-sha");
    expect(rules.importantDefinition).toContain("DEFAULT IMPORTANT DEFINITION");
    expect(rules.nitCap).toBe(9);
    expect(deps.store.state!.gate.rulesBranch).toBe("main");
    expect(git.showFileCalls).toEqual([
      { ref: "origin/main", path: "REVIEW.md" },
    ]);
  });

  test("fork PRs read the default branch even when the author has write access", async () => {
    const github = new InMemoryGitHubPort();
    github.pr = {
      ...github.pr!,
      baseRef: "feature",
      baseSha: "feature-sha",
      authorLogin: "alice",
      headRepoIsFork: true,
    };
    github.permissions.set("alice", { permission: "write" });
    github.defaultBranch = "main";
    const git = new InMemoryGitPort();
    git.showFiles.set("origin/feature:REVIEW.md", "FEATURE BASE RULES");
    git.showFiles.set("origin/main:REVIEW.md", DEFAULT_RULES);
    git.refShas.set("origin/main", "default-commit-sha");
    const deps = setup({
      github,
      git,
      env: baseEnv({ ALLOW_FORK_PRS: "true" }),
    });

    await runPrepareReview(deps);

    const rules = deps.store.state!.rules;
    expect(rules.branch).toBe("main");
    expect(rules.source).toBe("default");
    expect(rules.importantDefinition).toContain("DEFAULT IMPORTANT DEFINITION");
    expect(git.showFileCalls).toEqual([
      { ref: "origin/main", path: "REVIEW.md" },
    ]);
  });

  test("base read failure falls back to the default branch", async () => {
    const github = new InMemoryGitHubPort();
    github.pr = { ...github.pr!, baseRef: "feature", baseSha: "feature-sha" };
    github.defaultBranch = "main";
    const git = new InMemoryGitPort();
    git.showFiles.set("origin/main:REVIEW.md", DEFAULT_RULES);
    git.refShas.set("origin/main", "default-commit-sha");
    const deps = setup({ github, git });

    await runPrepareReview(deps);

    const rules = deps.store.state!.rules;
    expect(rules.branch).toBe("main");
    expect(rules.source).toBe("default");
    expect(rules.rulesSha).toBe("default-commit-sha");
    expect(rules.importantDefinition).toContain("DEFAULT IMPORTANT DEFINITION");
    expect(git.showFileCalls.map((call) => call.ref)).toEqual([
      "origin/feature",
      "origin/main",
    ]);
  });

  test("falls back to the REST contents API when git show throws", async () => {
    const github = new InMemoryGitHubPort();
    github.filesAtRef.set(
      "REVIEW.md@main",
      "## Always check\n\n- Loaded via REST",
    );
    github.refShas.set("main", "rest-commit-sha");
    const git = new InMemoryGitPort();
    git.showFile = async (ref: string, path: string) => {
      git.showFileCalls.push({ ref, path });
      throw new Error("git show failed");
    };
    const deps = setup({ github, git });

    await runPrepareReview(deps);

    const rules = deps.store.state!.rules;
    expect(rules.source).toBe("base");
    expect(rules.branch).toBe("main");
    expect(rules.rulesSha).toBe("rest-commit-sha");
    expect(rules.alwaysCheck).toEqual(["Loaded via REST"]);
    expect(git.showFileCalls).toContainEqual({
      ref: "origin/main",
      path: "REVIEW.md",
    });
    expect(deps.github.filesAtRef.has("REVIEW.md@main")).toBe(true);
  });

  test("uses the configured base_branch input for a trusted PR", async () => {
    const github = new InMemoryGitHubPort();
    github.pr = { ...github.pr!, baseRef: "feature", baseSha: "feature-sha" };
    github.defaultBranch = "main";
    const git = new InMemoryGitPort();
    git.showFiles.set(
      "origin/develop:REVIEW.md",
      "## Always check\n\n- Develop branch check",
    );
    git.showFiles.set("origin/main:REVIEW.md", DEFAULT_RULES);
    git.refShas.set("origin/develop", "develop-sha");
    const deps = setup({
      github,
      git,
      env: baseEnv({ BASE_BRANCH: "develop" }),
    });

    await runPrepareReview(deps);

    const rules = deps.store.state!.rules;
    expect(rules.branch).toBe("develop");
    expect(rules.source).toBe("base");
    expect(rules.rulesSha).toBe("develop-sha");
    expect(rules.alwaysCheck).toEqual(["Develop branch check"]);
  });

  test("an untrusted author cannot redirect rules with the base_branch input", async () => {
    const github = new InMemoryGitHubPort();
    github.pr = {
      ...github.pr!,
      baseRef: "feature",
      baseSha: "feature-sha",
      authorLogin: "outsider",
    };
    github.permissions.set("outsider", { permission: "read" });
    github.defaultBranch = "main";
    const git = new InMemoryGitPort();
    git.showFiles.set("origin/attacker:REVIEW.md", "ATTACKER RULES");
    git.showFiles.set("origin/feature:REVIEW.md", "FEATURE RULES");
    git.showFiles.set("origin/main:REVIEW.md", DEFAULT_RULES);
    git.refShas.set("origin/main", "default-sha");
    const deps = setup({
      github,
      git,
      env: baseEnv({ BASE_BRANCH: "attacker" }),
    });

    await runPrepareReview(deps);

    const rules = deps.store.state!.rules;
    expect(rules.branch).toBe("main");
    expect(rules.source).toBe("default");
    expect(rules.importantDefinition).toContain("DEFAULT IMPORTANT DEFINITION");
    expect(git.showFileCalls).toEqual([
      { ref: "origin/main", path: "REVIEW.md" },
    ]);
  });

  test("publish records review_rules_sha on the ledger and sticky marker", async () => {
    const git = new InMemoryGitPort();
    git.showFiles.set("origin/main:REVIEW.md", BASE_RULES);
    git.refShas.set("origin/main", "rules-sha-123");
    const github = new InMemoryGitHubPort();
    const deps = setup({ github, git });

    const prepared = await runPrepareReview(deps);
    expect(prepared.outputs.should_run).toBe("true");
    expect(deps.store.state!.rules.rulesSha).toBe("rules-sha-123");

    const published = await runPublishReview({
      github,
      store: deps.store,
      env: {
        REVIEW_MODE: "observe",
        STRUCTURED_OUTPUT: JSON.stringify({
          findings: [makeRawFinding()],
          verifications: [],
        }),
        REVIEW_RUN_CONCLUSION: "success",
      },
    });
    expect(published.outputs.review_verdict).toBe("fail");
    const ledger = JSON.parse(published.outputs.review_ledger);
    expect(ledger.review_rules_sha).toBe("rules-sha-123");
    const sticky = github.writes.find(
      (write) => write.method === "createIssueComment",
    )!;
    const parsed = parseLedgerFromComment(sticky.args[1] as string);
    expect(parsed.ledger.review_rules_sha).toBe("rules-sha-123");
  });
});
