import { describe, expect, test } from "bun:test";
import { OctokitGitHubAdapter } from "../../src/review/adapters/octokit-github";
import { findingMarker } from "../../src/review/formatter";

function adapterWith(options: {
  graphql?: (
    query: string,
    variables: Record<string, unknown>,
  ) => Promise<unknown>;
  getAuthenticated?: () => Promise<unknown>;
  getContent?: (params: Record<string, unknown>) => Promise<unknown>;
  getPull?: (params: Record<string, unknown>) => Promise<unknown>;
}): OctokitGitHubAdapter {
  const unreachable = async () => {
    throw new Error("unexpected Octokit call in test");
  };
  const octokit = {
    rest: {
      users: {
        getAuthenticated: options.getAuthenticated ?? unreachable,
      },
      repos: {
        getContent: options.getContent ?? unreachable,
      },
      pulls: {
        get: options.getPull ?? unreachable,
      },
    },
    graphql: options.graphql ?? unreachable,
  };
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

type GraphqlThreadNode = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: {
    nodes: Array<{
      id: string;
      databaseId: number;
      author?: { __typename?: string; login?: string } | null;
      body?: string;
    }>;
  };
};

function threadNode(
  overrides: Partial<GraphqlThreadNode> = {},
): GraphqlThreadNode {
  return {
    id: "PRRT_1",
    isResolved: false,
    isOutdated: false,
    path: "src/app.ts",
    line: 10,
    comments: {
      nodes: [
        {
          id: "PRRC_1",
          databaseId: 101,
          author: { __typename: "User", login: "claude-reviewer" },
          body: `${findingMarker("f".repeat(64))}\nFirst comment`,
        },
      ],
    },
    ...overrides,
  };
}

describe("OctokitGitHubAdapter review thread mapping", () => {
  test("maps GraphQL threads, comments, markers and ownership", async () => {
    const graphqlCalls: Array<{
      query: string;
      variables: Record<string, unknown>;
    }> = [];
    const humanRoot = threadNode({
      id: "PRRT_human",
      isResolved: true,
      isOutdated: true,
      path: "src/human.ts",
      line: null,
      comments: {
        nodes: [
          {
            id: "PRRC_human",
            databaseId: 201,
            author: { __typename: "User", login: "alice" },
            body: `${findingMarker("h".repeat(64))}\nHuman thread with a copied marker`,
          },
          {
            id: "PRRC_reply",
            databaseId: 202,
            author: { __typename: "Bot", login: "other-bot" },
            body: "Reply body",
          },
        ],
      },
    });
    const ownThread = threadNode();
    const adapter = adapterWith({
      graphql: async (query, variables) => {
        graphqlCalls.push({ query, variables });
        if (variables.cursor === null) {
          return {
            viewer: { login: "claude-reviewer" },
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
                  nodes: [ownThread, humanRoot],
                },
              },
            },
          };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  threadNode({
                    id: "PRRT_page2",
                    path: "src/page2.ts",
                    comments: {
                      nodes: [
                        {
                          id: "PRRC_page2",
                          databaseId: 301,
                          author: {
                            __typename: "User",
                            login: "claude-reviewer",
                          },
                          body: "Own comment without a marker",
                        },
                      ],
                    },
                  }),
                ],
              },
            },
          },
        };
      },
    });

    const threads = await adapter.listReviewThreads(7);

    expect(graphqlCalls).toHaveLength(2);
    expect(graphqlCalls[0]!.variables).toEqual({
      owner: "owner",
      repo: "repo",
      number: 7,
      cursor: null,
    });
    expect(graphqlCalls[1]!.variables).toEqual({
      owner: "owner",
      repo: "repo",
      number: 7,
      cursor: "cursor-1",
    });
    expect(graphqlCalls[0]!.query).toContain("reviewThreads");
    expect(graphqlCalls[0]!.query).toContain("viewer");

    expect(threads).toHaveLength(3);

    expect(threads[0]).toEqual({
      id: "PRRT_1",
      isResolved: false,
      isOutdated: false,
      path: "src/app.ts",
      line: 10,
      startedByUs: true,
      comments: [
        {
          id: "PRRC_1",
          databaseId: 101,
          authorLogin: "claude-reviewer",
          authorType: "User",
          body: `${findingMarker("f".repeat(64))}\nFirst comment`,
          isOurMarker: true,
        },
      ],
    });

    // A human root with our marker copied into it is still not ours.
    expect(threads[1]).toMatchObject({
      id: "PRRT_human",
      isResolved: true,
      isOutdated: true,
      path: "src/human.ts",
      line: null,
      startedByUs: false,
    });
    expect(threads[1]!.comments).toEqual([
      {
        id: "PRRC_human",
        databaseId: 201,
        authorLogin: "alice",
        authorType: "User",
        body: `${findingMarker("h".repeat(64))}\nHuman thread with a copied marker`,
        isOurMarker: true,
      },
      {
        id: "PRRC_reply",
        databaseId: 202,
        authorLogin: "other-bot",
        authorType: "Bot",
        body: "Reply body",
        isOurMarker: false,
      },
    ]);

    // The viewer login is retained across pages and owns its root comments.
    expect(threads[2]).toMatchObject({
      id: "PRRT_page2",
      path: "src/page2.ts",
      startedByUs: true,
    });
  });
});

describe("OctokitGitHubAdapter authenticated login", () => {
  test("returns the login for the authenticated viewer", async () => {
    const adapter = adapterWith({
      getAuthenticated: async () => ({
        data: { login: "claude-reviewer" },
      }),
    });
    await expect(adapter.getAuthenticatedLogin()).resolves.toBe(
      "claude-reviewer",
    );
  });

  test("returns null when the viewer lookup fails", async () => {
    const adapter = adapterWith({
      getAuthenticated: async () => {
        throw statusError(401);
      },
    });
    await expect(adapter.getAuthenticatedLogin()).resolves.toBeNull();
  });
});

describe("OctokitGitHubAdapter file contents", () => {
  test("decodes base64 object contents and returns the sha", async () => {
    const adapter = adapterWith({
      getContent: async (params) => {
        expect(params).toEqual({
          owner: "owner",
          repo: "repo",
          path: "REVIEW.md",
          ref: "main",
        });
        return {
          data: {
            type: "file",
            encoding: "base64",
            content: Buffer.from("# Review rules\n").toString("base64"),
            sha: "content-sha",
          },
        };
      },
    });
    await expect(
      adapter.getFileTextAtRef("REVIEW.md", "main"),
    ).resolves.toEqual({ text: "# Review rules\n", sha: "content-sha" });
  });

  test("returns no text for directory-style array responses", async () => {
    const adapter = adapterWith({
      getContent: async () => ({
        data: [{ name: "a.ts", type: "file", sha: "child-sha" }],
      }),
    });
    await expect(adapter.getFileTextAtRef("src", "main")).resolves.toEqual({
      text: null,
      sha: "",
    });
  });

  test("returns null text for 404 and other lookup failures", async () => {
    for (const status of [404, 400]) {
      const adapter = adapterWith({
        getContent: async () => {
          throw statusError(status);
        },
      });
      await expect(
        adapter.getFileTextAtRef("REVIEW.md", "main"),
      ).resolves.toEqual({ text: null, sha: "" });
    }
  });
});

describe("OctokitGitHubAdapter fork detection", () => {
  function pullResponse(head: {
    fork?: boolean;
    full_name?: string;
  }): Record<string, unknown> {
    return {
      data: {
        number: 7,
        head: { sha: "head-sha", repo: head },
        base: { ref: "main", sha: "base-sha" },
        title: "Title",
        body: "Body",
        draft: false,
        user: { login: "alice", type: "User" },
        labels: [],
      },
    };
  }

  test("compares full_name case-insensitively with the base repository", async () => {
    const sameRepo = adapterWith({
      getPull: async () =>
        pullResponse({ fork: false, full_name: "OWNER/REPO" }),
    });
    await expect(sameRepo.getPullRequest(7)).resolves.toMatchObject({
      headRepoIsFork: false,
    });

    const otherRepo = adapterWith({
      getPull: async () =>
        pullResponse({ fork: false, full_name: "someone/repo" }),
    });
    await expect(otherRepo.getPullRequest(7)).resolves.toMatchObject({
      headRepoIsFork: true,
    });
  });

  test("treats a fork flag as a fork even when full_name matches", async () => {
    const adapter = adapterWith({
      getPull: async () =>
        pullResponse({ fork: true, full_name: "owner/repo" }),
    });
    await expect(adapter.getPullRequest(7)).resolves.toMatchObject({
      headRepoIsFork: true,
    });
  });
});
