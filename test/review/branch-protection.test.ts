import { describe, expect, test } from "bun:test";
import { OctokitGitHubAdapter } from "../../src/review/adapters/octokit-github";
import { runPrepareReview } from "../../src/review/prepare-review";
import {
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  MemoryStateStore,
} from "./fakes";

type Handler = (params?: Record<string, unknown>) => Promise<unknown>;

function fakeOctokit(handlers: { protection?: Handler; rules?: Handler }) {
  const calls: string[] = [];
  const requestParams: Array<{
    route: string;
    params: Record<string, unknown>;
  }> = [];
  const octokit = {
    rest: {
      repos: {
        getBranchProtection: async (params: Record<string, unknown>) => {
          calls.push("protection");
          if (handlers.protection) return handlers.protection(params);
          return { data: {} };
        },
      },
      request: async (route: string, params: Record<string, unknown>) => {
        calls.push("rules");
        requestParams.push({ route, params });
        if (handlers.rules) return handlers.rules(params);
        return { data: [] };
      },
    },
    graphql: async () => {
      throw new Error("graphql is not used in this test");
    },
  };
  return { octokit, calls, requestParams };
}

function adapterFor(octokit: unknown): OctokitGitHubAdapter {
  return new OctokitGitHubAdapter({
    token: "token",
    owner: "owner",
    repo: "repo",
    pullNumber: 7,
    octokit: octokit as never,
  });
}

function statusError(status: number): Error & { status: number } {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

describe("isBranchProtected dual path", () => {
  test("returns true when branch protection responds 200", async () => {
    const fake = fakeOctokit({});
    const adapter = adapterFor(fake.octokit);
    await expect(adapter.isBranchProtected("main")).resolves.toBe(true);
    expect(fake.calls).toEqual(["protection"]);
  });

  test("falls back to branch rules when protection is 404 and rules exist", async () => {
    const fake = fakeOctokit({
      protection: async () => {
        throw statusError(404);
      },
      rules: async () => ({ data: [{ type: "pull_request" }] }),
    });
    const adapter = adapterFor(fake.octokit);
    await expect(adapter.isBranchProtected("main")).resolves.toBe(true);
    expect(fake.calls).toEqual(["protection", "rules"]);
    expect(fake.requestParams).toEqual([
      {
        route: "GET /repos/{owner}/{repo}/rules/branches/{branch}",
        params: { owner: "owner", repo: "repo", branch: "main" },
      },
    ]);
  });

  test("returns false when protection is 404 and the branch has no rules", async () => {
    const fake = fakeOctokit({
      protection: async () => {
        throw statusError(404);
      },
      rules: async () => ({ data: [] }),
    });
    const adapter = adapterFor(fake.octokit);
    await expect(adapter.isBranchProtected("main")).resolves.toBe(false);
    expect(fake.calls).toEqual(["protection", "rules"]);
  });

  test("tries branch rules after a 403 protection response", async () => {
    const fake = fakeOctokit({
      protection: async () => {
        throw statusError(403);
      },
      rules: async () => ({ data: [{ type: "required_status_checks" }] }),
    });
    const adapter = adapterFor(fake.octokit);
    await expect(adapter.isBranchProtected("main")).resolves.toBe(true);
    expect(fake.calls).toEqual(["protection", "rules"]);
  });

  test("treats unexpected protection errors conservatively as unprotected", async () => {
    const fake = fakeOctokit({
      protection: async () => {
        throw statusError(422);
      },
    });
    const adapter = adapterFor(fake.octokit);
    await expect(adapter.isBranchProtected("main")).resolves.toBe(false);
    expect(fake.calls).toEqual(["protection"]);
  });

  test("treats branch rules failures as unprotected", async () => {
    for (const error of [statusError(403), statusError(404)]) {
      const fake = fakeOctokit({
        protection: async () => {
          throw statusError(404);
        },
        rules: async () => {
          throw error;
        },
      });
      const adapter = adapterFor(fake.octokit);
      await expect(adapter.isBranchProtected("main")).resolves.toBe(false);
      expect(fake.calls).toEqual(["protection", "rules"]);
    }
  });
});

function baseEnv(): Record<string, string> {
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
  };
}

const RELAXING_RULES = `## What Important means here

Only behavior-breaking bugs are Important.

## Cap the nits

Report at most 8 Nits per review.

## Do not report

- Generated code under \`src/gen/**\`

## Always check

- Tenant scoping
`;

async function prepareWithRules(protectedBranch: boolean) {
  const github = new InMemoryGitHubPort();
  if (protectedBranch) github.protectedBranches.add("main");
  const git = new InMemoryGitPort();
  git.showFiles.set("origin/main:REVIEW.md", RELAXING_RULES);
  git.refShas.set("origin/main", "rules-commit");
  const store = new MemoryStateStore();
  const result = await runPrepareReview({
    github,
    git,
    store,
    env: baseEnv(),
    event: makeEventPayload(),
  });
  return { github, git, store, result };
}

describe("branch protection gates REVIEW.md relaxations", () => {
  test("protected branches apply exclusions, raised Nit cap and relaxation instructions", async () => {
    const { store } = await prepareWithRules(true);
    const rules = store.state!.rules;
    expect(rules.relaxationsApplied).toBe(true);
    expect(rules.excludedGlobs).toEqual(["src/gen/**"]);
    expect(rules.nitCap).toBe(8);
    expect(rules.rejectedRelaxations).toEqual([]);
    expect(rules.promptBlock).toContain("Excluded paths");
    expect(rules.promptBlock).toContain("Do not report:");
    expect(rules.promptBlock).toContain("Nit cap for this review: 8");
  });

  test("unprotected branches reject relaxations but keep strict rules and the input cap", async () => {
    const { store } = await prepareWithRules(false);
    const rules = store.state!.rules;
    expect(rules.relaxationsApplied).toBe(false);
    expect(rules.excludedGlobs).toEqual([]);
    expect(rules.nitCap).toBe(5);
    expect(rules.rejectedRelaxations.join("\n")).toContain("not protected");
    expect(rules.rejectedRelaxations.join("\n")).toContain("src/gen/**");
    expect(rules.importantDefinition).toContain(
      "Only behavior-breaking bugs are Important",
    );
    expect(rules.alwaysCheck).toEqual(["Tenant scoping"]);
    expect(rules.promptBlock).not.toContain("Excluded paths");
    expect(rules.promptBlock).not.toContain("Do not report:");
    expect(rules.promptBlock).toContain("Nit cap for this review: 5");
    expect(rules.promptBlock).toContain("not protected");
  });
});
