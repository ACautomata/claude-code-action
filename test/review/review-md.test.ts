import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseUnifiedDiff } from "../../src/review/diff";
import { reduceReview } from "../../src/review/reducer";
import type { ReduceInput } from "../../src/review/reducer";
import {
  applyBranchProtection,
  buildEffectiveRules,
  globToRegExp,
  matchesExcludedGlob,
  MAX_REVIEW_MD_CHARS,
  parseReviewMd,
  renderRulesPromptBlock,
} from "../../src/review/review-md";
import {
  defaultConfig,
  defaultGate,
  defaultPr,
  makeOutcome,
  makeRawFinding,
  SAMPLE_DIFF,
} from "./fakes";

const TEMPLATE = `# Review instructions

## What Important means here

Reserve Important for findings that break behavior or leak data.
Style, naming, and refactoring suggestions are Nit at most.

## Cap the nits

Report at most 8 Nits per review.

## Do not report

- Anything CI already enforces: lint, formatting, type errors
- Generated files under \`src/gen/\` and any \`*.lock\` file
- \`**/*.snap\`

## Always check

- New API routes have an integration test
- Log lines do not include email addresses
`;

function reduceInput(
  outcome: ReduceInput["outcome"],
  overrides: Partial<ReduceInput> = {},
): ReduceInput {
  return {
    ledger: {
      version: 1,
      round: 0,
      last_reviewed_head_sha: null,
      last_reviewed_change_hash: null,
      status: "active",
      findings: [],
      review_rules_sha: null,
      totals: {
        posted_important: 0,
        suppressed_repeats: 0,
        out_of_delta_suppressed: 0,
      },
      fixed_total: 0,
      dismissed_total: 0,
      first_round_completed: false,
      first_round_passed: null,
      first_round_open_important: null,
    },
    pr: defaultPr(),
    config: defaultConfig(),
    gate: defaultGate(),
    outcome,
    fullDiff: parseUnifiedDiff(SAMPLE_DIFF),
    fixDiff: null,
    existingThreads: [],
    ...overrides,
  };
}

describe("parseReviewMd", () => {
  test("normalizes the four documented section headings", () => {
    const parsed = parseReviewMd(`# Title

##   what IMPORTANT  means here:

Important means behavior-breaking bugs.

## CAP THE NITS

Report at most 2 Nits per review.

## do not report

- \`src/gen/**\`

## Always  Check

- Check tenant scoping.
`);
    expect(parsed.importantDefinition).toBe(
      "Important means behavior-breaking bugs.",
    );
    expect(parsed.capNits).toBe(2);
    expect(parsed.excludedPatterns).toEqual(["src/gen/**"]);
    expect(parsed.alwaysCheck).toEqual(["Check tenant scoping."]);
  });

  test("parses numeric and word Nit caps", () => {
    expect(
      parseReviewMd("## Cap the nits\nReport at most 12 Nits per review.")
        .capNits,
    ).toBe(12);
    expect(
      parseReviewMd("## Cap the nits\nReport at most five Nits per review.")
        .capNits,
    ).toBe(5);
    expect(parseReviewMd("## Cap the nits\nKeep it quiet.").capNits).toBe(null);
  });

  test("extracts only backticked glob bullets from Do not report", () => {
    const parsed = parseReviewMd(`## Do not report

- Anything CI already enforces: lint, formatting
- Generated files under \`src/gen/\` and \`*.lock\` files
- \`**/*.snap\`
`);
    expect(parsed.excludedPatterns).toEqual([
      "src/gen/",
      "*.lock",
      "**/*.snap",
    ]);
    expect(parsed.doNotReport).toHaveLength(3);
    expect(parsed.doNotReport[0]).toContain("Anything CI already enforces");
  });

  test("does not resolve @include directives", () => {
    const parsed = parseReviewMd(`@included-rules.md

## Do not report

- \`src/gen/**\`
`);
    expect(parsed.excludedPatterns).toEqual(["src/gen/**"]);
    expect(parsed.generalGuidance).toContain("@included-rules.md");
  });

  test("truncates oversized rules with a warning flag", () => {
    const padding = "a".repeat(MAX_REVIEW_MD_CHARS + 200);
    const parsed = parseReviewMd(
      `${padding}\n\n## Always check\n- This section is past the limit`,
    );
    expect(parsed.truncated).toBe(true);
    expect(parsed.alwaysCheck).toEqual([]);
  });

  test("returns an empty result for missing or empty markdown", () => {
    for (const value of [null, "", "   "]) {
      const parsed = parseReviewMd(value);
      expect(parsed.importantDefinition).toBe(null);
      expect(parsed.alwaysCheck).toEqual([]);
      expect(parsed.excludedPatterns).toEqual([]);
      expect(parsed.capNits).toBe(null);
      expect(parsed.truncated).toBe(false);
    }
  });
});

describe("glob matching", () => {
  test("matches directory, recursive and root-level globs", () => {
    expect(matchesExcludedGlob("src/gen/a.ts", ["src/gen/"])).toBe(true);
    expect(matchesExcludedGlob("src/gen/deep/a.ts", ["src/gen/**"])).toBe(true);
    expect(matchesExcludedGlob("src/gen", ["src/gen/**"])).toBe(false);
    expect(matchesExcludedGlob("bun.lock", ["**/*.lock"])).toBe(true);
    expect(matchesExcludedGlob("packages/app/yarn.lock", ["**/*.lock"])).toBe(
      true,
    );
    expect(matchesExcludedGlob("src/a.ts", ["*.lock"])).toBe(false);
    expect(matchesExcludedGlob("./src/gen/a.ts", ["src/gen/**"])).toBe(true);
  });

  test("escapes regular expression metacharacters in globs", () => {
    expect(globToRegExp("src/[id]/*.ts").test("src/[id]/a.ts")).toBe(true);
    expect(globToRegExp("src/[id]/*.ts").test("src/i/a.ts")).toBe(false);
    expect(matchesExcludedGlob("src/a|b/x.ts", ["src/a|b/*.ts"])).toBe(true);
    expect(matchesExcludedGlob("src/a/b/x.ts", ["src/a|b/*.ts"])).toBe(false);
    expect(matchesExcludedGlob("src/a.b/x.ts", ["src/a.b/*.ts"])).toBe(true);
    expect(matchesExcludedGlob("src/axb/x.ts", ["src/a.b/*.ts"])).toBe(false);
  });
});

describe("branch protection gating", () => {
  test("protected branches apply exclusions, caps and relaxation instructions", () => {
    const parsed = parseReviewMd(TEMPLATE);
    const result = applyBranchProtection(parsed, true, 5);
    expect(result.excludedGlobs).toEqual(["src/gen/", "*.lock", "**/*.snap"]);
    expect(result.nitCap).toBe(8);
    expect(result.relaxationsApplied).toBe(true);
    expect(result.rejectedRelaxations).toEqual([]);
  });

  test("unprotected branches reject relaxation instructions but keep strict rules", () => {
    const parsed = parseReviewMd(
      `${TEMPLATE}\n## Other notes\n\n- Lower severity for test helpers\n`,
    );
    const result = applyBranchProtection(parsed, false, 5);
    expect(result.excludedGlobs).toEqual([]);
    expect(result.nitCap).toBe(5);
    expect(result.relaxationsApplied).toBe(false);
    const rejected = result.rejectedRelaxations.join("\n");
    expect(rejected).toContain("not protected");
    expect(rejected).toContain("src/gen/");
    expect(rejected).toContain("Lower severity for test helpers");
    expect(parsed.importantDefinition).toContain("Reserve Important");
    expect(parsed.alwaysCheck).toEqual([
      "New API routes have an integration test",
      "Log lines do not include email addresses",
    ]);
  });

  test("a stricter Nit cap in REVIEW.md is adopted on unprotected branches", () => {
    const parsed = parseReviewMd(
      "## Cap the nits\nReport at most 2 Nits per review.",
    );
    const stricter = applyBranchProtection(parsed, false, 5);
    expect(stricter.nitCap).toBe(2);
    expect(stricter.relaxationsApplied).toBe(false);

    const looser = applyBranchProtection(parsed, true, 5);
    expect(looser.nitCap).toBe(2);

    const raised = parseReviewMd(
      "## Cap the nits\nReport at most 20 Nits per review.",
    );
    expect(applyBranchProtection(raised, false, 5).nitCap).toBe(5);
    expect(applyBranchProtection(raised, true, 5).nitCap).toBe(20);
  });

  test("renders strict guidance on unprotected branches and omits active relaxations", () => {
    const rules = buildEffectiveRules({
      markdown: `${TEMPLATE}\n## Other notes\n\n- Lower severity for generated migrations\n`,
      source: "base",
      rulesSha: "abc123",
      branch: "main",
      protectedBranch: false,
      configMaxNits: 5,
    });
    expect(rules.relaxationsApplied).toBe(false);
    expect(rules.excludedGlobs).toEqual([]);
    expect(rules.nitCap).toBe(5);
    expect(rules.rejectedRelaxations.length).toBeGreaterThan(0);
    expect(rules.promptBlock).toContain("What Important means here");
    expect(rules.promptBlock).toContain("Always check");
    expect(rules.promptBlock).toContain("Not protected");
    expect(rules.promptBlock).not.toContain("Do not report:");
    expect(rules.promptBlock).not.toContain("Excluded paths");
    expect(rules.promptBlock).toContain("Nit cap for this review: 5");
    const beforeRejected = rules.promptBlock.split("Not protected")[0]!;
    expect(beforeRejected).not.toContain("Lower severity");
  });

  test("renders relaxations and exclusions on protected branches", () => {
    const rules = buildEffectiveRules({
      markdown: TEMPLATE,
      source: "base",
      rulesSha: "abc123",
      branch: "main",
      protectedBranch: true,
      configMaxNits: 5,
    });
    expect(rules.relaxationsApplied).toBe(true);
    expect(rules.excludedGlobs).toEqual(["src/gen/", "*.lock", "**/*.snap"]);
    expect(rules.nitCap).toBe(8);
    expect(rules.promptBlock).toContain("Do not report:");
    expect(rules.promptBlock).toContain("Excluded paths");
    expect(rules.promptBlock).toContain("Nit cap for this review: 8");
    expect(rules.promptBlock).not.toContain("Not protected");
  });

  test("missing REVIEW.md falls back to built-in strict rules and the input Nit cap", () => {
    const rules = buildEffectiveRules({
      markdown: null,
      source: "none",
      rulesSha: null,
      branch: null,
      protectedBranch: false,
      configMaxNits: 4,
    });
    expect(rules.source).toBe("none");
    expect(rules.nitCap).toBe(4);
    expect(rules.excludedGlobs).toEqual([]);
    expect(rules.promptBlock).toContain("No REVIEW.md");
    expect(rules.promptBlock).toContain("Important");
  });

  test("renderRulesPromptBlock includes the active nit cap", () => {
    const rules = buildEffectiveRules({
      markdown: null,
      source: "none",
      rulesSha: null,
      branch: null,
      protectedBranch: false,
      configMaxNits: 3,
    });
    expect(renderRulesPromptBlock(rules)).toContain("No REVIEW.md");
  });
});

describe("deterministic REVIEW.md filters in reducer stage 7", () => {
  const GEN_DIFF = `diff --git a/src/gen/a.ts b/src/gen/a.ts
new file mode 100644
--- /dev/null
+++ b/src/gen/a.ts
@@ -0,0 +1,2 @@
+export const generated = 1;
+export const value = maybe();
`;

  test("excluded paths are dropped from the review when rules are protected", () => {
    const rules = buildEffectiveRules({
      markdown: "## Do not report\n\n- \`src/gen/**\`\n",
      source: "base",
      rulesSha: "abc123",
      branch: "main",
      protectedBranch: true,
      configMaxNits: 5,
    });
    const outcome = makeOutcome(
      [
        makeRawFinding({
          file: "src/gen/a.ts",
          line_start: 2,
          evidence: "value.foo() without null check",
        }),
      ],
      { diffText: GEN_DIFF },
    );
    const reduction = reduceReview(
      reduceInput(outcome, {
        rules,
        fullDiff: parseUnifiedDiff(GEN_DIFF),
      }),
    );
    expect(reduction.nextLedger.findings).toHaveLength(0);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(0);
    expect(reduction.disposition.verdict).toBe("pass");
    expect(reduction.disposition.importantCount).toBe(0);
  });

  test("the same finding is published when the branch is not protected", () => {
    const rules = buildEffectiveRules({
      markdown: "## Do not report\n\n- \`src/gen/**\`\n",
      source: "base",
      rulesSha: "abc123",
      branch: "main",
      protectedBranch: false,
      configMaxNits: 5,
    });
    const outcome = makeOutcome(
      [
        makeRawFinding({
          file: "src/gen/a.ts",
          line_start: 2,
          evidence: "value.foo() without null check",
        }),
      ],
      { diffText: GEN_DIFF },
    );
    const reduction = reduceReview(
      reduceInput(outcome, {
        rules,
        fullDiff: parseUnifiedDiff(GEN_DIFF),
      }),
    );
    expect(reduction.nextLedger.findings).toHaveLength(1);
    expect(
      reduction.actions.filter((action) => action.type === "create-review"),
    ).toHaveLength(1);
    expect(reduction.disposition.verdict).toBe("fail");
  });

  test("the effective Nit cap truncates shown Nits deterministically", () => {
    const outcome = makeOutcome([
      makeRawFinding({
        line_start: 2,
        category: "style",
        severity: "Nit",
        evidence: "first nit",
      }),
      makeRawFinding({
        line_start: 3,
        category: "maintainability",
        severity: "Nit",
        evidence: "second nit",
      }),
      makeRawFinding({
        line_start: 4,
        category: "other",
        severity: "Nit",
        evidence: "third nit",
      }),
    ]);
    const rules = buildEffectiveRules({
      markdown: "## Cap the nits\n\nReport at most 2 Nits per review.",
      source: "base",
      rulesSha: "abc123",
      branch: "main",
      protectedBranch: true,
      configMaxNits: 5,
    });
    const reduction = reduceReview(
      reduceInput(outcome, {
        config: defaultConfig({ maxNits: 5 }),
        rules,
      }),
    );
    expect(reduction.disposition.nitCount).toBe(2);
    const sticky = reduction.actions.find(
      (action) => action.type === "upsert-sticky",
    )!;
    if (sticky.type !== "upsert-sticky") throw new Error("expected sticky");
    expect(sticky.body).toContain("first nit");
    expect(sticky.body).toContain("second nit");
    expect(sticky.body).not.toContain("third nit");
  });

  test("rulesSha is recorded on the ledger as review_rules_sha", () => {
    const rules = buildEffectiveRules({
      markdown: "## Always check\n\n- Check authz.",
      source: "base",
      rulesSha: "deadbeef",
      branch: "main",
      protectedBranch: true,
      configMaxNits: 5,
    });
    const outcome = makeOutcome([makeRawFinding()]);
    const reduction = reduceReview(reduceInput(outcome, { rules }));
    expect(reduction.nextLedger.review_rules_sha).toBe("deadbeef");
  });
});

describe("examples/REVIEW.md template", () => {
  const template = readFileSync(
    join(import.meta.dir, "../../examples/REVIEW.md"),
    "utf8",
  );

  test("contains the documented sections and inclusive CODEOWNERS guidance", () => {
    for (const heading of [
      "## What Important means here",
      "## Cap the nits",
      "## Do not report",
      "## Always check",
    ]) {
      expect(template).toContain(heading);
    }
    expect(template).toContain("CODEOWNERS");

    const parsed = parseReviewMd(template);
    expect(parsed.importantDefinition).toContain("Important");
    expect(parsed.capNits).toBe(5);
    expect(parsed.excludedPatterns).toEqual(
      expect.arrayContaining(["src/gen/", "*.lock", "**/*.snap"]),
    );
    expect(parsed.alwaysCheck.length).toBeGreaterThanOrEqual(3);
  });

  test("behaves as a relaxation only on protected branches", () => {
    const protectedRules = buildEffectiveRules({
      markdown: template,
      source: "base",
      rulesSha: "sha",
      branch: "main",
      protectedBranch: true,
      configMaxNits: 5,
    });
    expect(protectedRules.relaxationsApplied).toBe(true);
    expect(protectedRules.excludedGlobs).toContain("src/gen/");

    const unprotectedRules = buildEffectiveRules({
      markdown: template,
      source: "base",
      rulesSha: "sha",
      branch: "main",
      protectedBranch: false,
      configMaxNits: 5,
    });
    expect(unprotectedRules.relaxationsApplied).toBe(false);
    expect(unprotectedRules.excludedGlobs).toEqual([]);
    expect(unprotectedRules.importantDefinition).toContain("Important");
    expect(unprotectedRules.alwaysCheck.length).toBeGreaterThanOrEqual(3);
  });
});
