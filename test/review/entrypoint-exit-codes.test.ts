import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("review-publish entrypoint exits 1 in observe mode when review state is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-publish-missing-"));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      Response.json({ message: "Resource not accessible" }, { status: 403 }),
  });
  try {
    const outputPath = join(dir, "output");
    writeFileSync(outputPath, "");

    const child = Bun.spawn(
      [
        process.execPath,
        "run",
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
          GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
          GITHUB_TOKEN: "token",
          GITHUB_OUTPUT: outputPath,
          REVIEW_MODE: "observe",
          REVIEW_STATE_DIR: join(dir, "empty-state"),
          REVIEW_RUN_CONCLUSION: "",
          STRUCTURED_OUTPUT: "",
        },
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(exitCode, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(1);
    const outputs = Object.fromEntries(
      [
        ...readFileSync(outputPath, "utf8").matchAll(
          /^([^=\n]+?)(?:=|<<(\S+)\n)(.*)$(?:\n\2$)?/gm,
        ),
      ].map(([, name, , value]) => [name, value]),
    );
    expect(outputs.review_verdict).toBe("error");
    expect(outputs.review_rate_limit).toBe("");
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review-publish entrypoint writes the rate_limited verdict and review_rate_limit output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-publish-rate-limit-"));
  try {
    const outputPath = join(dir, "output");
    const summaryPath = join(dir, "step-summary");
    writeFileSync(outputPath, "");
    writeFileSync(summaryPath, "");

    const rateLimit = {
      provider: "anthropic",
      status: 429,
      reset_at: "2027-01-01T17:24:39.000Z",
      retry_after_seconds: null,
      message: "API Error: 429 rate_limit_error",
      attempts: 1,
      max_wait_seconds: 300,
    };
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
        "  runPublishReview: async () => ({",
        "    outputs: {",
        '      review_verdict: "rate_limited",',
        '      review_round: "2",',
        '      review_important_count: "1",',
        '      review_nit_count: "0",',
        '      review_suppressed_count: "0",',
        '      review_ledger: "{}",',
        `      review_rate_limit: JSON.stringify(${JSON.stringify(rateLimit)}),`,
        "    },",
        "    exitCode: 1,",
        `    summary: ${JSON.stringify("## Claude Code Review\n\n**Verdict:** `rate_limited`")},`,
        "  }),",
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
          REVIEW_RUN_CONCLUSION: "failure",
          STRUCTURED_OUTPUT: "",
        },
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(1);
    const outputs = Object.fromEntries(
      [
        ...readFileSync(outputPath, "utf8").matchAll(
          /^([^=\n]+?)(?:=|<<(\S+)\n)(.*)$(?:\n\2$)?/gm,
        ),
      ].map(([, name, , value]) => [name, value]),
    );
    expect(outputs.review_verdict).toBe("rate_limited");
    expect(JSON.parse(outputs.review_rate_limit)).toEqual(rateLimit);
    expect(readFileSync(summaryPath, "utf8")).toContain("rate_limited");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ["observe", "enforce"] as const) {
  test(`review-publish entrypoint exits 1 in ${mode} mode when publishing throws unexpectedly`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "review-publish-throw-"));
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
          '    throw new Error("simulated unexpected publish failure");',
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
            REVIEW_MODE: mode,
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

      expect(exitCode, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(1);
      expect(stdout + stderr).toContain(
        "Review publishing failed unexpectedly: simulated unexpected publish failure",
      );
      const outputs = Object.fromEntries(
        [
          ...readFileSync(outputPath, "utf8").matchAll(
            /^([^=\n]+?)(?:=|<<(\S+)\n)(.*)$(?:\n\2$)?/gm,
          ),
        ].map(([, name, , value]) => [name, value]),
      );
      expect(outputs.review_verdict).toBe("error");
      expect(readFileSync(summaryPath, "utf8")).toContain(
        "**Verdict:** `error`",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
