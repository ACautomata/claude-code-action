import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import {
  decideRun,
  detectOpenImportantStateChange,
  hasReviewCommandPermission,
  isAllowedBotActor,
  isBotActor,
  type DecideRunInput,
} from "../../src/review/skip";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import { defaultConfig, defaultPr, makeLedger, SAMPLE_DIFF } from "./fakes";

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

function baseInput(overrides: Partial<DecideRunInput> = {}): DecideRunInput {
  return {
    config: defaultConfig(),
    pr: defaultPr(),
    ledger: makeLedger(),
    changeHash: "change-hash",
    rulesBranch: "main",
    allowForkPrs: false,
    eventName: "pull_request",
    eventAction: "opened",
    command: null,
    hasOpenImportantStateChange: false,
    issueIsPullRequest: true,
    commentAuthor: { login: "alice", type: "User" },
    commentPermission: { permission: "write" },
    ...overrides,
  };
}

function reviewedLedger(overrides: Partial<Ledger> = {}): Ledger {
  return makeLedger({
    round: 1,
    status: "active",
    last_reviewed_head_sha: "old-head",
    last_reviewed_change_hash: "old-change",
    ...overrides,
  });
}

const subscribedPr = defaultPr({
  labels: ["claude-review:auto"],
  eventAction: "synchronize",
  headSha: "new-head",
});

describe("decideRun pull_request matrix", () => {
  test("opened runs a full review without touching the subscription label", () => {
    const decision = decideRun(baseInput());
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "opened",
      addSubscriptionLabel: false,
      removeSubscriptionLabel: false,
      resetBudget: false,
    });
  });

  test("ready_for_review runs a full review without touching the label", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "ready_for_review",
        pr: defaultPr({ eventAction: "ready_for_review" }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "ready_for_review",
      addSubscriptionLabel: false,
    });
  });

  test("reopened runs a full review without touching the label", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "reopened",
        pr: defaultPr({ eventAction: "reopened" }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "reopened",
      addSubscriptionLabel: false,
      removeSubscriptionLabel: false,
      resetBudget: false,
    });
  });

  test("reopened on an already reviewed head skips as same-head", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "reopened",
        pr: defaultPr({ headSha: "head-sha", eventAction: "reopened" }),
        ledger: reviewedLedger({ last_reviewed_head_sha: "head-sha" }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "same-head",
      trigger: "reopened",
    });
  });

  test("draft pull requests skip without running", () => {
    const decision = decideRun(baseInput({ pr: defaultPr({ isDraft: true }) }));
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "draft",
    });
  });

  test("draft pull requests skip on synchronize even when subscribed", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: defaultPr({
          isDraft: true,
          labels: ["claude-review:auto"],
          headSha: "new-head",
        }),
        ledger: reviewedLedger(),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({ shouldRun: false, reason: "draft" });
  });

  test("fork pull requests are refused unless allow_fork_prs is true", () => {
    const refused = decideRun(
      baseInput({ pr: defaultPr({ isFork: true }), allowForkPrs: false }),
    );
    expect(refused).toMatchObject({
      shouldRun: false,
      reason: "fork-refused",
    });
    const allowed = decideRun(
      baseInput({ pr: defaultPr({ isFork: true }), allowForkPrs: true }),
    );
    expect(allowed.shouldRun).toBe(true);
  });

  test("unsupported events and actions skip", () => {
    expect(
      decideRun(baseInput({ eventName: "push", eventAction: undefined }))
        .reason,
    ).toBe("unsupported-event");
    expect(decideRun(baseInput({ eventAction: "closed" })).reason).toBe(
      "unsupported-event",
    );
    expect(
      decideRun(baseInput({ eventName: "pull_request_review_comment" })).reason,
    ).toBe("unsupported-event");
  });

  test("synchronize without the subscription label is unsubscribed", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: defaultPr({ headSha: "new-head", eventAction: "synchronize" }),
        ledger: reviewedLedger(),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "unsubscribed",
      trigger: "synchronize",
    });
  });

  test("synchronize is skipped when the ledger status is unsubscribed", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({ status: "unsubscribed" }),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "unsubscribed",
    });
  });

  test("synchronize is skipped when the ledger status is converged", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({ status: "converged" }),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "converged",
    });
  });

  test("synchronize is skipped when the ledger status is escalated", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({ status: "escalated", round: 3 }),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "escalated",
    });
  });

  test("synchronize with the same head as a completed review is skipped", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({ last_reviewed_head_sha: "new-head" }),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "same-head",
    });
  });

  test("synchronize with an unchanged diff hash is skipped", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({ last_reviewed_change_hash: "same-hash" }),
        changeHash: "same-hash",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "no-change",
    });
  });

  test("synchronize with an unchanged diff hash still runs when thread state changed", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({ last_reviewed_change_hash: "same-hash" }),
        changeHash: "same-hash",
        hasOpenImportantStateChange: true,
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-incremental",
      trigger: "synchronize",
    });
  });

  test("synchronize with real changes and a subscription label runs incremental", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger(),
        changeHash: "new-change",
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-incremental",
      trigger: "synchronize",
      addSubscriptionLabel: false,
    });
  });

  test("synchronize on a subscribed PR with no prior ledger runs", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: makeLedger(),
        changeHash: "new-change",
      }),
    );
    expect(decision.shouldRun).toBe(true);
    expect(decision.reason).toBe("run-incremental");
  });
});

describe("unchanged changeHash across empty commits, merges and rebases", () => {
  const before = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,2 +10,3 @@
 const keep = 1;
+const added = 2;
 const end = 3;
`;
  const afterRebase = `diff --git a/src/app.ts b/src/app.ts
index 3333333..4444444 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -42,9 +42,10 @@
 const keep = 1;
+const added = 2;
 const end = 3;
`;
  const realChange = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,2 +10,3 @@
 const keep = 1;
+const added = 3;
 const end = 3;
`;

  test("same changed lines at different positions hash identically", () => {
    expect(parseUnifiedDiff(afterRebase).changeHash).toBe(
      parseUnifiedDiff(before).changeHash,
    );
  });

  test("empty diffs hash identically", () => {
    expect(parseUnifiedDiff("").changeHash).toBe(
      parseUnifiedDiff("\n\n").changeHash,
    );
  });

  test("real content changes hash differently", () => {
    expect(parseUnifiedDiff(realChange).changeHash).not.toBe(
      parseUnifiedDiff(before).changeHash,
    );
  });

  test("synchronize skips an empty commit that reproduces the same diff hash", () => {
    const changeHash = parseUnifiedDiff(afterRebase).changeHash;
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({
          last_reviewed_head_sha: "old-head",
          last_reviewed_change_hash: parseUnifiedDiff(before).changeHash,
        }),
        changeHash,
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "no-change",
    });
  });

  test("synchronize runs when the diff content changed", () => {
    const decision = decideRun(
      baseInput({
        eventAction: "synchronize",
        pr: subscribedPr,
        ledger: reviewedLedger({
          last_reviewed_head_sha: "old-head",
          last_reviewed_change_hash: parseUnifiedDiff(before).changeHash,
        }),
        changeHash: parseUnifiedDiff(realChange).changeHash,
      }),
    );
    expect(decision.shouldRun).toBe(true);
    expect(decision.reason).toBe("run-incremental");
    expect(decision.changeHash).toBe(parseUnifiedDiff(realChange).changeHash);
  });
});

describe("decideRun issue_comment validation", () => {
  test("non-PR issue comments skip as not-pr", () => {
    const decision = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        issueIsPullRequest: false,
        command: { kind: "review" },
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "not-pr",
    });
  });

  test("non-command comments skip as not-command", () => {
    const decision = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        command: null,
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "not-command",
    });
  });

  test("only created issue_comment actions are accepted", () => {
    for (const action of ["edited", "deleted"]) {
      const decision = decideRun(
        baseInput({
          eventName: "issue_comment",
          eventAction: action,
          command: { kind: "review" },
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: false,
        reason: "unsupported-event",
      });
    }
  });

  test("bot actors are denied by default", () => {
    for (const author of [
      { login: "dependabot[bot]", type: "Bot" },
      { login: "copilot", type: "Bot" },
      { login: "some-bot[bot]", type: "User" },
    ]) {
      const decision = decideRun(
        baseInput({
          eventName: "issue_comment",
          eventAction: "created",
          command: { kind: "review" },
          commentAuthor: author,
          commentPermission: { permission: "admin" },
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: false,
        reason: "bot-actor",
      });
    }
  });

  test("allowed_bots admits listed bots and wildcard", () => {
    const exact = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        command: { kind: "review" },
        config: defaultConfig({ allowedBots: "dependabot[bot]" }),
        commentAuthor: { login: "dependabot[bot]", type: "Bot" },
        commentPermission: null,
      }),
    );
    expect(exact.shouldRun).toBe(true);

    const normalized = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        command: { kind: "review" },
        config: defaultConfig({ allowedBots: "dependabot" }),
        commentAuthor: { login: "Dependabot[bot]", type: "Bot" },
        commentPermission: null,
      }),
    );
    expect(normalized.shouldRun).toBe(true);

    const wildcard = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        command: { kind: "review" },
        config: defaultConfig({ allowedBots: "*" }),
        commentAuthor: { login: "copilot", type: "Bot" },
        commentPermission: null,
      }),
    );
    expect(wildcard.shouldRun).toBe(true);

    const unlisted = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        command: { kind: "review" },
        config: defaultConfig({ allowedBots: "dependabot[bot]" }),
        commentAuthor: { login: "other[bot]", type: "Bot" },
        commentPermission: { permission: "admin" },
      }),
    );
    expect(unlisted.reason).toBe("bot-actor");
  });

  test("human command authors need write, maintain or admin permission", () => {
    const command = { kind: "review" as const };
    for (const permission of [
      { permission: "write" },
      { permission: "admin" },
      { permission: "maintain" },
      { permission: "write", roleName: "write" },
      { permission: "read", roleName: "maintain" },
      { permission: "read", roleName: "admin" },
    ]) {
      const decision = decideRun(
        baseInput({
          eventName: "issue_comment",
          eventAction: "created",
          command,
          commentAuthor: { login: "bob", type: "User" },
          commentPermission: permission,
        }),
      );
      expect(decision.shouldRun).toBe(true);
      expect(decision.reason).toBe("run-full");
    }

    for (const permission of [
      { permission: "read" },
      { permission: "triage" },
      { permission: "none" },
      { permission: "read", roleName: "read" },
      {},
      null,
      undefined,
    ]) {
      const decision = decideRun(
        baseInput({
          eventName: "issue_comment",
          eventAction: "created",
          command,
          commentAuthor: { login: "bob", type: "User" },
          commentPermission: permission,
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: false,
        reason: "permission-denied",
      });
    }
  });

  test("missing comment authors are denied without permission data", () => {
    const decision = decideRun(
      baseInput({
        eventName: "issue_comment",
        eventAction: "created",
        command: { kind: "review" },
        commentAuthor: null,
        commentPermission: null,
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "permission-denied",
    });
  });
});

describe("decideRun commands", () => {
  const commandInput = (overrides: Partial<DecideRunInput> = {}) =>
    baseInput({
      eventName: "issue_comment",
      eventAction: "created",
      commentAuthor: { login: "maintainer", type: "User" },
      commentPermission: { permission: "write" },
      ...overrides,
    });

  test("@claude review runs a full review without touching the label", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "review" },
        pr: defaultPr({ labels: ["claude-review:auto"] }),
        ledger: reviewedLedger(),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_review",
      command: { kind: "review" },
      addSubscriptionLabel: false,
      removeSubscriptionLabel: false,
      resetBudget: false,
    });
  });

  test("@claude review re-runs even when the head was already reviewed", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "review" },
        pr: defaultPr({ headSha: "old-head" }),
        ledger: reviewedLedger({ last_reviewed_head_sha: "old-head" }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_review",
    });
  });

  test("@claude review resets the budget when the ledger is escalated", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "review" },
        ledger: reviewedLedger({ status: "escalated", round: 3 }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_review",
      resetBudget: true,
    });
  });

  test("@claude review does not reset a converged or unsubscribed ledger", () => {
    for (const status of ["active", "converged", "unsubscribed"] as const) {
      const decision = decideRun(
        commandInput({
          command: { kind: "review" },
          ledger: reviewedLedger({ status, round: 2 }),
        }),
      );
      expect(decision.shouldRun).toBe(true);
      expect(decision.resetBudget).toBe(false);
    }
  });

  test("@claude review always adds the subscription label and reviews", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "always" },
        pr: defaultPr({ headSha: "new-head" }),
        ledger: reviewedLedger(),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: true,
      reason: "run-full",
      trigger: "command_always",
      addSubscriptionLabel: true,
      removeSubscriptionLabel: false,
      resetBudget: false,
    });
  });

  test("@claude review always on an already reviewed head only adds the label", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "always" },
        pr: defaultPr({ headSha: "old-head" }),
        ledger: reviewedLedger({ last_reviewed_head_sha: "old-head" }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "same-head",
      trigger: "command_always",
      addSubscriptionLabel: true,
      removeSubscriptionLabel: false,
    });
  });

  test("@claude review always does not reset an escalated budget", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "always" },
        pr: defaultPr({ headSha: "new-head" }),
        ledger: reviewedLedger({ status: "escalated", round: 3 }),
      }),
    );
    expect(decision.shouldRun).toBe(true);
    expect(decision.resetBudget).toBe(false);
  });

  test("@claude review stop unsubscribes and removes the label when present", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "stop" },
        pr: defaultPr({ labels: ["claude-review:auto"] }),
        ledger: reviewedLedger({ round: 2 }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "command-stop",
      trigger: "command_stop",
      command: { kind: "stop" },
      removeSubscriptionLabel: true,
      addSubscriptionLabel: false,
    });
  });

  test("@claude review stop only updates the ledger when the label is absent", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "stop" },
        pr: defaultPr({ labels: [] }),
        ledger: reviewedLedger({ round: 2 }),
      }),
    );
    expect(decision).toMatchObject({
      shouldRun: false,
      reason: "command-stop",
      trigger: "command_stop",
      removeSubscriptionLabel: false,
    });
  });

  test("unauthorized or bot stop commands never touch the label", () => {
    const denied = decideRun(
      commandInput({
        command: { kind: "stop" },
        pr: defaultPr({ labels: ["claude-review:auto"] }),
        commentAuthor: { login: "outsider", type: "User" },
        commentPermission: { permission: "read" },
      }),
    );
    expect(denied).toMatchObject({
      shouldRun: false,
      reason: "permission-denied",
      removeSubscriptionLabel: false,
    });
    const bot = decideRun(
      commandInput({
        command: { kind: "stop" },
        pr: defaultPr({ labels: ["claude-review:auto"] }),
        commentAuthor: { login: "dependabot[bot]", type: "Bot" },
      }),
    );
    expect(bot).toMatchObject({
      shouldRun: false,
      reason: "bot-actor",
      removeSubscriptionLabel: false,
    });
  });

  test("@claude review skips a draft pull request", () => {
    const decision = decideRun(
      commandInput({
        command: { kind: "review" },
        pr: defaultPr({ isDraft: true }),
      }),
    );
    expect(decision).toMatchObject({ shouldRun: false, reason: "draft" });
  });

  test("commands respect fork refusal and custom subscription labels", () => {
    const forkRefused = decideRun(
      commandInput({
        command: { kind: "review" },
        pr: defaultPr({ isFork: true }),
        allowForkPrs: false,
      }),
    );
    expect(forkRefused).toMatchObject({
      shouldRun: false,
      reason: "fork-refused",
    });

    const custom = decideRun(
      commandInput({
        command: { kind: "stop" },
        config: defaultConfig({ subscriptionLabel: "bot:review" }),
        pr: defaultPr({ labels: ["bot:review"] }),
      }),
    );
    expect(custom.removeSubscriptionLabel).toBe(true);
  });
});

describe("bot and permission helpers", () => {
  test("isBotActor detects suffixed logins and bot types", () => {
    expect(isBotActor("dependabot[bot]", "User")).toBe(true);
    expect(isBotActor("copilot", "Bot")).toBe(true);
    expect(isBotActor("alice", "User")).toBe(false);
    expect(isBotActor("", "Bot")).toBe(true);
    expect(isBotActor("alice", undefined)).toBe(false);
  });

  test("isAllowedBotActor follows the existing allowed_bots rules", () => {
    expect(isAllowedBotActor("dependabot[bot]", "")).toBe(false);
    expect(isAllowedBotActor("dependabot[bot]", "   ")).toBe(false);
    expect(isAllowedBotActor("dependabot[bot]", "*")).toBe(true);
    expect(isAllowedBotActor("dependabot[bot]", "dependabot")).toBe(true);
    expect(
      isAllowedBotActor("Dependabot[bot]", "other, dependabot[bot] "),
    ).toBe(true);
    expect(isAllowedBotActor("other[bot]", "dependabot[bot]")).toBe(false);
    expect(isAllowedBotActor("alice", "alice")).toBe(false);
  });

  test("hasReviewCommandPermission accepts write, maintain and admin", () => {
    expect(hasReviewCommandPermission({ permission: "write" })).toBe(true);
    expect(hasReviewCommandPermission({ permission: "admin" })).toBe(true);
    expect(hasReviewCommandPermission({ permission: "maintain" })).toBe(true);
    expect(hasReviewCommandPermission({ roleName: "maintain" })).toBe(true);
    expect(hasReviewCommandPermission({ roleName: "admin" })).toBe(true);
    expect(hasReviewCommandPermission({ roleName: "write" })).toBe(true);
    expect(hasReviewCommandPermission({ permission: "read" })).toBe(false);
    expect(hasReviewCommandPermission({ permission: "triage" })).toBe(false);
    expect(hasReviewCommandPermission({ permission: "none" })).toBe(false);
    expect(hasReviewCommandPermission(null)).toBe(false);
    expect(hasReviewCommandPermission(undefined)).toBe(false);
  });
});

describe("detectOpenImportantStateChange", () => {
  test("returns false when there is nothing to compare", () => {
    expect(detectOpenImportantStateChange(makeLedger(), [])).toBe(false);
    expect(
      detectOpenImportantStateChange(
        makeLedger({ findings: [openImportant()] }),
        [],
      ),
    ).toBe(false);
  });

  test("detects a resolved open Important thread", () => {
    const ledger = makeLedger({
      findings: [openImportant({ thread_id: "T1" })],
    });
    expect(
      detectOpenImportantStateChange(ledger, [
        {
          id: "T1",
          isResolved: true,
          comments: [{}, {}],
        },
      ]),
    ).toBe(true);
  });

  test("detects new comments on an open Important thread", () => {
    const ledger = makeLedger({
      findings: [
        openImportant({
          thread_id: "T1",
          last_seen_thread_comment_count: 2,
        }),
      ],
    });
    expect(
      detectOpenImportantStateChange(ledger, [
        {
          id: "T1",
          isResolved: false,
          comments: [{}, {}, {}],
        },
      ]),
    ).toBe(true);
    expect(
      detectOpenImportantStateChange(ledger, [
        {
          id: "T1",
          isResolved: false,
          comments: [{}, {}],
        },
      ]),
    ).toBe(false);
  });

  test("ignores non-Important and closed findings", () => {
    const ledger = makeLedger({
      findings: [
        openImportant({
          severity: "Nit",
          status: "open",
          thread_id: "T1",
          last_seen_thread_comment_count: 1,
        }),
        openImportant({
          status: "fixed",
          thread_id: "T2",
          last_seen_thread_comment_count: 1,
        }),
      ],
    });
    expect(
      detectOpenImportantStateChange(ledger, [
        { id: "T1", isResolved: true, comments: [] },
        { id: "T2", isResolved: true, comments: [] },
      ]),
    ).toBe(false);
  });
});

void SAMPLE_DIFF;

describe("opened and ready_for_review skip on unchanged state", () => {
  test("opened and ready_for_review skip as same-head when the ledger already reviewed the head", () => {
    for (const action of ["opened", "ready_for_review"] as const) {
      const decision = decideRun(
        baseInput({
          eventAction: action,
          pr: defaultPr({ headSha: "head-sha", eventAction: action }),
          ledger: reviewedLedger({ last_reviewed_head_sha: "head-sha" }),
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: false,
        reason: "same-head",
        trigger: action,
      });
    }
  });

  test("ready to draft to ready on the same head does not review twice or increment the round", () => {
    const ledger = reviewedLedger({
      round: 1,
      last_reviewed_head_sha: "head-sha",
      last_reviewed_change_hash: "change-hash",
    });
    for (const action of ["ready_for_review", "opened"] as const) {
      const decision = decideRun(
        baseInput({
          eventAction: action,
          pr: defaultPr({ headSha: "head-sha", eventAction: action }),
          ledger,
          changeHash: "change-hash",
        }),
      );
      expect(decision.shouldRun).toBe(false);
      expect(decision.reason).toBe("same-head");
    }
  });

  test("opened and ready_for_review skip as no-change when the diff hash is unchanged", () => {
    for (const action of ["opened", "ready_for_review"] as const) {
      const decision = decideRun(
        baseInput({
          eventAction: action,
          pr: defaultPr({
            headSha: "new-head",
            eventAction: action,
          }),
          ledger: reviewedLedger({
            last_reviewed_head_sha: "old-head",
            last_reviewed_change_hash: "same-hash",
          }),
          changeHash: "same-hash",
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: false,
        reason: "no-change",
        trigger: action,
      });
    }
  });

  test("opened and ready_for_review still run when thread state changed on the same diff hash", () => {
    for (const action of ["opened", "ready_for_review"] as const) {
      const decision = decideRun(
        baseInput({
          eventAction: action,
          pr: defaultPr({ headSha: "new-head", eventAction: action }),
          ledger: reviewedLedger({
            last_reviewed_head_sha: "old-head",
            last_reviewed_change_hash: "same-hash",
          }),
          changeHash: "same-hash",
          hasOpenImportantStateChange: true,
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: true,
        reason: "run-full",
        trigger: action,
      });
    }
  });

  test("opened and ready_for_review skip closed statuses before running", () => {
    for (const action of ["opened", "ready_for_review"] as const) {
      for (const status of [
        "unsubscribed",
        "converged",
        "escalated",
      ] as const) {
        const decision = decideRun(
          baseInput({
            eventAction: action,
            pr: defaultPr({ eventAction: action }),
            ledger: reviewedLedger({ status }),
          }),
        );
        expect(decision).toMatchObject({
          shouldRun: false,
          reason: status,
          trigger: action,
        });
      }
    }
  });

  test("the first opened or ready_for_review with no ledger still runs full", () => {
    for (const action of ["opened", "ready_for_review"] as const) {
      const decision = decideRun(
        baseInput({
          eventAction: action,
          pr: defaultPr({ eventAction: action }),
          ledger: makeLedger(),
        }),
      );
      expect(decision).toMatchObject({
        shouldRun: true,
        reason: "run-full",
        trigger: action,
      });
    }
  });
});
