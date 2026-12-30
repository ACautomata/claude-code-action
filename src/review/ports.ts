import type { ReviewState } from "./state";
import type { Side } from "./types";

export interface ReviewThreadSnapshot {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startedByUs: boolean;
  comments: Array<{
    id: string;
    databaseId: number;
    authorLogin: string;
    authorType: "User" | "Bot";
    body: string;
    isOurMarker: boolean;
  }>;
}

export interface PullRequestSnapshot {
  number: number;
  headSha: string;
  baseRef: string;
  baseSha: string;
  title: string;
  body: string;
  isDraft: boolean;
  authorLogin: string;
  authorType: "User" | "Bot" | "Unknown";
  headRepoIsFork: boolean;
  labels: string[];
  mergeBaseSha?: string;
}

export interface IssueCommentRec {
  id: number;
  body: string;
  authorLogin: string;
  authorType: string;
}

export interface GitHubPort {
  getPullRequest(n: number): Promise<PullRequestSnapshot | null>;
  listIssueComments(n: number): Promise<IssueCommentRec[]>;
  createIssueComment(n: number, body: string): Promise<{ id: number }>;
  updateIssueComment(commentId: number, body: string): Promise<void>;
  addLabel(n: number, label: string): Promise<void>;
  removeLabel(n: number, label: string): Promise<void>;
  listReviewThreads(n: number): Promise<ReviewThreadSnapshot[]>;
  resolveReviewThread(threadId: string): Promise<void>;
  replyToReviewComment(
    commentId: number,
    body: string,
  ): Promise<{ id: number }>;
  createPullRequestReview(input: {
    commitId: string;
    body?: string;
    comments: Array<{
      path: string;
      line: number;
      startLine?: number;
      side: Side;
      body: string;
    }>;
  }): Promise<{ id: number }>;
  getCollaboratorPermission(
    login: string,
  ): Promise<{ permission: string; roleName?: string } | null>;
  isBranchProtected(branch: string): Promise<boolean>;
  getFileTextAtRef(
    path: string,
    ref: string,
  ): Promise<{ text: string | null; sha: string }>;
  getDefaultBranch(): Promise<string>;
  getRefSha(branch: string): Promise<string | null>;
  getPrUnifiedDiff(n: number): Promise<string | null>;
  getCompareUnifiedDiff(base: string, head: string): Promise<string | null>;
  /** Login of the authenticated viewer; null when it cannot be determined. */
  getAuthenticatedLogin(): Promise<string | null>;
}

export interface GitPort {
  fetchRef(refspec: string, depth?: number): Promise<void>;
  revParse(ref: string): Promise<string | null>;
  mergeBase(a: string, b: string): Promise<string | null>;
  showFile(ref: string, path: string): Promise<string | null>;
  diff(from: string, to: string): Promise<string>;
}

export interface StateStore {
  clear(): Promise<void>;
  write(state: ReviewState): Promise<void>;
  read(): Promise<ReviewState | null>;
  remove(): Promise<void>;
}

export interface Clock {
  now(): string;
}
