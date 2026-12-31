#!/usr/bin/env bun

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

describe("runClaudeWithSdk", () => {
  const originalRunnerTemp = process.env.RUNNER_TEMP;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    process.env.RUNNER_TEMP = originalRunnerTemp;
  });

  test("writes the execution file when the SDK throws after yielding messages", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-sonnet-4-6",
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        throw new Error("Claude Code returned error_max_turns");
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow("SDK execution error");

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage], null, 2),
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  test("logs resolved model limits without exposing token usage", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-opus-5",
    };

    const resultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 434,
      num_turns: 1,
      total_cost_usd: 1.23,
      permission_denials: [],
      modelUsage: {
        "claude-opus-5": {
          inputTokens: 96209,
          outputTokens: 55324,
          cacheReadInputTokens: 1135701,
          cacheCreationInputTokens: 149043,
          webSearchRequests: 0,
          costUSD: 1.23,
          contextWindow: 200000,
          maxOutputTokens: 64000,
        },
      },
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).resolves.toMatchObject({ conclusion: "success" });

      const sanitizedResult = consoleLogSpy.mock.calls
        .map(([message]) => message)
        .find(
          (message) =>
            typeof message === "string" && message.includes('"type": "result"'),
        );

      expect(sanitizedResult).toBeDefined();
      if (typeof sanitizedResult !== "string") {
        throw new Error("Sanitized result output was not logged");
      }
      expect(JSON.parse(sanitizedResult)).toEqual({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 434,
        num_turns: 1,
        total_cost_usd: 1.23,
        permission_denials_count: 0,
        modelUsage: {
          "claude-opus-5": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      });
      expect(sanitizedResult).not.toContain("inputTokens");
      expect(sanitizedResult).not.toContain("costUSD");
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  test("fails when result subtype is success but is_error is true", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const coreErrorSpy = spyOn(
      await import("@actions/core"),
      "error",
    ).mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-sonnet-5",
    };

    const errorResultMessage = {
      type: "result",
      subtype: "success",
      is_error: true,
      duration_ms: 434,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        yield errorResultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow("result is_error:true");

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage, errorResultMessage], null, 2),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        "Claude result reported subtype success with is_error:true (run did not complete successfully)",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("with json-schema, reports execution errors instead of missing structured_output", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const core = await import("@actions/core");
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
    const coreSetFailedSpy = spyOn(core, "setFailed").mockImplementation(
      () => {},
    );

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const resultMessage = {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      duration_ms: 1200,
      num_turns: 2,
      total_cost_usd: 0.01,
      permission_denials: [],
      errors: ["API Error: 401 invalid x-api-key"],
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      let thrown: unknown;
      try {
        await runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: true,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(
        "API Error: 401 invalid x-api-key",
      );
      expect((thrown as Error).message).not.toContain("structured_output");
      expect(coreSetFailedSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("structured_output"),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("API Error: 401 invalid x-api-key"),
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
      coreSetFailedSpy.mockRestore();
    }
  });

  test("with json-schema, reports result error text and redacts secrets when is_error is true", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const core = await import("@actions/core");
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
    const coreSetFailedSpy = spyOn(core, "setFailed").mockImplementation(
      () => {},
    );

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const apiKey = `sk-ant-${"a".repeat(32)}`;
    const ghToken = `ghp_${"b".repeat(36)}`;
    const resultMessage = {
      type: "result",
      subtype: "success",
      is_error: true,
      result: `API Error: 401 authentication failed for ${apiKey} using ${ghToken}`,
      duration_ms: 300,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      let thrown: unknown;
      try {
        await runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: true,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toContain("API Error: 401 authentication failed");
      expect(message).not.toContain("structured_output");
      expect(message).not.toContain(apiKey);
      expect(message).not.toContain(ghToken);
      expect(message).toContain("[REDACTED_ANTHROPIC_KEY]");
      expect(coreErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("API Error: 401 authentication failed"),
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
      coreSetFailedSpy.mockRestore();
    }
  });

  test("logs errors and truncated redacted result text on failed results when output is hidden", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const core = await import("@actions/core");
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const secret = `sk-ant-${"c".repeat(32)}`;
    const resultMessage = {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      duration_ms: 5000,
      num_turns: 31,
      total_cost_usd: 0.5,
      permission_denials: [],
      errors: [`Reached max turns; credential ${secret}`],
      result: `Prefix detail ${secret} ${"x".repeat(3000)} END_OF_ERROR`,
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: true,
        }),
      ).rejects.toThrow("Claude execution failed");

      const sanitizedResult = consoleLogSpy.mock.calls
        .map(([message]) => message)
        .find(
          (message) =>
            typeof message === "string" && message.includes('"type": "result"'),
        );

      expect(sanitizedResult).toBeDefined();
      const logged = JSON.parse(sanitizedResult as string);
      expect(logged.is_error).toBe(true);
      expect(logged.subtype).toBe("error_max_turns");
      expect(JSON.stringify(logged.errors)).toContain("Reached max turns");
      expect(typeof logged.result).toBe("string");
      expect(logged.result).toContain("Prefix detail");
      expect(logged.result).not.toContain("END_OF_ERROR");
      expect(logged.result.length).toBeLessThanOrEqual(2100);
      expect(JSON.stringify(logged)).not.toContain(secret);
    } finally {
      consoleLogSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("redacts Zhipu GLM keys from failed SDK errors and result output", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const core = await import("@actions/core");
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const hexId = "0123456789abcdef0123456789abcdef";
    const secret = "Z9y8X7w6V5u4T3s2R";
    const glmKey = `${hexId}.${secret}`;
    const resultMessage = {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      duration_ms: 500,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
      errors: [
        `HTTP 401 body: {"error":{"message":"invalid token ${glmKey}"}}`,
      ],
      result: `ANTHROPIC_AUTH_TOKEN=${glmKey}\nRequest failed`,
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      let thrown: unknown;
      try {
        await runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      const loggedStrings = [
        ...coreErrorSpy.mock.calls.map((call) => String(call[0])),
        ...consoleLogSpy.mock.calls.map((call) => String(call[0])),
        (thrown as Error).message,
      ];
      for (const text of loggedStrings) {
        expect(text).not.toContain(glmKey);
        expect(text).not.toContain(hexId);
        expect(text).not.toContain(secret);
      }
      expect(
        coreErrorSpy.mock.calls.some((call) =>
          String(call[0]).includes("[REDACTED_ZHIPU_KEY]"),
        ),
      ).toBe(true);
      expect((thrown as Error).message).toContain("[REDACTED_ZHIPU_KEY]");
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("redacts a Zhipu GLM key straddling the error length cap before truncating", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const core = await import("@actions/core");
    const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const hexId = "3f9a1c7e" + "0123456789abcdef" + "01234567";
    const secret = "Q9w8E7r6T5y4U3i2P";
    const glmKey = `${hexId}.${secret}`;
    // Key spans chars 1960..2010, past the 2000-char cap: if truncation ran before
    // redaction, the cut-off key prefix would survive unredacted.
    const straddlingError =
      "y".repeat(1959) + ` ${glmKey} trailing context that exceeds the cap`;

    const resultMessage = {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      duration_ms: 500,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
      errors: [straddlingError],
      result: `${glmKey} ${"z".repeat(2100)}`,
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow("Claude execution failed");

      const executionErrors = coreErrorSpy.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.startsWith("Execution failed: "));
      const expectedRedacted =
        `${"y".repeat(1959)} [REDACTED_ZHIPU_KEY] trailing context that exceeds the cap`.slice(
          0,
          2000,
        );
      expect(executionErrors).toBe(`Execution failed: ${expectedRedacted}`);

      for (const text of [
        ...coreErrorSpy.mock.calls.map((call) => String(call[0])),
        ...consoleLogSpy.mock.calls.map((call) => String(call[0])),
      ]) {
        expect(text).not.toContain("3f9a1c7e");
        expect(text).not.toContain("Q9w8E7r6");
      }
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("with json-schema, still reports missing structured_output on a clean success without output", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const core = await import("@actions/core");
    const coreSetFailedSpy = spyOn(core, "setFailed").mockImplementation(
      () => {},
    );

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const resultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 400,
      num_turns: 1,
      total_cost_usd: 0.02,
      permission_denials: [],
      result: "plain text without structured output",
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: true,
        }),
      ).rejects.toThrow("did not return structured_output");
      expect(coreSetFailedSpy).toHaveBeenCalledWith(
        expect.stringContaining("did not return structured_output"),
      );
    } finally {
      consoleLogSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      coreSetFailedSpy.mockRestore();
    }
  });

  test("fails closed when a successful result exceeds maxTurns", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const coreErrorSpy = spyOn(
      await import("@actions/core"),
      "error",
    ).mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-opus-4-7",
    };

    const successResultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 960000,
      num_turns: 73,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        yield successResultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: { maxTurns: 60 },
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow(
        "Claude reported a successful result after 73 turns, exceeding the configured maximum of 60",
      );

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage, successResultMessage], null, 2),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        "Claude reported a successful result after 73 turns, exceeding the configured maximum of 60",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });
});
