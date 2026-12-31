import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("run.ts writes conclusion=failure to GITHUB_OUTPUT on an exception path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-conclusion-"));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      request.url.includes("/permission")
        ? Response.json({ permission: "none", role_name: "none" })
        : Response.json({ message: "Not Found" }, { status: 404 }),
  });
  try {
    const outputFile = join(dir, "output");
    for (const file of ["output", "env"]) {
      writeFileSync(join(dir, file), "");
    }
    writeFileSync(
      join(dir, "event.json"),
      JSON.stringify({
        action: "created",
        repository: { id: 1, name: "r", owner: { login: "o" } },
        sender: { login: "writer", type: "User" },
        issue: {
          number: 7,
          user: { login: "outsider", type: "User" },
          body: "@claude help",
        },
        comment: {
          id: 1,
          body: "@claude help",
          user: { login: "writer", type: "User" },
        },
      }),
    );

    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        join(import.meta.dir, "../src/entrypoints/run.ts"),
      ],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          RUNNER_TEMP: dir,
          GITHUB_EVENT_NAME: "issue_comment",
          GITHUB_EVENT_PATH: join(dir, "event.json"),
          GITHUB_REPOSITORY: "o/r",
          GITHUB_ACTOR: "writer",
          GITHUB_RUN_ID: "1",
          GITHUB_OUTPUT: outputFile,
          GITHUB_ENV: join(dir, "env"),
          GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
          OVERRIDE_GITHUB_TOKEN: "test-token",
          PROMPT: "@claude help",
        },
      },
    );

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(exitCode, `stdout:\n${stdout}\nstderr:\n${stderr}`).not.toBe(0);
    const outputs = Object.fromEntries(
      [
        ...readFileSync(outputFile, "utf8").matchAll(
          /^([^=\n]+?)(?:=|<<(\S+)\n)(.*)$(?:\n\2$)?/gm,
        ),
      ].map(([, name, , value]) => [name, value]),
    );
    expect(outputs.conclusion).toBe("failure");
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
