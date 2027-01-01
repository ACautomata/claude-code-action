import { redactSecrets } from "../github/utils/sanitizer";

export const DEFAULT_RATE_LIMIT_MAX_WAIT_SECONDS = 300;
export const MAX_RATE_LIMIT_ATTEMPTS = 3;
export const RATE_LIMIT_BASE_DELAY_MS = 1000;
export const RATE_LIMIT_MAX_BACKOFF_MS = 30_000;
const RATE_LIMIT_JITTER_RATIO = 0.25;
const RATE_LIMIT_MESSAGE_MAX_CHARS = 500;

/**
 * A provider-side HTTP 429 (rate limit or quota exhaustion) that stopped a
 * Claude run. It is a self-healing external window, not a review result, so the
 * review publish path reports it with verdict `rate_limited` and leaves the
 * Review Ledger, review round and GitHub state untouched.
 */
export interface ProviderRateLimit {
  provider: string;
  status: number;
  /** RFC 3339 UTC instant when the provider said the window resets. */
  reset_at: string | null;
  /** Relative delay in seconds when the provider gave one (`Retry-After`). */
  retry_after_seconds: number | null;
  /** Redacted excerpt of the provider error text. */
  message: string;
  attempts?: number;
  max_wait_seconds?: number;
}

export interface ClassifyProviderRateLimitInput {
  text: string;
  provider: string;
  nowMs?: number;
}

const STATUS_PATTERNS = [
  /\bapi\s+error\s*:?\s*(\d{3})\b/i,
  /\bhttp(?:\/\d(?:\.\d)?)?\s*[:=]?\s*(\d{3})\b/i,
  /\b(?:status(?:\s*code)?|statuscode|status_code)\b\s*["']?\s*[:=]?\s*["']?(\d{3})\b/i,
  /"(?:status|statusCode|status_code|http_status)"\s*:\s*["']?(\d{3})\b/i,
  /\bcode\b\s*["']?\s*[:=]\s*["']?(\d{3})\b/i,
  /\b(4\d{2}|5\d{2})\s+(?:too many requests|bad request|unauthorized|forbidden|not found|request timeout|conflict|unprocessable entity|internal server error|bad gateway|service unavailable|gateway timeout)\b/i,
];

const RATE_LIMIT_SIGNATURES = [
  /\brate[\s_-]*limit/i,
  /\btoo many requests\b/i,
  /\binsufficient[_\s-]*quota\b/i,
  /quota[\s_-]*(?:exceed|exhaust|limit|reach|deplet|used)/i,
  /(?:exceed|exhaust|limit|reach|deplet|used)[\s_-]*quota/i,
  /\busage limit\b/i,
  /限流/,
  /配额/,
  /过于频繁/,
  /速率限制/,
  /频率限制/,
];

function detectHttpStatus(text: string): number | null {
  const candidates: Array<{ index: number; status: number }> = [];
  for (const pattern of STATUS_PATTERNS) {
    const global = new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    );
    for (const match of text.matchAll(global)) {
      const value = Number(match[1]);
      if (Number.isInteger(value) && value >= 400 && value <= 599) {
        candidates.push({ index: match.index ?? 0, status: value });
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0]!.status;
}

function hasRateLimitSignature(text: string): boolean {
  return RATE_LIMIT_SIGNATURES.some((pattern) => pattern.test(text));
}

export function parseRetryAfterSeconds(text: string): number | null {
  const patterns = [
    /\bretry[_-]?after\b["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/i,
    /\bretry\s+after\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i,
    /\bretry\s+in\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i,
    /(\d+)\s*秒后\s*(?:重试|再试|重发)/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0) return Math.ceil(value);
  }
  return null;
}

function parseHttpDateRetryAfter(text: string): number | null {
  const match = text.match(
    /\bretry[_-]?after\b["']?\s*[:=]\s*["']?([A-Z][a-z]{2},\s*\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC))/i,
  );
  if (!match) return null;
  const ms = Date.parse(match[1]!);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parse a machine-readable absolute reset instant out of provider error text.
 * Only timestamps with an explicit timezone, epoch instants after a reset
 * keyword, or HTTP dates attached to `Retry-After` count: a bare wall-clock
 * time (`23:24:39`) is ambiguous, so it must stay in `message` and leave
 * `reset_at` null rather than inventing an instant.
 */
export function parseResetTimestampMs(text: string): number | null {
  const isoOffset = text.match(
    /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})\b/i,
  );
  if (isoOffset) {
    const zone = isoOffset[3]!
      .toUpperCase()
      .replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
    const ms = Date.parse(`${isoOffset[1]}T${isoOffset[2]}${zone}`);
    if (Number.isFinite(ms)) return ms;
  }
  const isoNamedZone = text.match(
    /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(?:UTC|GMT)\b/i,
  );
  if (isoNamedZone) {
    const ms = Date.parse(`${isoNamedZone[1]}T${isoNamedZone[2]}Z`);
    if (Number.isFinite(ms)) return ms;
  }
  const epoch = text.match(
    /\breset(?:[_\s-]?(?:at|time))?\b["']?\s*[:=]?\s*["']?(\d{10,13})\b/i,
  );
  if (epoch) {
    const digits = epoch[1]!;
    const value = Number(digits);
    const ms = digits.length >= 12 ? value : value * 1000;
    if (
      Number.isFinite(ms) &&
      ms >= Date.UTC(2000, 0, 1) &&
      ms <= Date.UTC(2100, 0, 1)
    ) {
      return ms;
    }
  }
  return null;
}

function deriveReset(input: {
  text: string;
  retryAfterSeconds: number | null;
  nowMs: number;
}): { resetAt: string | null; retryAfterSeconds: number | null } {
  if (input.retryAfterSeconds !== null) {
    return {
      resetAt: new Date(
        input.nowMs + input.retryAfterSeconds * 1000,
      ).toISOString(),
      retryAfterSeconds: input.retryAfterSeconds,
    };
  }
  const retryDateMs = parseHttpDateRetryAfter(input.text);
  if (retryDateMs !== null) {
    return {
      resetAt: new Date(retryDateMs).toISOString(),
      retryAfterSeconds: null,
    };
  }
  const resetMs = parseResetTimestampMs(input.text);
  if (resetMs !== null) {
    return {
      resetAt: new Date(resetMs).toISOString(),
      retryAfterSeconds: null,
    };
  }
  return { resetAt: null, retryAfterSeconds: null };
}

function rateLimitMessage(text: string): string {
  const redacted = redactSecrets(text).replace(/\s+/g, " ").trim();
  if (redacted.length <= RATE_LIMIT_MESSAGE_MAX_CHARS) return redacted;
  return `${redacted.slice(0, RATE_LIMIT_MESSAGE_MAX_CHARS)}…`;
}

/**
 * Recognize a provider 429 / quota-exhaustion response from the text of a
 * Claude run failure. Non-429 failures (5xx, invalid request, missing
 * structured output) return null and keep the generic `error` behavior.
 */
export function classifyProviderRateLimit(
  input: ClassifyProviderRateLimitInput,
): ProviderRateLimit | null {
  const text = input.text ?? "";
  if (!text.trim()) return null;
  const detected = detectHttpStatus(text);
  if (detected !== null && detected !== 429) return null;
  if (
    detected === null &&
    !/\b429\b/.test(text) &&
    !hasRateLimitSignature(text)
  ) {
    return null;
  }
  const nowMs = input.nowMs ?? Date.now();
  const retryAfterSeconds = parseRetryAfterSeconds(text);
  const reset = deriveReset({ text, retryAfterSeconds, nowMs });
  return {
    provider: input.provider,
    status: 429,
    reset_at: reset.resetAt,
    retry_after_seconds: reset.retryAfterSeconds,
    message: rateLimitMessage(text),
  };
}

/** Provider identifier for action outputs: `anthropic` or the base URL host. */
export function providerIdentifierFromEnv(
  env: Record<string, string | undefined>,
): string {
  const baseUrl = env.ANTHROPIC_BASE_URL?.trim();
  if (!baseUrl) return "anthropic";
  try {
    const url = new URL(baseUrl);
    return url.host || "custom";
  } catch {
    return "custom";
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    return cause === undefined
      ? error.message
      : `${error.message}\n${errorText(cause)}`;
  }
  return String(error);
}

export function normalizeProviderRateLimit(
  rateLimit: ProviderRateLimit,
): ProviderRateLimit {
  const resetRaw = rateLimit.reset_at;
  const resetMs =
    typeof resetRaw === "string" && resetRaw.trim() !== ""
      ? Date.parse(resetRaw)
      : NaN;
  const retryAfter =
    typeof rateLimit.retry_after_seconds === "number" &&
    Number.isFinite(rateLimit.retry_after_seconds) &&
    rateLimit.retry_after_seconds >= 0
      ? Math.ceil(rateLimit.retry_after_seconds)
      : null;
  const normalized: ProviderRateLimit = {
    provider: redactSecrets(rateLimit.provider),
    status: rateLimit.status,
    reset_at: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
    retry_after_seconds: retryAfter,
    message: rateLimitMessage(rateLimit.message),
  };
  if (
    typeof rateLimit.attempts === "number" &&
    Number.isInteger(rateLimit.attempts) &&
    rateLimit.attempts > 0
  ) {
    normalized.attempts = rateLimit.attempts;
  }
  if (
    typeof rateLimit.max_wait_seconds === "number" &&
    Number.isFinite(rateLimit.max_wait_seconds) &&
    rateLimit.max_wait_seconds >= 0
  ) {
    normalized.max_wait_seconds = rateLimit.max_wait_seconds;
  }
  return normalized;
}

export function providerRateLimitToJson(rateLimit: ProviderRateLimit): string {
  return redactSecrets(JSON.stringify(normalizeProviderRateLimit(rateLimit)));
}

export function parseProviderRateLimitJson(
  raw: string | undefined,
): ProviderRateLimit | null {
  if (!raw || raw.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const provider = record.provider;
  const status = record.status;
  const message = record.message;
  if (typeof provider !== "string" || provider.trim() === "") return null;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    return null;
  }
  if (typeof message !== "string") return null;
  const resetRaw = record.reset_at;
  const resetAt =
    typeof resetRaw === "string" && Number.isFinite(Date.parse(resetRaw))
      ? resetRaw
      : null;
  const retryRaw = record.retry_after_seconds;
  const retryAfter =
    typeof retryRaw === "number" && Number.isFinite(retryRaw) && retryRaw >= 0
      ? retryRaw
      : null;
  return normalizeProviderRateLimit({
    provider,
    status,
    reset_at: resetAt,
    retry_after_seconds: retryAfter,
    message,
    ...(typeof record.attempts === "number"
      ? { attempts: record.attempts }
      : {}),
    ...(typeof record.max_wait_seconds === "number"
      ? { max_wait_seconds: record.max_wait_seconds }
      : {}),
  });
}

export interface RateLimitRetryOptions<T> {
  run: () => Promise<T>;
  provider: string;
  /** Total in-job wait budget in seconds. `0` disables retry. */
  maxWaitSeconds: number;
  nowMs?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxBackoffMs?: number;
  onWait?: (info: {
    attempt: number;
    delayMs: number;
    rateLimit: ProviderRateLimit;
  }) => void;
}

export type RateLimitRetryOutcome<T> =
  | { kind: "success"; value: T; attempts: number }
  | { kind: "rate-limited"; rateLimit: ProviderRateLimit; attempts: number };

/** Delay before the next attempt: reset window (when known) or backoff+jitter. */
export function planRateLimitDelay(input: {
  rateLimit: ProviderRateLimit;
  nowMs: number;
  attempt: number;
  baseDelayMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
}): number {
  const attempt = Math.max(1, Math.floor(input.attempt));
  const base = Math.max(0, input.baseDelayMs ?? RATE_LIMIT_BASE_DELAY_MS);
  const maxBackoff = Math.max(
    base,
    input.maxBackoffMs ?? RATE_LIMIT_MAX_BACKOFF_MS,
  );
  const backoff = Math.min(maxBackoff, base * 2 ** (attempt - 1));
  const random = input.random ?? Math.random;
  const jitter = Math.floor(
    backoff * RATE_LIMIT_JITTER_RATIO * Math.min(1, Math.max(0, random())),
  );
  const waitMs = backoff + jitter;
  const resetMs = resetDelayMs(input.rateLimit, input.nowMs);
  return resetMs === null ? waitMs : Math.max(resetMs, waitMs);
}

/** Milliseconds until the provider reset, or null when no reset is known. */
export function resetDelayMs(
  rateLimit: ProviderRateLimit,
  nowMs: number,
): number | null {
  if (rateLimit.retry_after_seconds !== null) {
    return Math.max(0, rateLimit.retry_after_seconds * 1000);
  }
  if (rateLimit.reset_at !== null) {
    const resetMs = Date.parse(rateLimit.reset_at);
    if (Number.isFinite(resetMs)) return Math.max(0, resetMs - nowMs);
  }
  return null;
}

/**
 * Run an operation, retrying provider 429 failures while the reset window fits
 * inside `maxWaitSeconds`. Long windows fail fast without sleeping. Any other
 * failure is rethrown unchanged.
 */
export async function runWithProviderRateLimitRetry<T>(
  options: RateLimitRetryOptions<T>,
): Promise<RateLimitRetryOutcome<T>> {
  const now = options.nowMs ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((delayMs: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const random = options.random ?? Math.random;
  const maxAttempts = Math.max(
    1,
    Math.floor(options.maxAttempts ?? MAX_RATE_LIMIT_ATTEMPTS),
  );
  const maxWaitSeconds = Math.max(0, options.maxWaitSeconds);
  let remainingMs = maxWaitSeconds * 1000;
  let attempts = 0;

  while (true) {
    attempts += 1;
    try {
      const value = await options.run();
      return { kind: "success", value, attempts };
    } catch (error) {
      const rateLimit = classifyProviderRateLimit({
        text: errorText(error),
        provider: options.provider,
        nowMs: now(),
      });
      if (!rateLimit) throw error;
      const finalRateLimit = (): ProviderRateLimit =>
        normalizeProviderRateLimit({
          ...rateLimit,
          attempts,
          max_wait_seconds: maxWaitSeconds,
        });
      if (maxWaitSeconds <= 0 || attempts >= maxAttempts) {
        return {
          kind: "rate-limited",
          rateLimit: finalRateLimit(),
          attempts,
        };
      }
      const delayMs = planRateLimitDelay({
        rateLimit,
        nowMs: now(),
        attempt: attempts,
        ...(options.baseDelayMs !== undefined
          ? { baseDelayMs: options.baseDelayMs }
          : {}),
        ...(options.maxBackoffMs !== undefined
          ? { maxBackoffMs: options.maxBackoffMs }
          : {}),
        random,
      });
      if (delayMs > remainingMs) {
        return {
          kind: "rate-limited",
          rateLimit: finalRateLimit(),
          attempts,
        };
      }
      remainingMs -= delayMs;
      options.onWait?.({ attempt: attempts, delayMs, rateLimit });
      await sleep(delayMs);
    }
  }
}

export type RateLimitMaxWaitInput = { ok: true; value: number } | { ok: false };

/**
 * Parse `review_rate_limit_max_wait_seconds`: a non-negative integer, default
 * 300. `0` disables in-job retry. Anything else is a fatal config error.
 */
export function parseRateLimitMaxWaitSecondsInput(
  raw: string | undefined,
): RateLimitMaxWaitInput {
  if (raw === undefined) {
    return { ok: true, value: DEFAULT_RATE_LIMIT_MAX_WAIT_SECONDS };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) return { ok: false };
  return { ok: true, value };
}

/**
 * Review-mode budget read by the run step. Returns undefined outside review
 * mode (env unset/empty) so non-review runs never change behavior; an invalid
 * value (already rejected by prepare) fails fast without retrying.
 */
export function rateLimitMaxWaitSecondsFromEnv(
  env: Record<string, string | undefined>,
): number | undefined {
  const raw = env.REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS;
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = parseRateLimitMaxWaitSecondsInput(raw);
  return parsed.ok ? parsed.value : 0;
}

export function formatProviderRateLimitFailure(
  rateLimit: ProviderRateLimit,
): string {
  const parts = [
    `provider ${rateLimit.provider} returned HTTP ${rateLimit.status}`,
  ];
  if (rateLimit.reset_at !== null) {
    parts.push(`reset at ${rateLimit.reset_at}`);
  }
  if (rateLimit.retry_after_seconds !== null) {
    parts.push(`retry after ${rateLimit.retry_after_seconds}s`);
  }
  return `Provider rate limit: ${parts.join(", ")}`;
}

export function providerRateLimitFromError(
  error: unknown,
): ProviderRateLimit | null {
  if (
    error !== null &&
    typeof error === "object" &&
    "providerRateLimit" in error
  ) {
    const candidate = (error as { providerRateLimit?: unknown })
      .providerRateLimit;
    if (candidate !== null && typeof candidate === "object") {
      return normalizeProviderRateLimit(candidate as ProviderRateLimit);
    }
  }
  return null;
}
