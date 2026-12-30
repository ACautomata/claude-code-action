import { describe, expect, test } from "bun:test";
import { findingMarker } from "../../src/review/formatter";
import { isOwnAuthor } from "../../src/review/identity";
import { parseLedgerFromComment } from "../../src/review/ledger";
import type { ReviewThreadSnapshot } from "../../src/review/ports";
import { runPrepareReview } from "../../src/review/prepare-review";
import { runPublishReview } from "../../src/review/publish-review";
import type { LedgerFinding } from "../../src/review/types";
import {
  defaultPr,
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeIssueCommentEvent,
  makeLedger,
  makeStickyBody,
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

const fp = "a".repeat(64);

function openImportant(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: fp,
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
    root_cause_class: "missing-null-check",
    summary: "value.foo() dereferences maybe()",
    ...overrides,
  };
}

function fakePr(overrides: Parameters<typeof defaultPr>[0] = {}) {
  const pr = defaultPr(overrides);
  return {
    number: pr.pullNumber,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    baseSha: pr.baseSha,
    title: pr.title,
    body: pr.body,
    isDraft: pr.isDraft,
    authorLogin: pr.authorLogin,
    authorType: pr.authorType,
    headRepoIsFork: pr.isFork,
    labels: pr.labels,
  };
}

function threadFor(
  authorLogin: string,
  authorType: "User" | "Bot",
  options: { marker?: boolean; id?: string } = {},
): ReviewThreadSnapshot {
  const marker = options.marker ?? true;
  return {
    id: options.id ?? "PRRT_own",
    isResolved: false,
    isOutdated: false,
    path: "src/app.ts",
    line: 3,
    startedByUs: false,
    comments: [
      {
        id: "PRRC_1",
        databaseId: 501,
        authorLogin,
        authorType,
        body: marker
          ? `Review text\n\n${findingMarker(fp)}`
          : "Review text from identity",
        isOurMarker: marker,
      },
    ],
  };
}

async function runFlow(options: {
  github: InMemoryGitHubPort;
  event?: ReturnType<typeof makeIssueCommentEvent>;
  structured?: unknown;
}) {
  const store = new MemoryStateStore();
  const env = baseEnv();
  const event =
    options.event ?? makeIssueCommentEvent({ body: "@claude review" });
  const prepare = await runPrepareReview({
    github: options.github,
    git: new InMemoryGitPort(),
    store,
    env,
    event,
  });
  const stateAfterPrepare = store.state
    ? (JSON.parse(JSON.stringify(store.state)) as typeof store.state)
    : null;
  const publish = await runPublishReview({
    github: options.github,
    store,
    env: {
      REVIEW_MODE: prepare.outputs.review_mode,
      STRUCTURED_OUTPUT:
        prepare.outputs.should_run === "true"
          ? JSON.stringify(
              options.structured ?? { findings: [], verifications: [] },
            )
          : "",
      REVIEW_RUN_CONCLUSION: "success",
    },
  });
  store.state = stateAfterPrepare;
  return { store, prepare: { ...prepare, store }, publish };
}

describe("PAT identity for sticky comments and review threads", () => {
  test("isOwnAuthor prefers the authenticated viewer and falls back to bots", () => {
    expect(
      isOwnAuthor({ authorLogin: "pat-user", authorType: "User" }, "pat-user"),
    ).toBe(true);
    expect(
      isOwnAuthor({ authorLogin: "mallory", authorType: "User" }, "pat-user"),
    ).toBe(false);
    expect(
      isOwnAuthor({ authorLogin: "some-bot[bot]", authorType: "User" }, null),
    ).toBe(true);
    expect(
      isOwnAuthor({ authorLogin: "mallory", authorType: "User" }, null),
    ).toBe(false);
  });

  test("a PAT-authored sticky is found, updated in place and its ledger is read back", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "old-head",
      findings: [openImportant()],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
      authenticatedLogin: "pat-user",
    });
    github.addStickyComment(makeStickyBody(ledger), 42, "pat-user", "User");
    const { prepare, publish } = await runFlow({
      github,
      structured: {
        findings: [],
        verifications: [
          { fingerprint: fp, verdict: "FIXED", evidence: "fixed at line 3" },
        ],
      },
    });

    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.ledgerBefore.round).toBe(1);
    expect(prepare.store.state?.ledgerBefore.findings).toHaveLength(1);
    expect(prepare.store.state?.viewerLogin).toBe("pat-user");

    expect(publish.outputs.review_verdict).toBe("pass");
    expect(publish.outputs.review_round).toBe("2");
    expect(github.writeMethods()).not.toContain("createIssueComment");
    const updates = github.writes.filter(
      (write) => write.method === "updateIssueComment",
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args[0]).toBe(42);
    const parsed = parseLedgerFromComment(updates[0]!.args[1] as string);
    expect(parsed.ledger.round).toBe(2);
    expect(parsed.ledger.findings[0]!.status).toBe("fixed");
  });

  test("a PAT-authored thread is treated as ours and resolved on FIXED", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "old-head",
      findings: [openImportant({ thread_id: "PRRT_pat" })],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
      authenticatedLogin: "pat-user",
      threads: [
        threadFor("pat-user", "User", { marker: false, id: "PRRT_pat" }),
      ],
    });
    github.addStickyComment(makeStickyBody(ledger), 42, "pat-user", "User");
    const { publish } = await runFlow({
      github,
      structured: {
        findings: [],
        verifications: [
          { fingerprint: fp, verdict: "FIXED", evidence: "fixed at line 3" },
        ],
      },
    });
    const resolves = github.writes.filter(
      (write) => write.method === "resolveReviewThread",
    );
    expect(resolves).toHaveLength(1);
    expect(resolves[0]!.args[0]).toBe("PRRT_pat");
    expect(publish.outputs.review_verdict).toBe("pass");
  });

  test("a forged sticky marker from another user is not treated as our sticky", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "old-head",
      findings: [openImportant()],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
      authenticatedLogin: "pat-user",
    });
    github.addStickyComment(makeStickyBody(ledger), 42, "mallory", "User");
    const forgedBefore = github.comments[0]!.body;
    const { prepare, publish } = await runFlow({ github });

    expect(prepare.store.state?.ledgerBefore.findings).toHaveLength(0);
    expect(github.comments[0]!.body).toBe(forgedBefore);
    const creates = github.writes.filter(
      (write) => write.method === "createIssueComment",
    );
    expect(creates).toHaveLength(1);
    expect(
      github.writes.filter((w) => w.method === "updateIssueComment"),
    ).toHaveLength(0);
    expect(publish.outputs.review_round).toBe("1");
  });

  test("a forged review thread marker from another user is never resolved", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "old-head",
      findings: [openImportant({ thread_id: "PRRT_forged" })],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
      authenticatedLogin: "pat-user",
      threads: [
        threadFor("mallory", "User", { marker: true, id: "PRRT_forged" }),
      ],
    });
    github.addStickyComment(makeStickyBody(ledger), 42, "pat-user", "User");
    await runFlow({
      github,
      structured: {
        findings: [],
        verifications: [
          { fingerprint: fp, verdict: "FIXED", evidence: "fixed at line 3" },
        ],
      },
    });
    expect(
      github.writes.filter((write) => write.method === "resolveReviewThread"),
    ).toHaveLength(0);
  });

  test("without a viewer login the bot heuristic still finds our sticky", async () => {
    const ledger = makeLedger({
      round: 1,
      status: "active",
      last_reviewed_head_sha: "old-head",
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
      authenticatedLogin: null,
    });
    github.addStickyComment(
      makeStickyBody(ledger),
      42,
      "github-actions[bot]",
      "Bot",
    );
    const { prepare, publish } = await runFlow({ github });
    expect(prepare.store.state?.ledgerBefore.round).toBe(1);
    expect(publish.outputs.review_round).toBe("2");
    expect(
      github.writes.filter((write) => write.method === "createIssueComment"),
    ).toHaveLength(0);
  });
});
