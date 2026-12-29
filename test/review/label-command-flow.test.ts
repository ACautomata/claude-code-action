import { describe, expect, test } from "bun:test";
import { findingMarker } from "../../src/review/formatter";
import { parseLedgerFromComment } from "../../src/review/ledger";
import { runPrepareReview } from "../../src/review/prepare-review";
import { runPublishReview } from "../../src/review/publish-review";
import type { ReviewThreadSnapshot } from "../../src/review/ports";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultPr,
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  makeIssueCommentEvent,
  makeLedger,
  makeStickyBody,
  MemoryStateStore,
  OTHER_FILE_DIFF,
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

function openImportant(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: "a".repeat(64),
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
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

async function runFlow(options: {
  event: ReturnType<typeof makeEventPayload>;
  github?: InMemoryGitHubPort;
  git?: InMemoryGitPort;
  env?: Record<string, string>;
  structured?: string;
}) {
  const github = options.github ?? new InMemoryGitHubPort();
  const git = options.git ?? new InMemoryGitPort();
  const store = new MemoryStateStore();
  const env = options.env ?? baseEnv();
  const prepare = await runPrepareReview({
    github,
    git,
    store,
    env,
    event: options.event,
  });
  const stateAfterPrepare = store.state
    ? (JSON.parse(JSON.stringify(store.state)) as typeof store.state)
    : null;
  const publish = await runPublishReview({
    github,
    store,
    env: {
      REVIEW_MODE: prepare.outputs.review_mode,
      STRUCTURED_OUTPUT:
        prepare.outputs.should_run === "true"
          ? (options.structured ??
            JSON.stringify({ findings: [], verifications: [] }))
          : "",
      REVIEW_RUN_CONCLUSION: "success",
    },
  });
  store.state = stateAfterPrepare;
  return { github, git, store, env, prepare: { ...prepare, store }, publish };
}

function reviewLedger(overrides: Partial<Ledger> = {}): Ledger {
  return makeLedger({
    round: 1,
    status: "active",
    last_reviewed_head_sha: "old-head",
    last_reviewed_change_hash: "old-change",
    findings: [],
    ...overrides,
  });
}

describe("@claude review always", () => {
  test("adds the subscription label and runs a review", async () => {
    const github = new InMemoryGitHubPort();
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review always" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_always",
      addSubscriptionLabel: true,
      removeSubscriptionLabel: false,
    });
    expect(prepare.store.state?.command).toEqual({ kind: "always" });
    expect(github.writeMethods()).toContain("addLabel");
    const addLabel = github.writes.find((w) => w.method === "addLabel")!;
    expect(addLabel.args).toEqual([7, "claude-review:auto"]);
    expect(github.writeMethods()).not.toContain("removeLabel");
    expect(publish.outputs.review_verdict).toBe("pass");
    expect(publish.outputs.review_round).toBe("1");
  });

  test("uses a custom review_subscription_label", async () => {
    const github = new InMemoryGitHubPort();
    const { prepare } = await runFlow({
      github,
      env: baseEnv({ REVIEW_SUBSCRIPTION_LABEL: "bot:review" }),
      event: makeIssueCommentEvent({ body: "@claude review always" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    const addLabel = github.writes.find((w) => w.method === "addLabel");
    expect(addLabel?.args).toEqual([7, "bot:review"]);
  });

  test("only adds the label when the latest head was already reviewed", async () => {
    const ledger = reviewLedger({ last_reviewed_head_sha: "head-sha" });
    const github = new InMemoryGitHubPort();
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review always" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.outputs.prompt).toBe("");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: false,
      reason: "same-head",
      trigger: "command_always",
      addSubscriptionLabel: true,
    });
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(publish.exitCode).toBe(0);
    expect(github.writeMethods()).toEqual(["addLabel"]);
    expect(github.writes[0]!.args).toEqual([7, "claude-review:auto"]);
    expect(JSON.parse(publish.outputs.review_ledger)).toEqual(ledger);
    expect(parseLedgerFromComment(github.comments[0]!.body).ledger).toEqual(
      ledger,
    );
  });
});

describe("@claude review", () => {
  test("runs a full review without touching the subscription label", async () => {
    const ledger = reviewLedger();
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_review",
      addSubscriptionLabel: false,
      removeSubscriptionLabel: false,
      resetBudget: false,
    });
    expect(github.writeMethods()).not.toContain("addLabel");
    expect(github.writeMethods()).not.toContain("removeLabel");
    expect(publish.outputs.review_round).toBe("2");
  });

  test("after a reset, a full round still verifies open Important findings and passes when FIXED", async () => {
    const fp = "a".repeat(64);
    const ledger = reviewLedger({
      round: 3,
      status: "escalated",
      last_reviewed_head_sha: "head-sha",
      findings: [
        openImportant({
          fingerprint: fp,
          first_seen_round: 1,
          last_seen_round: 3,
          thread_id: "PRRT_1",
          thread_comment_id: 501,
          summary: "value.foo() dereferences maybe()",
        }),
      ],
    });
    const thread: ReviewThreadSnapshot = {
      id: "PRRT_1",
      isResolved: false,
      isOutdated: false,
      path: "src/app.ts",
      line: 3,
      startedByUs: true,
      comments: [
        {
          id: "PRRC_1",
          databaseId: 501,
          authorLogin: "github-actions[bot]",
          authorType: "Bot",
          body: `value.foo() dereferences maybe()\n\n${findingMarker(fp)}`,
          isOurMarker: true,
        },
      ],
    };
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
      threads: [thread],
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review" }),
      structured: JSON.stringify({
        findings: [],
        verifications: [
          {
            fingerprint: fp,
            verdict: "FIXED",
            evidence: "value is now null-checked at src/app.ts:3",
          },
        ],
      }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate).toMatchObject({
      reason: "run-full",
      resetBudget: true,
    });
    const prompt = prepare.outputs.prompt;
    // Full discovery still happens, and the open finding is verified too.
    expect(prompt).toContain("High-signal checklist");
    expect(prompt).toContain(
      "Closed-set verification of previously open Important findings",
    );
    expect(prompt).toContain(fp);
    expect(prompt).toContain("FIXED");
    expect(prompt).toContain("NOT_FIXED");
    expect(prompt).toContain("DISMISSED_BY_REPLY");
    expect(prompt).toContain("followup_reply");

    expect(publish.outputs.review_verdict).toBe("pass");
    expect(publish.outputs.review_round).toBe("1");
    expect(publish.outputs.review_important_count).toBe("0");
    const nextLedger = JSON.parse(publish.outputs.review_ledger) as Ledger;
    expect(nextLedger.status).toBe("converged");
    expect(nextLedger.round).toBe(1);
    expect(nextLedger.findings[0]!.status).toBe("fixed");
    expect(nextLedger.fixed_total).toBe(1);
    expect(github.writeMethods()).toContain("resolveReviewThread");
    expect(github.writeMethods()).not.toContain("createIssueComment");
    expect(
      github.writes.filter(
        (write) => write.method === "createPullRequestReview",
      ),
    ).toHaveLength(0);
  });

  test("after a reset, NOT_FIXED keeps the finding open and counts the fresh round budget", async () => {
    const fp = "a".repeat(64);
    const ledger = reviewLedger({
      round: 3,
      status: "escalated",
      last_reviewed_head_sha: "head-sha",
      findings: [
        openImportant({
          fingerprint: fp,
          first_seen_round: 1,
          last_seen_round: 3,
        }),
      ],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const git = new InMemoryGitPort();
    const { prepare, publish } = await runFlow({
      github,
      git,
      event: makeIssueCommentEvent({ body: "@claude review" }),
      structured: JSON.stringify({
        findings: [],
        verifications: [
          {
            fingerprint: fp,
            verdict: "NOT_FIXED",
            evidence: "still unguarded",
          },
        ],
      }),
    });
    expect(prepare.store.state?.gate.resetBudget).toBe(true);
    expect(publish.outputs.review_verdict).toBe("fail");
    expect(publish.outputs.review_round).toBe("1");
    expect(publish.outputs.review_important_count).toBe("1");
    const nextLedger = JSON.parse(publish.outputs.review_ledger) as Ledger;
    expect(nextLedger.status).toBe("active");
    expect(nextLedger.round).toBe(1);
    expect(nextLedger.findings[0]!.status).toBe("open");
    expect(github.writeMethods()).not.toContain("resolveReviewThread");

    // The fresh budget counts the manual round as round 1; the next push is
    // incremental round 2 with real changes.
    github.pr = {
      ...github.pr!,
      headSha: "next-head",
      labels: ["claude-review:auto"],
    };
    const nextStore = new MemoryStateStore();
    const nextGit = new InMemoryGitPort({ diffText: OTHER_FILE_DIFF });
    const nextPrepare = await runPrepareReview({
      github,
      git: nextGit,
      store: nextStore,
      env: baseEnv(),
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(nextPrepare.outputs.should_run).toBe("true");
    expect(nextStore.state?.ledgerBefore.round).toBe(1);
    expect(nextStore.state?.gate.reason).toBe("run-incremental");
    expect(nextPrepare.outputs.prompt).toContain("Incremental re-review");
    expect(nextPrepare.outputs.prompt).toContain(fp);
  });

  test("a first full review with an empty ledger does not require verifications", async () => {
    const github = new InMemoryGitHubPort();
    const { prepare } = await runFlow({
      github,
      event: makeEventPayload({ action: "opened" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.outputs.prompt).toContain(
      "There are no open Important findings",
    );
    expect(prepare.outputs.prompt).toContain("`verifications: []`");
  });

  test("resets an escalated ledger to active with a fresh round budget", async () => {
    const ledger = reviewLedger({
      round: 3,
      status: "escalated",
      last_reviewed_head_sha: "head-sha",
      findings: [openImportant({ first_seen_round: 1, last_seen_round: 3 })],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review" }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_review",
      resetBudget: true,
      addSubscriptionLabel: false,
      removeSubscriptionLabel: false,
    });
    expect(publish.outputs.review_verdict).toBe("fail");
    expect(publish.exitCode).toBe(0);
    expect(publish.outputs.review_round).toBe("1");
    const nextLedger = JSON.parse(publish.outputs.review_ledger) as Ledger;
    expect(nextLedger.status).toBe("active");
    expect(nextLedger.round).toBe(1);
    expect(nextLedger.findings).toHaveLength(1);
    expect(publish.outputs.review_important_count).toBe("1");
    expect(github.writeMethods()).not.toContain("addLabel");
    expect(github.writeMethods()).not.toContain("removeLabel");

    // The reset ledger has a fresh budget: a subscribed push now runs again.
    github.pr = {
      ...github.pr!,
      headSha: "next-head",
      labels: ["claude-review:auto"],
    };
    const nextStore = new MemoryStateStore();
    const nextPrepare = await runPrepareReview({
      github,
      git: new InMemoryGitPort({ diffText: OTHER_FILE_DIFF }),
      store: nextStore,
      env: baseEnv(),
      event: makeEventPayload({ action: "synchronize" }),
    });
    expect(nextPrepare.outputs.should_run).toBe("true");
    expect(nextStore.state?.gate.reason).toBe("run-incremental");
    expect(nextStore.state?.ledgerBefore.status).toBe("active");
  });
});

describe("@claude review stop", () => {
  test("removes the label, marks the ledger unsubscribed and skips", async () => {
    const ledger = reviewLedger({
      round: 2,
      findings: [openImportant({ first_seen_round: 1, last_seen_round: 2 })],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review stop" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.outputs.prompt).toBe("");
    expect(prepare.outputs.claude_args).toBe("");
    expect(prepare.store.state?.gate).toMatchObject({
      shouldRun: false,
      reason: "command-stop",
      trigger: "command_stop",
      removeSubscriptionLabel: true,
      addSubscriptionLabel: false,
    });
    expect(prepare.store.state?.command).toEqual({ kind: "stop" });
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(publish.exitCode).toBe(0);
    expect(publish.outputs.review_round).toBe("2");
    expect(publish.outputs.review_important_count).toBe("1");
    expect(github.writeMethods()).toEqual([
      "removeLabel",
      "updateIssueComment",
    ]);
    expect(github.writes[0]!.args).toEqual([7, "claude-review:auto"]);
    const updatedBody = github.writes[1]!.args[1] as string;
    const parsed = parseLedgerFromComment(updatedBody).ledger;
    expect(parsed.status).toBe("unsubscribed");
    expect(parsed.round).toBe(2);
    expect(parsed.findings).toEqual(ledger.findings);
    const outputLedger = JSON.parse(publish.outputs.review_ledger) as Ledger;
    expect(outputLedger.status).toBe("unsubscribed");
    expect(outputLedger.round).toBe(2);
    expect(outputLedger.findings).toEqual(ledger.findings);
  });

  test("updates the ledger without removing a label that is absent", async () => {
    const ledger = reviewLedger({ round: 2 });
    const github = new InMemoryGitHubPort({ pr: fakePr({ labels: [] }) });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review stop" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.removeSubscriptionLabel).toBe(false);
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writeMethods()).toEqual(["updateIssueComment"]);
    expect(parseLedgerFromComment(github.comments[0]!.body).ledger.status).toBe(
      "unsubscribed",
    );
  });

  test("does not create a sticky comment when none exists", async () => {
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({ body: "@claude review stop" }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writeMethods()).toEqual(["removeLabel"]);
    expect(publish.outputs.review_round).toBe("0");
  });
});

describe("command permission and bot checks", () => {
  test("read-only comment authors are denied with zero writes and no Claude call", async () => {
    const ledger = reviewLedger({
      findings: [openImportant()],
    });
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    github.permissions.set("mallory", { permission: "read" });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({
        body: "@claude review",
        authorLogin: "mallory",
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.outputs.prompt).toBe("");
    expect(prepare.outputs.claude_args).toBe("");
    expect(prepare.store.state?.gate.reason).toBe("permission-denied");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(makeStickyBody(ledger));
  });

  test("permission API failures or 404 responses are treated as denied", async () => {
    const github = new InMemoryGitHubPort();
    github.permissions.set("mallory", null);
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({
        body: "@claude review",
        authorLogin: "mallory",
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("permission-denied");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("permission lookup errors deny the command without writing", async () => {
    const github = new InMemoryGitHubPort();
    const original = github.getCollaboratorPermission.bind(github);
    github.getCollaboratorPermission = async (login: string) => {
      if (login === "mallory") throw new Error("permission API failed");
      return original(login);
    };
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({
        body: "@claude review",
        authorLogin: "mallory",
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("permission-denied");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("unauthorized stop commands never remove labels or edit the ledger", async () => {
    const ledger = reviewLedger();
    const github = new InMemoryGitHubPort({
      pr: fakePr({ labels: ["claude-review:auto"] }),
    });
    github.permissions.set("mallory", { permission: "triage" });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({
        body: "@claude review stop",
        authorLogin: "mallory",
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("permission-denied");
    expect(prepare.store.state?.gate.removeSubscriptionLabel).toBe(false);
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
    expect(github.comments[0]!.body).toBe(makeStickyBody(ledger));
  });

  test("authorises the comment author, not the unverified event actor", async () => {
    const github = new InMemoryGitHubPort();
    github.permissions.set("mallory", { permission: "read" });
    const event = makeIssueCommentEvent({ authorLogin: "alice" });
    event.payload.comment.user = { login: "mallory", type: "User" };
    const { prepare, publish } = await runFlow({ github, event });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.store.state?.gate.reason).toBe("permission-denied");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("maintain role names are authorised through the notification payload user", async () => {
    const github = new InMemoryGitHubPort();
    github.permissions.set("bob", {
      permission: "read",
      roleName: "maintain",
    });
    const { prepare } = await runFlow({
      github,
      event: makeIssueCommentEvent({
        body: "@claude review",
        authorLogin: "bob",
      }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate.trigger).toBe("command_review");
  });

  test("bot actors are denied by default even with admin permission", async () => {
    const ledger = reviewLedger();
    const github = new InMemoryGitHubPort();
    github.permissions.set("dependabot[bot]", { permission: "admin" });
    github.addStickyComment(makeStickyBody(ledger));
    const { prepare, publish } = await runFlow({
      github,
      event: makeIssueCommentEvent({
        body: "@claude review",
        authorLogin: "dependabot[bot]",
        authorType: "Bot",
      }),
    });
    expect(prepare.outputs.should_run).toBe("false");
    expect(prepare.outputs.prompt).toBe("");
    expect(prepare.store.state?.gate.reason).toBe("bot-actor");
    expect(publish.outputs.review_verdict).toBe("skipped");
    expect(github.writes).toEqual([]);
  });

  test("allowed_bots admits listed bot actors without a permission lookup", async () => {
    const github = new InMemoryGitHubPort();
    github.permissions.set("dependabot[bot]", null);
    const { prepare, publish } = await runFlow({
      github,
      env: baseEnv({ ALLOWED_BOTS: "dependabot[bot]" }),
      event: makeIssueCommentEvent({
        body: "@claude review",
        authorLogin: "dependabot[bot]",
        authorType: "Bot",
      }),
    });
    expect(prepare.outputs.should_run).toBe("true");
    expect(prepare.store.state?.gate.reason).toBe("run-full");
    expect(publish.outputs.review_verdict).toBe("pass");
  });
});
