import { describe, expect, test } from "bun:test";
import {
  classifyProviderRateLimit,
  formatProviderRateLimitFailure,
  normalizeProviderRateLimit,
  parseProviderRateLimitJson,
  parseRateLimitMaxWaitSecondsInput,
  parseResetTimestampMs,
  parseRetryAfterSeconds,
  planRateLimitDelay,
  providerIdentifierFromEnv,
  providerRateLimitFromError,
  providerRateLimitToJson,
  rateLimitMaxWaitSecondsFromEnv,
  resetDelayMs,
  runWithProviderRateLimitRetry,
  type ProviderRateLimit,
} from "../../src/review/rate-limit";

const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);

const glmSecret = `${"abcdef0123456789".repeat(2)}.${"AbCdEfGhIjKlMnOpQ"}`;
const ghSecret = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
const anthropicSecret = ["sk-ant", "api03-0123456789abcdefghijkl"].join("-");

describe("provider 429 classification", () => {
  test("classifies the default Anthropic provider 429 with a reset timestamp", () => {
    const text =
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization rate limit; resets at 2027-01-01T23:24:39+08:00"},"request_id":"req_1"}';
    const result = classifyProviderRateLimit({
      text,
      provider: "anthropic",
      nowMs: NOW,
    });
    expect(result).not.toBeNull();
    expect(result!.provider).toBe("anthropic");
    expect(result!.status).toBe(429);
    expect(result!.reset_at).toBe("2027-01-01T15:24:39.000Z");
    expect(result!.retry_after_seconds).toBeNull();
    expect(result!.message).toContain("rate_limit_error");
  });

  test("classifies a custom ANTHROPIC_BASE_URL provider and uses its host as provider", () => {
    const env = {
      ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
    };
    const provider = providerIdentifierFromEnv(env);
    expect(provider).toBe("open.bigmodel.cn");
    const result = classifyProviderRateLimit({
      text: 'API Error: 429 {"error":{"code":"1302","message":"速率限制，将于 2027-01-01T23:24:39+08:00 重置"}}',
      provider,
      nowMs: NOW,
    });
    expect(result).not.toBeNull();
    expect(result!.provider).toBe("open.bigmodel.cn");
    expect(result!.status).toBe(429);
    expect(result!.reset_at).toBe("2027-01-01T15:24:39.000Z");
  });

  test("derives reset_at from Retry-After when present", () => {
    const result = classifyProviderRateLimit({
      text: 'API Error: 429 {"error":{"type":"rate_limit_error"}} Retry-After: 120',
      provider: "anthropic",
      nowMs: NOW,
    });
    expect(result).toEqual({
      provider: "anthropic",
      status: 429,
      reset_at: "2027-01-01T12:02:00.000Z",
      retry_after_seconds: 120,
      message: expect.stringContaining("rate_limit_error"),
    });
  });

  test("derives reset_at from an HTTP-date Retry-After", () => {
    const result = classifyProviderRateLimit({
      text: "HTTP 429 Too Many Requests\nRetry-After: Fri, 01 Jan 2027 12:05:00 GMT",
      provider: "anthropic",
      nowMs: NOW,
    });
    expect(result?.reset_at).toBe("2027-01-01T12:05:00.000Z");
    expect(result?.retry_after_seconds).toBeNull();
  });

  test("parses epoch reset timestamps and ISO timestamps with UTC/GMT", () => {
    const epoch = Date.UTC(2027, 0, 1, 15, 0, 0) / 1000;
    expect(parseResetTimestampMs(`quota exhausted, reset at ${epoch}`)).toBe(
      epoch * 1000,
    );
    expect(parseResetTimestampMs("reset time: 2027-01-01 15:00:00 UTC")).toBe(
      Date.UTC(2027, 0, 1, 15, 0, 0),
    );
    expect(parseResetTimestampMs('"reset_at": "2027-01-01T15:00:00Z"')).toBe(
      Date.UTC(2027, 0, 1, 15, 0, 0),
    );
  });

  test("leaves reset_at null when the reset time is not an absolute instant", () => {
    for (const text of [
      'API Error: 429 {"error":{"message":"quota exhausted; reset at 23:24:39"}}',
      'API Error: 429 {"error":{"message":"rate limit; resets 2027-01-01 23:24:39"}}',
      'API Error: 429 {"error":{"message":"rate limit, try again later"}}',
    ]) {
      const result = classifyProviderRateLimit({
        text,
        provider: "anthropic",
        nowMs: NOW,
      });
      expect(result).not.toBeNull();
      expect(result!.reset_at).toBeNull();
      expect(result!.retry_after_seconds).toBeNull();
      expect(result!.message).toContain("429");
    }
    const bareClock = classifyProviderRateLimit({
      text: 'API Error: 429 {"error":{"message":"quota exhausted; reset at 23:24:39"}}',
      provider: "anthropic",
      nowMs: NOW,
    });
    expect(bareClock!.message).toContain("23:24:39");
  });

  test("recognizes quota exhaustion text without an explicit status number", () => {
    const result = classifyProviderRateLimit({
      text: '{"type":"error","error":{"type":"rate_limit_error","message":"quota exhausted"}}',
      provider: "anthropic",
      nowMs: NOW,
    });
    expect(result?.status).toBe(429);
    expect(result?.reset_at).toBeNull();
  });

  test("keeps non-429 failures as generic errors", () => {
    for (const text of [
      'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
      'API Error: 503 {"error":{"message":"Service unavailable"}}',
      'API Error: 400 {"error":{"type":"invalid_request_error","message":"max_tokens: 429 exceeds the limit"}}',
      "Claude execution failed: result is_error:true",
      "--json-schema was provided but Claude did not return structured_output. Result subtype: success",
      "No result message received from Claude",
      "",
    ]) {
      expect(
        classifyProviderRateLimit({ text, provider: "anthropic", nowMs: NOW }),
      ).toBeNull();
    }
  });

  test("redacts secrets from the message excerpt", () => {
    const result = classifyProviderRateLimit({
      text: `API Error: 429 rate limit for token ${ghSecret} key ${anthropicSecret} secret ${glmSecret}`,
      provider: "anthropic",
      nowMs: NOW,
    });
    expect(result).not.toBeNull();
    const json = providerRateLimitToJson(result!);
    for (const secret of [ghSecret, anthropicSecret, glmSecret]) {
      expect(result!.message).not.toContain(secret);
      expect(json).not.toContain(secret);
      expect(json).not.toContain(secret.slice(0, 12));
    }
    expect(result!.message).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(result!.message).toContain("[REDACTED_ANTHROPIC_KEY]");
    expect(result!.message).toContain("[REDACTED_ZHIPU_KEY]");
  });

  test("parses Retry-After header, prose and Chinese delay variants", () => {
    expect(parseRetryAfterSeconds("Retry-After: 42")).toBe(42);
    expect(parseRetryAfterSeconds('"retry_after": 15')).toBe(15);
    expect(parseRetryAfterSeconds("retry after 7 seconds")).toBe(7);
    expect(parseRetryAfterSeconds("retry in 3s")).toBe(3);
    expect(parseRetryAfterSeconds("请在 30 秒后重试")).toBe(30);
    expect(parseRetryAfterSeconds("no delay mentioned")).toBeNull();
  });

  test("provider identifier defaults to anthropic and falls back for bad URLs", () => {
    expect(providerIdentifierFromEnv({})).toBe("anthropic");
    expect(providerIdentifierFromEnv({ ANTHROPIC_BASE_URL: "  " })).toBe(
      "anthropic",
    );
    expect(
      providerIdentifierFromEnv({
        ANTHROPIC_BASE_URL: "https://api.example.com:8443/v1",
      }),
    ).toBe("api.example.com:8443");
    expect(providerIdentifierFromEnv({ ANTHROPIC_BASE_URL: "not a url" })).toBe(
      "custom",
    );
  });
});

describe("ProviderRateLimit serialization", () => {
  const sample: ProviderRateLimit = {
    provider: "anthropic",
    status: 429,
    reset_at: "2027-01-01T15:24:39.000Z",
    retry_after_seconds: null,
    message: "rate limited",
    attempts: 1,
    max_wait_seconds: 300,
  };

  test("round-trips through compact JSON", () => {
    const json = providerRateLimitToJson(sample);
    expect(json).toBe(
      '{"provider":"anthropic","status":429,"reset_at":"2027-01-01T15:24:39.000Z","retry_after_seconds":null,"message":"rate limited","attempts":1,"max_wait_seconds":300}',
    );
    expect(parseProviderRateLimitJson(json)).toEqual(sample);
  });

  test("rejects malformed, incomplete or wrong-shape JSON", () => {
    for (const raw of [
      undefined,
      "",
      "   ",
      "{not json",
      "[]",
      "null",
      JSON.stringify({ status: 429, message: "x" }),
      JSON.stringify({ provider: "anthropic", message: "x" }),
      JSON.stringify({ provider: "anthropic", status: "429", message: "x" }),
      JSON.stringify({ provider: "anthropic", status: 429 }),
    ]) {
      expect(parseProviderRateLimitJson(raw)).toBeNull();
    }
  });

  test("normalizes reset_at to UTC RFC 3339 and redacts the message", () => {
    const normalized = normalizeProviderRateLimit({
      ...sample,
      reset_at: "2027-01-01T23:24:39+08:00",
      message: `leaked ${ghSecret}`,
    });
    expect(normalized.reset_at).toBe("2027-01-01T15:24:39.000Z");
    expect(normalized.message).not.toContain(ghSecret);
    expect(normalized.message).toContain("[REDACTED_GITHUB_TOKEN]");
  });

  test("reads an attached rate limit from an error and formats a failure message", () => {
    const error = Object.assign(new Error("rate limited"), {
      providerRateLimit: sample,
    });
    expect(providerRateLimitFromError(error)).toEqual(sample);
    expect(providerRateLimitFromError(new Error("boom"))).toBeNull();
    const message = formatProviderRateLimitFailure(sample);
    expect(message).toContain("anthropic");
    expect(message).toContain("429");
    expect(message).toContain("2027-01-01T15:24:39.000Z");
  });
});

describe("bounded provider rate-limit retry", () => {
  const rateLimitedError = (suffix = "") =>
    new Error(
      `Claude execution failed: API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}${suffix}`,
    );

  test("retries a short Retry-After window and succeeds on the next attempt", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithProviderRateLimitRetry({
      run: async () => {
        calls += 1;
        if (calls === 1) throw rateLimitedError(" Retry-After: 2");
        return "review result";
      },
      provider: "anthropic",
      maxWaitSeconds: 300,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    expect(result).toEqual({
      kind: "success",
      value: "review result",
      attempts: 2,
    });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2000]);
  });

  test("honors an absolute reset timestamp within the budget", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithProviderRateLimitRetry({
      run: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error(
            "API Error: 429 rate_limit_error; resets at 2027-01-01T12:00:30Z",
          );
        }
        return "ok";
      },
      provider: "anthropic",
      maxWaitSeconds: 300,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    expect(result.kind).toBe("success");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([30_000]);
  });

  test("fails fast for a long quota window beyond the budget without sleeping", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithProviderRateLimitRetry({
      run: async () => {
        calls += 1;
        throw new Error(
          "API Error: 429 rate_limit_error; resets at 2027-01-01T17:24:39Z",
        );
      },
      provider: "anthropic",
      maxWaitSeconds: 300,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(result.kind).toBe("rate-limited");
    if (result.kind !== "rate-limited") return;
    expect(result.attempts).toBe(1);
    expect(result.rateLimit.provider).toBe("anthropic");
    expect(result.rateLimit.status).toBe(429);
    expect(result.rateLimit.reset_at).toBe("2027-01-01T17:24:39.000Z");
    expect(result.rateLimit.attempts).toBe(1);
    expect(result.rateLimit.max_wait_seconds).toBe(300);
  });

  test("max_wait_seconds=0 disables in-job retry", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithProviderRateLimitRetry({
      run: async () => {
        calls += 1;
        throw rateLimitedError(" Retry-After: 1");
      },
      provider: "anthropic",
      maxWaitSeconds: 0,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(result.kind).toBe("rate-limited");
    if (result.kind === "rate-limited") {
      expect(result.rateLimit.attempts).toBe(1);
      expect(result.rateLimit.max_wait_seconds).toBe(0);
    }
  });

  test("caps retries and fails with the last rate limit after exhausting attempts", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithProviderRateLimitRetry({
      run: async () => {
        calls += 1;
        throw rateLimitedError(" Retry-After: 1");
      },
      provider: "anthropic",
      maxWaitSeconds: 300,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(result.kind).toBe("rate-limited");
    if (result.kind === "rate-limited") {
      expect(result.rateLimit.attempts).toBe(3);
      expect(result.rateLimit.max_wait_seconds).toBe(300);
    }
  });

  test("backs off with bounded jitter when no reset time is known", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const result = await runWithProviderRateLimitRetry({
      run: async () => {
        calls += 1;
        if (calls === 1) throw rateLimitedError();
        return "ok";
      },
      provider: "anthropic",
      maxWaitSeconds: 300,
      nowMs: () => NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    });
    expect(result.kind).toBe("success");
    expect(sleeps).toEqual([1125]);
    expect(
      planRateLimitDelay({
        rateLimit: {
          provider: "anthropic",
          status: 429,
          reset_at: null,
          retry_after_seconds: null,
          message: "rate limited",
        },
        nowMs: NOW,
        attempt: 2,
        random: () => 1,
      }),
    ).toBe(2500);
  });

  test("does not retry or reclassify non-429 failures", async () => {
    let calls = 0;
    await expect(
      runWithProviderRateLimitRetry({
        run: async () => {
          calls += 1;
          throw new Error('API Error: 500 {"error":{"message":"boom"}}');
        },
        provider: "anthropic",
        maxWaitSeconds: 300,
        nowMs: () => NOW,
        sleep: async () => {},
      }),
    ).rejects.toThrow("API Error: 500");
    expect(calls).toBe(1);
  });

  test("propagates a non-429 failure that happens after a retried 429", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    await expect(
      runWithProviderRateLimitRetry({
        run: async () => {
          calls += 1;
          if (calls === 1) throw rateLimitedError(" Retry-After: 1");
          throw new Error("API Error: 400 invalid request");
        },
        provider: "anthropic",
        maxWaitSeconds: 300,
        nowMs: () => NOW,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        random: () => 0,
      }),
    ).rejects.toThrow("API Error: 400");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  test("resetDelayMs prefers Retry-After over reset_at", () => {
    expect(
      resetDelayMs(
        {
          provider: "anthropic",
          status: 429,
          reset_at: "2027-01-01T13:00:00.000Z",
          retry_after_seconds: 5,
          message: "x",
        },
        NOW,
      ),
    ).toBe(5000);
    expect(
      resetDelayMs(
        {
          provider: "anthropic",
          status: 429,
          reset_at: null,
          retry_after_seconds: null,
          message: "x",
        },
        NOW,
      ),
    ).toBeNull();
  });
});

describe("review_rate_limit_max_wait_seconds parsing", () => {
  test("defaults to 300 and accepts non-negative integers including 0", () => {
    expect(parseRateLimitMaxWaitSecondsInput(undefined)).toEqual({
      ok: true,
      value: 300,
    });
    expect(parseRateLimitMaxWaitSecondsInput("0")).toEqual({
      ok: true,
      value: 0,
    });
    expect(parseRateLimitMaxWaitSecondsInput(" 45 ")).toEqual({
      ok: true,
      value: 45,
    });
  });

  test("rejects negative, fractional, empty and non-numeric values", () => {
    for (const raw of ["-1", "1.5", "", " ", "abc", "10s", "Infinity"]) {
      expect(parseRateLimitMaxWaitSecondsInput(raw)).toEqual({ ok: false });
    }
  });

  test("env helper distinguishes non-review runs from a 0 budget", () => {
    expect(rateLimitMaxWaitSecondsFromEnv({})).toBeUndefined();
    expect(
      rateLimitMaxWaitSecondsFromEnv({
        REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "",
      }),
    ).toBeUndefined();
    expect(
      rateLimitMaxWaitSecondsFromEnv({
        REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "0",
      }),
    ).toBe(0);
    expect(
      rateLimitMaxWaitSecondsFromEnv({
        REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "120",
      }),
    ).toBe(120);
    expect(
      rateLimitMaxWaitSecondsFromEnv({
        REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS: "abc",
      }),
    ).toBe(0);
  });
});
