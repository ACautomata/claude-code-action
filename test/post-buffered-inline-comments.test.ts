import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { postBufferedInlineComments } from "../src/entrypoints/post-buffered-inline-comments";
import { createMockContext } from "./mockContext";

describe("postBufferedInlineComments", () => {
  let requests: { url: string; body: any; key: string | null }[];
  let spies: { mockRestore: () => void }[];
  let verdicts: boolean[];
  let dir: string;
  let bufferPath: string;
  const names = [
    "ALL_INPUTS",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  ];
  const savedEnv = names.map((name) => [name, process.env[name]] as const);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "buffered-comments-"));
    bufferPath = join(dir, "buffer.jsonl");
    requests = [];
    verdicts = [true, false];
    process.env.ANTHROPIC_API_KEY = "key-from-environment";
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_MODEL;
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    const answer = async (input: any, init: any) => {
      const url = String(input?.url ?? input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(init.body) : undefined;
      requests.push({ url, body, key: headers.get("x-api-key") });
      return Response.json(
        url.includes("/v1/messages")
          ? { content: [{ type: "text", text: JSON.stringify(verdicts) }] }
          : { id: 1, head: { sha: "head-sha" } },
      );
    };
    spies = [
      spyOn(globalThis, "fetch").mockImplementation(answer as any),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(process.stdout, "write").mockImplementation(() => true),
    ];
    writeFileSync(
      bufferPath,
      [
        { path: "a.ts", line: 1, body: "real" },
        { path: "b.ts", line: 2, body: "test" },
        { path: "c.ts", line: 3, body: "never", confirmed: false },
      ]
        .map((comment) => JSON.stringify(comment) + "\n")
        .join(""),
    );
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (isPR = true) =>
    postBufferedInlineComments({
      context: createMockContext({ isPR, entityNumber: 7 }),
      bufferPath,
      githubToken: "token",
    });
  const posted = () =>
    requests
      .filter(({ url }) => url.endsWith("/pulls/7/comments"))
      .map(({ body }) => body.path);
  const classification = () =>
    requests.find(({ url }) => url.includes("/v1/messages"));

  test("classifies with the key from the input and posts the real ones", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "key" });
    await run();
    expect(
      requests.filter(({ key }) => key).map(({ url, key }) => [url, key]),
    ).toEqual([["https://api.anthropic.com/v1/messages", "key"]]);
    expect(classification()?.body.model).toBe("claude-haiku-4-5");
    expect(posted()).toEqual(["a.ts"]);
  });

  test("classifies through ANTHROPIC_BASE_URL, keeping its path prefix", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "key" });
    process.env.ANTHROPIC_BASE_URL = "https://open.bigmodel.cn/api/anthropic";
    await run();
    expect(classification()?.url).toBe(
      "https://open.bigmodel.cn/api/anthropic/v1/messages",
    );
    expect(posted()).toEqual(["a.ts"]);
  });

  test("normalizes a trailing slash on ANTHROPIC_BASE_URL", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "key" });
    process.env.ANTHROPIC_BASE_URL = "https://api.kimi.com/coding/";
    await run();
    expect(classification()?.url).toBe(
      "https://api.kimi.com/coding/v1/messages",
    );
  });

  test("classifies with ANTHROPIC_DEFAULT_HAIKU_MODEL over ANTHROPIC_MODEL, without [1m]", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "key" });
    process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "glm-5.3-flash[1m]";
    process.env.ANTHROPIC_MODEL = "glm-5.4[1m]";
    await run();
    expect(classification()?.body.model).toBe("glm-5.3-flash");
  });

  test("falls back to ANTHROPIC_MODEL when no Haiku model is set", async () => {
    process.env.ALL_INPUTS = JSON.stringify({ anthropic_api_key: "key" });
    process.env.ANTHROPIC_MODEL = "kimi-for-coding[1m]";
    await run();
    expect(classification()?.body.model).toBe("kimi-for-coding");
  });

  test("posts nothing on an issue", async () => {
    await run(false);
    expect(requests).toEqual([]);
  });

  test.each([undefined, "{}", "not JSON"])(
    "posts all candidates if the inputs are %j, without sending a key from the environment",
    async (inputs) => {
      delete process.env.ALL_INPUTS;
      if (inputs) process.env.ALL_INPUTS = inputs;
      await run();
      expect(requests.filter(({ key }) => key)).toEqual([]);
      expect(posted()).toEqual(["a.ts", "b.ts"]);
    },
  );
});
