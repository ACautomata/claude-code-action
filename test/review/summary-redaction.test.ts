import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../../base-action/src/redact-secrets";
import { emptyLedger } from "../../src/review/ledger";
import {
  formatErrorSummary,
  formatEscalationOnlySummary,
  formatEscalationStickyComment,
  formatReviewSummary,
  formatStickyComment,
} from "../../src/review/formatter";
import { runPublishReview } from "../../src/review/publish-review";
import type {
  Disposition,
  Ledger,
  LedgerFinding,
} from "../../src/review/types";
import {
  defaultGate,
  InMemoryGitHubPort,
  makeRawFinding,
  makeState,
  MemoryStateStore,
} from "./fakes";

const glmSecret = `${"abcdef0123456789".repeat(2)}.${"AbCdEfGhIjKlMnOpQ"}`;
const ghSecret = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
const anthropicSecret = ["sk-ant", "api03-0123456789abcdefghijklmn"].join("-");

function ledgerFinding(overrides: Partial<LedgerFinding> = {}): LedgerFinding {
  return {
    fingerprint: "a".repeat(64),
    file: "src/app.ts",
    category: "correctness",
    severity: "Important",
    status: "open",
    first_seen_round: 1,
    last_seen_round: 3,
    fix_attempts: 1,
    followup_replies: 0,
    line_start: 10,
    summary: "value.foo() fails",
    ...overrides,
  } as LedgerFinding;
}

const secretLedger = (findings: LedgerFinding[]): Ledger => ({
  ...emptyLedger(),
  round: 3,
  last_reviewed_head_sha: "head-sha",
  status: "escalated",
  findings,
});

const escalationDisposition: Disposition = {
  verdict: "escalated",
  exitCode: 1,
  round: 3,
  importantCount: 1,
  nitCount: 0,
  suppressedCount: 0,
  status: "escalated",
};

describe("review summary redaction before truncation", () => {
  test("sanity: synthetic fixtures match redactSecrets patterns", () => {
    expect(ghSecret).toHaveLength(40);
    expect(glmSecret).toHaveLength(50);
    expect(redactSecrets(glmSecret)).toBe("[REDACTED_ZHIPU_KEY]");
    expect(redactSecrets(ghSecret)).toBe("[REDACTED_GITHUB_TOKEN]");
    expect(redactSecrets(anthropicSecret)).toBe("[REDACTED_ANTHROPIC_KEY]");
  });

  test("sticky summary redacts GLM/GitHub/Anthropic secrets before 200-char truncation", () => {
    // GLM starts at 178 -> naive slice(0, 200) cuts it mid-token, whereas
    // redact-first leaves a 20-char marker at 178..198 (inside 200).
    const glmStraddler = `${"A".repeat(177)} ${glmSecret}`;
    // GitHub token starts at 176 -> 23-char marker at 176..199 (< 200).
    const ghStraddler = `${"B".repeat(175)} ${ghSecret}`;
    const body = formatStickyComment({
      ledger: emptyLedger(),
      round: 1,
      verdict: "fail",
      shownImportant: [
        {
          file: "src/a.ts",
          lineStart: 1,
          category: "security",
          summary: glmStraddler,
        },
      ],
      nits: [{ file: "src/b.ts", lineStart: 2, summary: ghStraddler }],
      preExistingCount: 0,
      suppressed: { repeats: 0, outOfDelta: 0 },
      ruleNotes: [`rule note mentioning ${anthropicSecret}`],
      headSha: "c".repeat(40),
    });

    expect(body).toContain("### Important findings");
    expect(body).toContain("### Nits");
    expect(body).toContain("### Rule notes");
    expect(body).toContain("[REDACTED_ZHIPU_KEY]");
    expect(body).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(body).toContain("[REDACTED_ANTHROPIC_KEY]");
    for (const raw of [
      glmSecret,
      glmSecret.slice(0, 12),
      ghSecret,
      ghSecret.slice(0, 12),
      anthropicSecret,
    ]) {
      expect(body).not.toContain(raw);
    }
  });

  test("escalation summaries redact model finding text before truncation", () => {
    const ledger = secretLedger([
      ledgerFinding({ summary: `${"E".repeat(177)} ${glmSecret}` }),
      ledgerFinding({
        fingerprint: "b".repeat(64),
        file: "src/b.ts",
        line_start: 20,
        summary: `failure near ${anthropicSecret}`,
      }),
    ]);
    const summaries = [
      formatEscalationStickyComment(ledger, "head-sha", 3),
      formatEscalationOnlySummary(ledger, 3),
      formatReviewSummary(escalationDisposition, ledger, 3),
    ];
    for (const summary of summaries) {
      expect(summary).toContain("### Escalation");
      expect(summary).toContain("[REDACTED_ZHIPU_KEY]");
      expect(summary).toContain("[REDACTED_ANTHROPIC_KEY]");
      expect(summary).not.toContain(glmSecret);
      expect(summary).not.toContain(glmSecret.slice(0, 12));
      expect(summary).not.toContain(anthropicSecret);
    }
  });

  test("formatErrorSummary redacts secrets without changing summary structure", () => {
    const summary = formatErrorSummary(
      `boom: ${glmSecret} then ${ghSecret} then ${anthropicSecret}`,
    );
    expect(summary.startsWith("## Claude Code Review")).toBe(true);
    expect(summary).toContain("Verdict:");
    expect(summary.endsWith("\n\nNo review comments were posted.")).toBe(true);
    for (const raw of [glmSecret, ghSecret, anthropicSecret]) {
      expect(summary).not.toContain(raw);
    }
    expect(summary).toContain("[REDACTED_ZHIPU_KEY]");
    expect(summary).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(summary).toContain("[REDACTED_ANTHROPIC_KEY]");
  });

  test("publish flow redacts gate/config error summaries and publish warnings", async () => {
    const ghStore = new MemoryStateStore();
    ghStore.state = makeState({
      gate: {
        ...defaultGate(),
        reason: "error",
        shouldRun: false,
        error: `gate blew up: ${ghSecret}`,
      },
    });
    const gateResult = await runPublishReview({
      github: new InMemoryGitHubPort(),
      store: ghStore,
      env: {
        REVIEW_MODE: "observe",
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: "",
      },
    });
    expect(gateResult.exitCode).toBe(1);
    expect(gateResult.summary).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(gateResult.summary).not.toContain(ghSecret);

    const cfgStore = new MemoryStateStore();
    cfgStore.state = makeState({
      gate: {
        ...defaultGate(),
        reason: "config-error",
        shouldRun: false,
        error: `bad config token ${glmSecret}`,
      },
    });
    const cfgResult = await runPublishReview({
      github: new InMemoryGitHubPort(),
      store: cfgStore,
      env: {
        REVIEW_MODE: "observe",
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: "",
      },
    });
    expect(cfgResult.summary).toContain("Review configuration error:");
    expect(cfgResult.summary).toContain("[REDACTED_ZHIPU_KEY]");
    expect(cfgResult.summary).not.toContain(glmSecret);

    // Inline publish error with GLM straddling describeError's 200-char slice
    // (starts at 177 -> redacted marker occupies 177..197).
    const github = new InMemoryGitHubPort();
    github.createPullRequestReview = async () => {
      throw new Error(`${"D".repeat(176)} ${glmSecret} suffix`);
    };
    const pubStore = new MemoryStateStore();
    pubStore.state = makeState();
    const pubResult = await runPublishReview({
      github,
      store: pubStore,
      env: {
        REVIEW_MODE: "observe",
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: JSON.stringify({
          findings: [makeRawFinding()],
          verifications: [],
        }),
      },
    });
    expect(pubResult.summary).toContain("### Warnings");
    expect(pubResult.summary).toContain("[REDACTED_ZHIPU_KEY]");
    expect(pubResult.summary).not.toContain(glmSecret);
    expect(pubResult.summary).not.toContain(glmSecret.slice(0, 12));
  });

  test("sticky body and review_ledger output hold no raw secret fragments across 200/500 cuts", async () => {
    // After redacting the GLM key to its 20-char marker, the GitHub token starts
    // at 178 + 20 + 1 + 276 + 1 = 476 -> spans 476..516, redacted marker ends 499.
    const evidence = `${"F".repeat(177)} ${glmSecret} ${"G".repeat(276)} ${ghSecret} trailing`;
    const store = new MemoryStateStore();
    store.state = makeState();
    const github = new InMemoryGitHubPort();
    const result = await runPublishReview({
      github,
      store,
      env: {
        REVIEW_MODE: "observe",
        REVIEW_RUN_CONCLUSION: "success",
        STRUCTURED_OUTPUT: JSON.stringify({
          findings: [makeRawFinding({ evidence })],
          verifications: [],
        }),
      },
    });

    const posts = github.writes.filter(
      (w) => w.method === "createIssueComment",
    );
    expect(posts.length).toBe(1);
    const stickyBody = posts[0]!.args[1] as string;
    expect(stickyBody).toContain("[REDACTED_ZHIPU_KEY]");

    const outputs = `${result.summary}\n${result.outputs.review_ledger}`;
    expect(outputs).toContain("[REDACTED_ZHIPU_KEY]");
    expect(outputs).toContain("[REDACTED_GITHUB_TOKEN]");
    for (const text of [stickyBody, outputs]) {
      for (const raw of [
        glmSecret,
        glmSecret.slice(0, 12),
        ghSecret,
        ghSecret.slice(0, 12),
      ]) {
        expect(text).not.toContain(raw);
      }
    }
  });

  test("review-publish catch block redacts before 500-char slice into step summary", async () => {
    for (const [secret, marker] of [
      [ghSecret, "[REDACTED_GITHUB_TOKEN]"],
      [glmSecret, "[REDACTED_ZHIPU_KEY]"],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), "review-publish-redact-"));
      try {
        const outputPath = join(dir, "output");
        const summaryPath = join(dir, "step-summary");
        writeFileSync(outputPath, "");
        writeFileSync(summaryPath, "");

        const publishModule = join(
          import.meta.dir,
          "../../src/review/publish-review.ts",
        );
        const preloadPath = join(dir, "preload.ts");
        writeFileSync(
          preloadPath,
          [
            'import { mock } from "bun:test";',
            `mock.module(${JSON.stringify(publishModule)}, () => ({`,
            "  runPublishReview: async () => {",
            `    throw new Error(${JSON.stringify("E".repeat(475))} + " " + ${JSON.stringify(secret)} + " tail");`,
            "  },",
            "}));",
            "",
          ].join("\n"),
        );

        const child = Bun.spawn(
          [
            process.execPath,
            "--preload",
            preloadPath,
            join(import.meta.dir, "../../src/entrypoints/review-publish.ts"),
          ],
          {
            cwd: dir,
            stdout: "pipe",
            stderr: "pipe",
            env: {
              PATH: process.env.PATH ?? "",
              HOME: dir,
              GITHUB_REPOSITORY: "owner/repo",
              GITHUB_TOKEN: "token",
              GITHUB_OUTPUT: outputPath,
              GITHUB_STEP_SUMMARY: summaryPath,
              REVIEW_MODE: "observe",
              REVIEW_STATE_DIR: join(dir, "state"),
              REVIEW_RUN_CONCLUSION: "success",
              STRUCTURED_OUTPUT: "",
            },
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);

        expect(exitCode).toBe(1);
        const written = readFileSync(summaryPath, "utf8");
        expect(written).toContain("Claude Code Review");
        expect(written).toContain("Verdict");
        expect(written).toContain(marker);
        expect(written).not.toContain(secret);
        expect(written).not.toContain(secret.slice(0, 12));
        expect(stdout + stderr).not.toContain(secret);
        expect(stdout + stderr).not.toContain(secret.slice(0, 12));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
