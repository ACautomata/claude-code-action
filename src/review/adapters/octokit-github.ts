import { createOctokit, type Octokits } from "../../github/api/client";
import { retryWithBackoff } from "../../utils/retry";
import { findingFingerprintsIn } from "../formatter";
import { isOwnAuthor } from "../identity";
import type {
  GitHubPort,
  IssueCommentRec,
  PullRequestSnapshot,
  ReviewThreadSnapshot,
} from "../ports";
import type { Side } from "../types";

function isRetryable(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  if (status === undefined) return true;
  if (status === 429) return true;
  if (status >= 500) return true;
  if (status === 403) {
    const headers = (
      error as {
        response?: { headers?: Record<string, string | number | undefined> };
      }
    ).response?.headers;
    return (
      headers?.["retry-after"] !== undefined ||
      String(headers?.["x-ratelimit-remaining"]) === "0"
    );
  }
  return false;
}

async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  return retryWithBackoff(operation, {
    maxAttempts: 3,
    initialDelayMs: 1000,
    maxDelayMs: 8000,
    shouldRetry: (error) => isRetryable(error),
  });
}

const REVIEW_THREADS_QUERY = `
  query ReviewThreads($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    viewer { login }
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            comments(first: 50) {
              nodes {
                id
                databaseId
                author { __typename login }
                body
              }
            }
          }
        }
      }
    }
  }
`;

interface ReviewThreadsResponse {
  viewer?: { login?: string };
  repository?: {
    pullRequest?: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor?: string | null };
        nodes: Array<{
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
        }>;
      };
    };
  };
}

export interface OctokitGitHubAdapterOptions {
  token: string;
  owner: string;
  repo: string;
  pullNumber: number;
  /** Optional injected client for tests; production builds one from the token. */
  octokit?: Octokits;
}

export class OctokitGitHubAdapter implements GitHubPort {
  private readonly octokit: Octokits;
  private readonly owner: string;
  private readonly repo: string;
  private readonly pullNumber: number;

  constructor(options: OctokitGitHubAdapterOptions) {
    this.octokit = options.octokit ?? createOctokit(options.token);
    this.owner = options.owner;
    this.repo = options.repo;
    this.pullNumber = options.pullNumber;
  }

  async getAuthenticatedLogin(): Promise<string | null> {
    try {
      const { data } = await withRetry(() =>
        this.octokit.rest.users.getAuthenticated(),
      );
      return data.login ?? null;
    } catch {
      return null;
    }
  }

  async getPullRequest(n: number): Promise<PullRequestSnapshot | null> {
    try {
      const { data } = await withRetry(() =>
        this.octokit.rest.pulls.get({
          owner: this.owner,
          repo: this.repo,
          pull_number: n,
        }),
      );
      const isFork =
        Boolean(data.head.repo?.fork) ||
        (data.head.repo?.full_name !== undefined &&
          data.head.repo.full_name.toLowerCase() !==
            `${this.owner}/${this.repo}`.toLowerCase());
      return {
        number: data.number,
        headSha: data.head.sha,
        baseRef: data.base.ref,
        baseSha: data.base.sha,
        title: data.title ?? "",
        body: data.body ?? "",
        isDraft: Boolean(data.draft),
        authorLogin: data.user?.login ?? "",
        authorType:
          data.user?.type === "Bot" ? "Bot" : data.user ? "User" : "Unknown",
        headRepoIsFork: isFork,
        labels: (data.labels ?? [])
          .map((label) => (typeof label === "string" ? label : label.name))
          .filter((label): label is string => Boolean(label)),
      };
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  }

  async listIssueComments(n: number): Promise<IssueCommentRec[]> {
    const comments = await withRetry(() =>
      this.octokit.rest.paginate(this.octokit.rest.issues.listComments, {
        owner: this.owner,
        repo: this.repo,
        issue_number: n,
        per_page: 100,
      }),
    );
    return comments.map((comment) => ({
      id: comment.id,
      body: comment.body ?? "",
      authorLogin: comment.user?.login ?? "",
      authorType: comment.user?.type ?? "User",
    }));
  }

  async createIssueComment(n: number, body: string): Promise<{ id: number }> {
    const { data } = await withRetry(() =>
      this.octokit.rest.issues.createComment({
        owner: this.owner,
        repo: this.repo,
        issue_number: n,
        body,
      }),
    );
    return { id: data.id };
  }

  async updateIssueComment(commentId: number, body: string): Promise<void> {
    await withRetry(() =>
      this.octokit.rest.issues.updateComment({
        owner: this.owner,
        repo: this.repo,
        comment_id: commentId,
        body,
      }),
    );
  }

  async addLabel(n: number, label: string): Promise<void> {
    await withRetry(() =>
      this.octokit.rest.issues.addLabels({
        owner: this.owner,
        repo: this.repo,
        issue_number: n,
        labels: [label],
      }),
    );
  }

  async removeLabel(n: number, label: string): Promise<void> {
    try {
      await withRetry(() =>
        this.octokit.rest.issues.removeLabel({
          owner: this.owner,
          repo: this.repo,
          issue_number: n,
          name: label,
        }),
      );
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }

  async listReviewThreads(n: number): Promise<ReviewThreadSnapshot[]> {
    const threads: ReviewThreadSnapshot[] = [];
    let cursor: string | null = null;
    let viewerLogin = "";
    do {
      const response: ReviewThreadsResponse = await withRetry(() =>
        this.octokit.graphql<ReviewThreadsResponse>(REVIEW_THREADS_QUERY, {
          owner: this.owner,
          repo: this.repo,
          number: n,
          cursor,
        }),
      );
      viewerLogin = response.viewer?.login ?? viewerLogin;
      const connection = response.repository?.pullRequest?.reviewThreads;
      if (!connection) break;
      for (const node of connection.nodes) {
        const comments = (node.comments?.nodes ?? []).map((comment) => {
          const body = comment.body ?? "";
          const isOurMarker = findingFingerprintsIn(body).length > 0;
          return {
            id: comment.id,
            databaseId: comment.databaseId,
            authorLogin: comment.author?.login ?? "",
            authorType:
              comment.author?.__typename === "Bot"
                ? ("Bot" as const)
                : ("User" as const),
            body,
            isOurMarker,
          };
        });
        // A thread belongs to us only when its root comment was authored by
        // our own identity. A marker pasted by someone else or a bot reply on
        // a human thread must not make that thread ours.
        const root = comments[0];
        const startedByUs = Boolean(
          root &&
            isOwnAuthor(
              { authorLogin: root.authorLogin, authorType: root.authorType },
              viewerLogin || null,
            ),
        );
        threads.push({
          id: node.id,
          isResolved: node.isResolved,
          isOutdated: node.isOutdated,
          path: node.path,
          line: node.line ?? null,
          startedByUs,
          comments,
        });
      }
      cursor = connection.pageInfo.hasNextPage
        ? (connection.pageInfo.endCursor ?? null)
        : null;
    } while (cursor);
    return threads;
  }

  async resolveReviewThread(threadId: string): Promise<void> {
    await withRetry(() =>
      this.octokit.graphql(
        `mutation ResolveReviewThread($threadId: ID!) {
          resolveReviewThread(input: { threadId: $threadId }) {
            thread { id isResolved }
          }
        }`,
        { threadId },
      ),
    );
  }

  async replyToReviewComment(
    commentId: number,
    body: string,
  ): Promise<{ id: number }> {
    const { data } = await withRetry(() =>
      this.octokit.rest.pulls.createReplyForReviewComment({
        owner: this.owner,
        repo: this.repo,
        pull_number: this.pullNumber,
        comment_id: commentId,
        body,
      }),
    );
    return { id: data.id };
  }

  async createPullRequestReview(input: {
    commitId: string;
    body?: string;
    comments: Array<{
      path: string;
      line: number;
      startLine?: number;
      side: Side;
      body: string;
    }>;
  }): Promise<{ id: number }> {
    const { data } = await withRetry(() =>
      this.octokit.rest.pulls.createReview({
        owner: this.owner,
        repo: this.repo,
        pull_number: this.pullNumber,
        commit_id: input.commitId,
        event: "COMMENT",
        ...(input.body !== undefined ? { body: input.body } : {}),
        comments: input.comments.map((comment) => ({
          path: comment.path,
          line: comment.line,
          ...(comment.startLine !== undefined
            ? { start_line: comment.startLine }
            : {}),
          side: comment.side,
          body: comment.body,
        })),
      }),
    );
    return { id: data.id };
  }

  async getCollaboratorPermission(
    login: string,
  ): Promise<{ permission: string; roleName?: string } | null> {
    try {
      const { data } = await withRetry(() =>
        this.octokit.rest.repos.getCollaboratorPermissionLevel({
          owner: this.owner,
          repo: this.repo,
          username: login,
        }),
      );
      return {
        permission: data.permission,
        ...(data.role_name ? { roleName: data.role_name } : {}),
      };
    } catch {
      return null;
    }
  }

  async isBranchProtected(branch: string): Promise<boolean> {
    try {
      await withRetry(() =>
        this.octokit.rest.repos.getBranchProtection({
          owner: this.owner,
          repo: this.repo,
          branch,
        }),
      );
      return true;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status !== 404 && status !== 403) return false;
    }
    try {
      const response = await withRetry(() =>
        this.octokit.rest.request(
          "GET /repos/{owner}/{repo}/rules/branches/{branch}",
          {
            owner: this.owner,
            repo: this.repo,
            branch,
          },
        ),
      );
      return Array.isArray(response.data) && response.data.length > 0;
    } catch {
      return false;
    }
  }

  async getFileTextAtRef(
    path: string,
    ref: string,
  ): Promise<{ text: string | null; sha: string }> {
    try {
      const { data } = await withRetry(() =>
        this.octokit.rest.repos.getContent({
          owner: this.owner,
          repo: this.repo,
          path,
          ref,
        }),
      );
      if (
        Array.isArray(data) ||
        !("content" in data) ||
        typeof data.content !== "string"
      ) {
        return { text: null, sha: "sha" in data ? String(data.sha) : "" };
      }
      return {
        text: Buffer.from(data.content, "base64").toString("utf8"),
        sha: data.sha,
      };
    } catch {
      return { text: null, sha: "" };
    }
  }

  async getDefaultBranch(): Promise<string> {
    const { data } = await withRetry(() =>
      this.octokit.rest.repos.get({
        owner: this.owner,
        repo: this.repo,
      }),
    );
    return data.default_branch;
  }

  async getRefSha(branch: string): Promise<string | null> {
    try {
      const { data } = await withRetry(() =>
        this.octokit.rest.git.getRef({
          owner: this.owner,
          repo: this.repo,
          ref: `heads/${branch}`,
        }),
      );
      return data.object.sha;
    } catch {
      return null;
    }
  }

  async getPrUnifiedDiff(n: number): Promise<string | null> {
    try {
      const response = await withRetry(() =>
        this.octokit.rest.request(
          "GET /repos/{owner}/{repo}/pulls/{pull_number}",
          {
            owner: this.owner,
            repo: this.repo,
            pull_number: n,
            headers: { accept: "application/vnd.github.v3.diff" },
          },
        ),
      );
      return typeof response.data === "string" ? response.data : null;
    } catch {
      return null;
    }
  }

  async getCompareUnifiedDiff(
    base: string,
    head: string,
  ): Promise<string | null> {
    try {
      const response = await withRetry(() =>
        this.octokit.rest.request(
          "GET /repos/{owner}/{repo}/compare/{basehead}",
          {
            owner: this.owner,
            repo: this.repo,
            basehead: `${base}...${head}`,
            headers: { accept: "application/vnd.github.v3.diff" },
          },
        ),
      );
      return typeof response.data === "string" ? response.data : null;
    } catch {
      return null;
    }
  }
}
