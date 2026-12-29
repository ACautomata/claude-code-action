import { describe, expect, test } from "bun:test";
import { parseUnifiedDiff } from "../../src/review/diff";
import { runPrepareReview } from "../../src/review/prepare-review";
import { buildIncrementalPrompt } from "../../src/review/prompt-incremental";
import { buildReviewPrompt } from "../../src/review/prompt";
import type { PromptBuildInput } from "../../src/review/prompt";
import type { ReviewThreadSnapshot } from "../../src/review/ports";
import type { Ledger, LedgerFinding } from "../../src/review/types";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  defaultRules,
  InMemoryGitHubPort,
  InMemoryGitPort,
  makeEventPayload,
  makeLedger,
  makeStickyBody,
  MemoryStateStore,
  SAMPLE_DIFF,
} from "./fakes";

const openFp = "a".repeat(64);
const dismissedFp = "b".repeat(64);
const fixedFp = "c".repeat(64);

function finding(overrides: Partial<LedgerFinding>): LedgerFinding {
  return {
    fingerprint: openFp,
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 1,
    fix_attempts: 0,
    followup_replies: 0,
    line_start: 3,
    line_end: 3,
    root_cause_class: "missing-null-check",
    summary: "maybe() can return null before value.foo()",
    ...overrides,
  };
}

const ledger: Ledger = makeLedger({
  round: 1,
  last_reviewed_head_sha: "old-head",
  last_reviewed_change_hash: "old-hash",
  findings: [
    finding({}),
    finding({
      fingerprint: dismissedFp,
      file: "src/other.ts",
      category: "security",
      status: "dismissed",
      summary: "reported secret",
    }),
    finding({
      fingerprint: fixedFp,
      file: "src/fixed.ts",
      category: "correctness",
      status: "fixed",
      summary: "already fixed",
    }),
  ],
});

const threads: ReviewThreadSnapshot[] = [
  {
    id: "PRRT_thread_1",
    isResolved: false,
    isOutdated: false,
    path: "src/app.ts",
    line: 3,
    startedByUs: true,
    comments: [
      {
        id: "PRRC_1",
        databaseId: 1001,
        authorLogin: "github-actions[bot]",
        authorType: "Bot",
        body: `<!-- claude-review-finding:v1:${openFp} -->\nnull check missing`,
        isOurMarker: true,
      },
      {
        id: "PRRC_2",
        databaseId: 1002,
        authorLogin: "alice",
        authorType: "User",
        body: "maybe() is guaranteed non-null here by the parser",
        isOurMarker: false,
      },
    ],
  },
];

const FIX_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@
 import { x } from "./x";
+value.foo();
 export function run() {
   return 0;
 }
`;

function promptInput(
  overrides: Partial<PromptBuildInput> = {},
): PromptBuildInput {
  return {
    pr: defaultPr({ eventAction: "synchronize" }),
    config: defaultConfig(),
    gate: defaultGate({
      reason: "run-incremental",
      trigger: "synchronize",
      changeHash: parseUnifiedDiff(FIX_DIFF).changeHash,
    }),
    ledger,
    rules: defaultRules(),
    round: 2,
    diffText: FIX_DIFF,
    diffSource: "fix",
    existingThreads: threads,
    ...overrides,
  };
}

describe("incremental review prompt", () => {
  test("uses the two-stage template with Stage A before Stage B", () => {
    const prompt = buildReviewPrompt(promptInput());

    expect(prompt).toContain("Incremental re-review");
    const stageA = prompt.indexOf("Stage A");
    const stageB = prompt.indexOf("Stage B");
    expect(stageA).toBeGreaterThan(-1);
    expect(stageB).toBeGreaterThan(stageA);
    expect(prompt).toContain("Closed-set verification");
    expect(prompt).toContain("Delta-only");
    expect(prompt).toContain("verifications");
  });

  test("Stage A lists every open Important fingerprint and verdict options", () => {
    const prompt = buildReviewPrompt(promptInput());

    expect(prompt).toContain(openFp);
    expect(prompt).toContain("FIXED");
    expect(prompt).toContain("NOT_FIXED");
    expect(prompt).toContain("DISMISSED_BY_REPLY");
    expect(prompt).toContain("remaining_instances");
    expect(prompt).toContain("missing-null-check");
    expect(prompt).toContain("exactly one");
    // Closed findings are not in the closed-set verification list.
    const stageASection = prompt.slice(
      prompt.indexOf("### Stage A"),
      prompt.indexOf("### Stage B"),
    );
    expect(stageASection).toContain(openFp);
    expect(stageASection).not.toContain(dismissedFp);
    expect(stageASection).not.toContain(fixedFp);
  });

  test("injects known (file, category) pairs and the no-re-report rule", () => {
    const prompt = buildReviewPrompt(promptInput());

    expect(prompt).toContain("(file, category)");
    expect(prompt).toContain("src/app.ts (correctness)");
    expect(prompt).toContain("src/other.ts (security)");
    expect(prompt).toContain("src/fixed.ts (correctness)");
    expect(prompt).toContain("Do NOT report");
    expect(prompt).toContain("line numbers");
    expect(prompt).toContain("dismissed");
  });

  test("Stage B restricts new findings to the fix diff and mentions oscillation", () => {
    const prompt = buildReviewPrompt(promptInput());

    expect(prompt).toContain('source="fix"');
    expect(prompt).toContain("+value.foo();");
    expect(prompt).toContain("enabling_diff_line");
    expect(prompt).toContain("oscillation_of");
    expect(prompt).toContain("deferred");
  });

  test("includes author replies and the one-round boundary", () => {
    const prompt = buildReviewPrompt(promptInput());

    expect(prompt).toContain("<untrusted_author_replies>");
    expect(prompt).toContain(
      "maybe() is guaranteed non-null here by the parser",
    );
    expect(prompt).toContain("One round is enough");
    expect(prompt).toContain("followup_reply");
    expect(prompt).toContain("at most one");
  });

  test("does not use the round-one full-review checklist", () => {
    const prompt = buildReviewPrompt(promptInput());
    expect(prompt).not.toContain("High-signal checklist");
    expect(prompt).not.toContain("Round 1: full PR review");
  });

  test("buildIncrementalPrompt is a pure function over the prompt input", () => {
    const text = buildIncrementalPrompt(promptInput());
    expect(text).toContain("Stage A");
    expect(text).toContain("Stage B");
    expect(text).toContain(openFp);
    const empty = buildIncrementalPrompt(
      promptInput({ ledger: makeLedger({ round: 1 }) }),
    );
    expect(empty).toContain("No open Important findings");
  });
});

describe("prepare flow selects the incremental template on round 2", () => {
  test("an open Important ledger entry triggers the two-stage prompt with the fix diff", async () => {
    const github = new InMemoryGitHubPort({
      threads,
    });
    github.pr = { ...github.pr!, labels: ["claude-review:auto"] };
    github.addStickyComment(makeStickyBody(ledger));
    const git = new InMemoryGitPort({ diffText: SAMPLE_DIFF });
    git.diffByRange.set("old-head..head-sha", FIX_DIFF);
    const store = new MemoryStateStore();
    const result = await runPrepareReview({
      github,
      git,
      store,
      env: {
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
      },
      event: makeEventPayload({ action: "synchronize" }),
    });

    expect(result.outputs.should_run).toBe("true");
    expect(store.state?.gate.reason).toBe("run-incremental");
    expect(store.state?.ledgerBefore.round).toBe(1);
    expect(store.state?.fixDiffIndex).not.toBeNull();
    const prompt = result.outputs.prompt;
    expect(prompt).toContain("Incremental re-review");
    expect(prompt).toContain("Stage A");
    expect(prompt).toContain("Stage B");
    expect(prompt).toContain(openFp);
    expect(prompt).toContain('source="fix"');
    expect(prompt).toContain("+value.foo();");
    expect(prompt).toContain(
      "maybe() is guaranteed non-null here by the parser",
    );
    expect(prompt).not.toContain("Round 1: full PR review");
  });
});
