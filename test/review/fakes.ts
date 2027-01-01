import { parseUnifiedDiff } from "../../src/review/diff";
import { emptyLedger } from "../../src/review/ledger";
import type {
  GitPort,
  GitHubPort,
  IssueCommentRec,
  PullRequestSnapshot,
  ReviewThreadSnapshot,
  StateStore,
} from "../../src/review/ports";
import { buildEffectiveRules } from "../../src/review/review-md";
import type { RawFinding } from "../../src/review/schema";
import { STICKY_MARKER } from "../../src/review/formatter";
import { encodeLedgerMarker } from "../../src/review/ledger";
import type { ReviewState } from "../../src/review/state";
import type {
  DiffIndex,
  EffectiveRules,
  GateDecision,
  Ledger,
  PrContext,
  ReviewConfig,
  ReviewOutcome,
} from "../../src/review/types";
import { toReviewOutcome } from "../../src/review/reducer";

export const SAMPLE_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,7 @@
 import { x } from "./x";
+const value = maybe();
+value.foo();
+export const extra = 1;
 export function run() {
   return 0;
 }
`;

export const OTHER_FILE_DIFF = `diff --git a/src/other.ts b/src/other.ts
index 3333333..4444444 100644
--- a/src/other.ts
+++ b/src/other.ts
@@ -1,2 +1,3 @@
+export const other = 1;
 export const keep = 2;
 export const end = 3;
`;

export function defaultConfig(
  overrides: Partial<ReviewConfig> = {},
): ReviewConfig {
  return {
    mode: "observe",
    maxRounds: 3,
    maxNits: 5,
    postInline: true,
    subscriptionLabel: "claude-review:auto",
    maxTurns: 30,
    rateLimitMaxWaitSeconds: 300,
    confidenceThreshold: 0.8,
    triggerPhrase: "@claude",
    allowedBots: "",
    ...overrides,
  };
}

export function defaultPr(overrides: Partial<PrContext> = {}): PrContext {
  return {
    owner: "owner",
    repo: "repo",
    pullNumber: 7,
    headSha: "head-sha",
    baseRef: "main",
    baseSha: "base-sha",
    title: "Add feature",
    body: "Implements the thing.",
    authorLogin: "alice",
    authorType: "User",
    isDraft: false,
    isFork: false,
    labels: [],
    authorHasWrite: true,
    baseBranchProtected: false,
    actor: "alice",
    actorType: "User",
    eventName: "pull_request",
    eventAction: "opened",
    ...overrides,
  };
}

export function defaultGate(
  overrides: Partial<GateDecision> = {},
): GateDecision {
  return {
    shouldRun: true,
    reason: "run-full",
    trigger: "opened",
    addSubscriptionLabel: false,
    removeSubscriptionLabel: false,
    resetBudget: false,
    reviewMode: "observe",
    headSha: "head-sha",
    baseRef: "main",
    rulesBranch: "main",
    changeHash: parseUnifiedDiff(SAMPLE_DIFF).changeHash,
    hasOpenImportantStateChange: false,
    ...overrides,
  };
}

export function defaultRules(
  overrides: Partial<EffectiveRules> = {},
): EffectiveRules {
  const rules = buildEffectiveRules({
    markdown: null,
    source: "none",
    rulesSha: null,
    branch: null,
    protectedBranch: false,
    configMaxNits: 5,
  });
  return { ...rules, ...overrides };
}

export function makeState(overrides: Partial<ReviewState> = {}): ReviewState {
  const diffIndex = parseUnifiedDiff(SAMPLE_DIFF);
  const config = overrides.config ?? defaultConfig();
  return {
    version: 1,
    createdAt: "2026-12-30T00:00:00.000Z",
    config,
    gate: defaultGate(),
    pr: defaultPr(),
    ledgerBefore: emptyLedger(),
    rules: defaultRules({ nitCap: config.maxNits }),
    diffMeta: {
      headSha: "head-sha",
      baseRef: "main",
      baseSha: "base-sha",
      changeHash: diffIndex.changeHash,
      fullDiffHash: diffIndex.changeHash,
    },
    command: null,
    threadsBefore: [],
    fullDiffIndex: diffIndex,
    fixDiffIndex: null,
    ...overrides,
  };
}

export function makeRawFinding(
  overrides: Partial<RawFinding> = {},
): RawFinding {
  return {
    file: "src/app.ts",
    line_start: 3,
    category: "correctness",
    severity: "Important",
    confidence: 0.9,
    evidence: "value.foo() dereferences maybe() without a null check",
    root_cause_class: "missing-null-check",
    ...overrides,
  };
}

export function makeOutcome(
  findings: RawFinding[],
  options: { diffText?: string; diff?: DiffIndex } = {},
): ReviewOutcome {
  const diff =
    options.diff ?? parseUnifiedDiff(options.diffText ?? SAMPLE_DIFF);
  return toReviewOutcome({ findings, verifications: [] }, diff);
}

export function makeLedger(overrides: Partial<Ledger> = {}): Ledger {
  return { ...emptyLedger(), ...overrides };
}

export function makeStickyBody(ledger: Ledger): string {
  return `${STICKY_MARKER}\n## Claude Code Review\n\n${encodeLedgerMarker(ledger)}`;
}

export function makeEventPayload(
  overrides: {
    action?: string;
    pullRequest?: Record<string, any>;
    number?: number;
  } = {},
): {
  name: string;
  action?: string;
  actor: string;
  repository: string;
  payload: Record<string, any>;
} {
  const number = overrides.number ?? 7;
  return {
    name: "pull_request",
    action: overrides.action ?? "opened",
    actor: "reviewer",
    repository: "owner/repo",
    payload: {
      action: overrides.action ?? "opened",
      repository: {
        name: "repo",
        owner: { login: "owner" },
        default_branch: "main",
      },
      pull_request: {
        number,
        title: "Add feature",
        body: "Implements the thing.",
        draft: false,
        head: {
          sha: "head-sha",
          repo: { fork: false, full_name: "owner/repo" },
        },
        base: { ref: "main", sha: "base-sha" },
        user: { login: "alice", type: "User" },
        labels: [],
        ...overrides.pullRequest,
      },
      sender: { login: "alice", type: "User" },
    },
  };
}

export function makeIssueCommentEvent(
  overrides: {
    action?: string;
    body?: string;
    authorLogin?: string;
    authorType?: string;
    issue?: Record<string, any> | null;
    comment?: Record<string, any>;
    number?: number;
  } = {},
): {
  name: string;
  action?: string;
  actor: string;
  repository: string;
  payload: Record<string, any>;
} {
  const authorLogin = overrides.authorLogin ?? "alice";
  const authorType = overrides.authorType ?? "User";
  const number = overrides.number ?? 7;
  const action = overrides.action ?? "created";
  const issue =
    overrides.issue === undefined
      ? { number, pull_request: { url: "https://example.test/pr/7" } }
      : overrides.issue;
  return {
    name: "issue_comment",
    action,
    actor: authorLogin,
    repository: "owner/repo",
    payload: {
      action,
      repository: {
        name: "repo",
        owner: { login: "owner" },
        default_branch: "main",
      },
      ...(issue ? { issue } : {}),
      comment: {
        id: 99,
        body: overrides.body ?? "@claude review",
        user: { login: authorLogin, type: authorType },
        ...overrides.comment,
      },
      sender: { login: authorLogin, type: authorType },
    },
  };
}

export interface RecordedWrite {
  method: string;
  args: any[];
}

export class InMemoryGitHubPort implements GitHubPort {
  pr: PullRequestSnapshot | null;
  comments: Array<IssueCommentRec & { authorType: string }> = [];
  threads: ReviewThreadSnapshot[] = [];
  labels = new Set<string>();
  writes: RecordedWrite[] = [];
  defaultBranch: string;
  permissions = new Map<
    string,
    { permission: string; roleName?: string } | null
  >();
  protectedBranches = new Set<string>();
  filesAtRef = new Map<string, string>();
  refShas = new Map<string, string>();
  prDiff: string | null;
  compareDiff: string | null;
  authenticatedLogin: string | null;
  private nextId = 1000;

  constructor(
    options: {
      pr?: PullRequestSnapshot | null;
      comments?: Array<IssueCommentRec & { authorType?: string }>;
      threads?: ReviewThreadSnapshot[];
      defaultBranch?: string;
      prDiff?: string | null;
      compareDiff?: string | null;
      authenticatedLogin?: string | null;
    } = {},
  ) {
    this.pr =
      options.pr === undefined
        ? {
            number: 7,
            headSha: "head-sha",
            baseRef: "main",
            baseSha: "base-sha",
            title: "Add feature",
            body: "Implements the thing.",
            isDraft: false,
            authorLogin: "alice",
            authorType: "User",
            headRepoIsFork: false,
            labels: [],
          }
        : options.pr;
    this.comments = (options.comments ?? []).map((comment) => ({
      ...comment,
      authorType: comment.authorType ?? "Bot",
    }));
    this.threads = options.threads ?? [];
    this.defaultBranch = options.defaultBranch ?? "main";
    this.prDiff = options.prDiff ?? null;
    this.compareDiff = options.compareDiff ?? null;
    this.authenticatedLogin = options.authenticatedLogin ?? null;
  }

  addStickyComment(
    body: string,
    id = 42,
    authorLogin = "github-actions[bot]",
    authorType = "Bot",
  ): void {
    this.comments.unshift({
      id,
      body,
      authorLogin,
      authorType,
    });
  }

  writeMethods(): string[] {
    return this.writes.map((write) => write.method);
  }

  async getPullRequest(n: number): Promise<PullRequestSnapshot | null> {
    if (this.pr && this.pr.number !== n) return null;
    return this.pr ? { ...this.pr, labels: [...this.pr.labels] } : null;
  }

  async listIssueComments(_n: number): Promise<IssueCommentRec[]> {
    return this.comments.map((comment) => ({
      id: comment.id,
      body: comment.body,
      authorLogin: comment.authorLogin,
      authorType: comment.authorType,
    }));
  }

  async createIssueComment(n: number, body: string): Promise<{ id: number }> {
    this.writes.push({ method: "createIssueComment", args: [n, body] });
    const id = this.nextId++;
    this.comments.push({
      id,
      body,
      authorLogin: "github-actions[bot]",
      authorType: "Bot",
    });
    return { id };
  }

  async updateIssueComment(commentId: number, body: string): Promise<void> {
    this.writes.push({ method: "updateIssueComment", args: [commentId, body] });
    const comment = this.comments.find((entry) => entry.id === commentId);
    if (comment) comment.body = body;
  }

  async addLabel(n: number, label: string): Promise<void> {
    this.writes.push({ method: "addLabel", args: [n, label] });
    this.labels.add(label);
  }

  async removeLabel(n: number, label: string): Promise<void> {
    this.writes.push({ method: "removeLabel", args: [n, label] });
    this.labels.delete(label);
  }

  async listReviewThreads(_n: number): Promise<ReviewThreadSnapshot[]> {
    return this.threads;
  }

  async resolveReviewThread(threadId: string): Promise<void> {
    this.writes.push({ method: "resolveReviewThread", args: [threadId] });
  }

  async replyToReviewComment(
    commentId: number,
    body: string,
  ): Promise<{ id: number }> {
    this.writes.push({
      method: "replyToReviewComment",
      args: [commentId, body],
    });
    return { id: this.nextId++ };
  }

  async createPullRequestReview(input: {
    commitId: string;
    body?: string;
    comments: Array<{
      path: string;
      line: number;
      startLine?: number;
      side: "RIGHT" | "LEFT";
      body: string;
    }>;
  }): Promise<{ id: number }> {
    this.writes.push({ method: "createPullRequestReview", args: [input] });
    return { id: this.nextId++ };
  }

  async getCollaboratorPermission(
    login: string,
  ): Promise<{ permission: string; roleName?: string } | null> {
    if (this.permissions.has(login)) {
      return this.permissions.get(login) ?? null;
    }
    return { permission: "write" };
  }

  async isBranchProtected(branch: string): Promise<boolean> {
    return this.protectedBranches.has(branch);
  }

  async getFileTextAtRef(
    path: string,
    ref: string,
  ): Promise<{ text: string | null; sha: string }> {
    const key = `${path}@${ref}`;
    return {
      text: this.filesAtRef.get(key) ?? null,
      sha: this.refShas.get(ref) ?? "file-sha",
    };
  }

  async getDefaultBranch(): Promise<string> {
    return this.defaultBranch;
  }

  async getRefSha(branch: string): Promise<string | null> {
    return this.refShas.get(branch) ?? null;
  }

  async getPrUnifiedDiff(_n: number): Promise<string | null> {
    return this.prDiff;
  }

  async getCompareUnifiedDiff(
    _base: string,
    _head: string,
  ): Promise<string | null> {
    return this.compareDiff;
  }

  async getAuthenticatedLogin(): Promise<string | null> {
    return this.authenticatedLogin;
  }
}

export class InMemoryGitPort implements GitPort {
  mergeBaseSha: string | null;
  diffText: string;
  showFiles = new Map<string, string>();
  refShas = new Map<string, string>();
  diffByRange = new Map<string, string>();
  diffError: Error | null = null;
  fetchCalls: Array<{ refspec: string; depth?: number }> = [];
  showFileCalls: Array<{ ref: string; path: string }> = [];
  revParseCalls: string[] = [];

  constructor(
    options: {
      mergeBaseSha?: string | null;
      diffText?: string;
      diffError?: Error | null;
    } = {},
  ) {
    this.mergeBaseSha =
      options.mergeBaseSha === undefined
        ? "merge-base-sha"
        : options.mergeBaseSha;
    this.diffText = options.diffText ?? SAMPLE_DIFF;
    this.diffError = options.diffError ?? null;
  }

  async fetchRef(refspec: string, depth?: number): Promise<void> {
    this.fetchCalls.push({ refspec, depth });
  }

  async revParse(ref: string): Promise<string | null> {
    this.revParseCalls.push(ref);
    return this.refShas.get(ref) ?? null;
  }

  async mergeBase(_a: string, _b: string): Promise<string | null> {
    return this.mergeBaseSha;
  }

  async showFile(ref: string, path: string): Promise<string | null> {
    this.showFileCalls.push({ ref, path });
    return this.showFiles.get(`${ref}:${path}`) ?? null;
  }

  async diff(from: string, to: string): Promise<string> {
    if (this.diffError) throw this.diffError;
    const range = this.diffByRange.get(`${from}..${to}`);
    if (range !== undefined) return range;
    return this.diffText;
  }
}

export class MemoryStateStore implements StateStore {
  state: ReviewState | null = null;
  cleared = false;
  removed = false;
  writes = 0;

  async clear(): Promise<void> {
    this.cleared = true;
    this.state = null;
  }

  async write(state: ReviewState): Promise<void> {
    this.writes++;
    this.state = JSON.parse(JSON.stringify(state)) as ReviewState;
  }

  async read(): Promise<ReviewState | null> {
    return this.state
      ? (JSON.parse(JSON.stringify(this.state)) as ReviewState)
      : null;
  }

  async remove(): Promise<void> {
    this.removed = true;
    this.state = null;
  }
}
