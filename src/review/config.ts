import { parse as parseShellArgs } from "shell-quote";
import {
  escapeShellMeta,
  unescapeShellMeta,
} from "../../base-action/src/parse-sdk-options";
import {
  DEFAULT_RATE_LIMIT_MAX_WAIT_SECONDS,
  parseProviderRateLimitJson,
  parseRateLimitMaxWaitSecondsInput,
  type ProviderRateLimit,
} from "./rate-limit";
import { structuredOutputJsonSchemaString } from "./schema";
import type { Mode, ReviewConfig } from "./types";

export const REVIEW_ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "LS",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git status:*)",
  "Bash(git rev-parse:*)",
  "Bash(git merge-base:*)",
  "Bash(git ls-files:*)",
  "Task",
] as const;

export const REVIEW_DISALLOWED_TOOLS = [
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Bash(gh:*)",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "mcp__github",
  "mcp__github_comment",
  "mcp__github_inline_comment",
  "mcp__github_ci",
  "mcp__github_file_ops",
] as const;

export const DEFAULT_CONFIDENCE_THRESHOLD = 0.8;

export interface ReviewConfigInput {
  mode?: string;
  maxRounds?: string;
  maxNits?: string;
  postInline?: string;
  subscriptionLabel?: string;
  maxTurns?: string;
  maxBudgetUsd?: string;
  rateLimitMaxWaitSeconds?: string;
  triggerPhrase?: string;
  allowedBots?: string;
}

type Env = Record<string, string | undefined>;

export interface PreparedEnv {
  configInput: ReviewConfigInput;
  allowForkPrs: boolean;
  baseBranch?: string;
  userClaudeArgs?: string;
  botName?: string;
  stateDir: string;
}

export function stateDirFromEnv(env: Env): string {
  const configured = env.REVIEW_STATE_DIR?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const runnerTemp = env.RUNNER_TEMP?.trim() || "/tmp";
  return `${runnerTemp.replace(/\/+$/, "")}/claude-review`;
}

/** Typed view of the prepare-step environment. */
export function parsePrepareEnv(env: Env): PreparedEnv {
  const baseBranch = env.BASE_BRANCH?.trim();
  const botName = env.BOT_NAME?.trim();
  return {
    configInput: {
      mode: env.REVIEW_MODE,
      maxRounds: env.REVIEW_MAX_ROUNDS,
      maxNits: env.REVIEW_MAX_NITS,
      postInline: env.REVIEW_POST_INLINE,
      subscriptionLabel: env.REVIEW_SUBSCRIPTION_LABEL,
      maxTurns: env.REVIEW_MAX_TURNS,
      maxBudgetUsd: env.REVIEW_MAX_BUDGET_USD,
      rateLimitMaxWaitSeconds: env.REVIEW_RATE_LIMIT_MAX_WAIT_SECONDS,
      triggerPhrase: env.TRIGGER_PHRASE,
      allowedBots: env.ALLOWED_BOTS,
    },
    allowForkPrs: env.ALLOW_FORK_PRS === "true",
    ...(baseBranch ? { baseBranch } : {}),
    ...(env.USER_CLAUDE_ARGS !== undefined
      ? { userClaudeArgs: env.USER_CLAUDE_ARGS }
      : {}),
    ...(botName ? { botName } : {}),
    stateDir: stateDirFromEnv(env),
  };
}

export interface PublishEnv {
  mode: Mode;
  structuredOutput?: string;
  runConclusion?: string;
  providerRateLimit?: ProviderRateLimit;
  stateDir: string;
}

/** Typed view of the publish-step environment. */
export function parsePublishEnv(env: Env): PublishEnv {
  const rawMode = env.REVIEW_MODE?.trim().toLowerCase();
  const mode: Mode = rawMode === "enforce" ? "enforce" : "observe";
  const providerRateLimit = parseProviderRateLimitJson(
    env.REVIEW_PROVIDER_RATE_LIMIT,
  );
  return {
    mode,
    ...(env.STRUCTURED_OUTPUT !== undefined
      ? { structuredOutput: env.STRUCTURED_OUTPUT }
      : {}),
    ...(env.REVIEW_RUN_CONCLUSION !== undefined
      ? { runConclusion: env.REVIEW_RUN_CONCLUSION }
      : {}),
    ...(providerRateLimit ? { providerRateLimit } : {}),
    stateDir: stateDirFromEnv(env),
  };
}

export interface ReviewConfigParseSuccess {
  ok: true;
  config: ReviewConfig;
}

export interface ReviewConfigParseFailure {
  ok: false;
  configError: string;
  config: ReviewConfig;
  reviewMode: Mode;
}

export type ReviewConfigParseResult =
  | ReviewConfigParseSuccess
  | ReviewConfigParseFailure;

function defaultConfig(): ReviewConfig {
  return {
    mode: "observe",
    maxRounds: 3,
    maxNits: 5,
    postInline: true,
    subscriptionLabel: "claude-review:auto",
    maxTurns: 30,
    rateLimitMaxWaitSeconds: DEFAULT_RATE_LIMIT_MAX_WAIT_SECONDS,
    confidenceThreshold: DEFAULT_CONFIDENCE_THRESHOLD,
    triggerPhrase: "@claude",
    allowedBots: "",
  };
}

function parsePositiveInteger(
  raw: string | undefined,
  field: string,
  fallback: number,
  min: number,
  errors: string[],
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    errors.push(`${field} must be an integer >= ${min}`);
    return fallback;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) {
    errors.push(`${field} must be an integer >= ${min}`);
    return fallback;
  }
  return value;
}

export function parseReviewConfig(
  inputs: ReviewConfigInput,
): ReviewConfigParseResult {
  const errors: string[] = [];
  const config = defaultConfig();

  if (inputs.mode !== undefined) {
    const raw = inputs.mode.trim().toLowerCase();
    if (raw === "observe" || raw === "enforce") {
      config.mode = raw;
    } else {
      errors.push("review_mode must be 'observe' or 'enforce'");
    }
  }

  config.maxRounds = parsePositiveInteger(
    inputs.maxRounds,
    "review_max_rounds",
    3,
    1,
    errors,
  );
  config.maxNits = parsePositiveInteger(
    inputs.maxNits,
    "review_max_nits",
    5,
    0,
    errors,
  );
  config.maxTurns = parsePositiveInteger(
    inputs.maxTurns,
    "review_max_turns",
    30,
    1,
    errors,
  );

  if (inputs.postInline !== undefined) {
    config.postInline = inputs.postInline.trim().toLowerCase() !== "false";
  }
  if (inputs.subscriptionLabel !== undefined) {
    const label = inputs.subscriptionLabel.trim();
    if (label) config.subscriptionLabel = label;
  }

  if (inputs.maxBudgetUsd !== undefined) {
    const trimmed = inputs.maxBudgetUsd.trim();
    if (trimmed !== "") {
      const budget = Number(trimmed);
      if (!Number.isFinite(budget) || budget <= 0) {
        errors.push("review_max_budget_usd must be a positive number");
      } else {
        config.maxBudgetUsd = budget;
      }
    }
  }

  if (inputs.rateLimitMaxWaitSeconds !== undefined) {
    const parsedWait = parseRateLimitMaxWaitSecondsInput(
      inputs.rateLimitMaxWaitSeconds,
    );
    if (!parsedWait.ok) {
      errors.push("review_rate_limit_max_wait_seconds must be an integer >= 0");
    } else {
      config.rateLimitMaxWaitSeconds = parsedWait.value;
    }
  }

  if (inputs.triggerPhrase !== undefined) {
    const phrase = inputs.triggerPhrase.trim();
    config.triggerPhrase = phrase || "@claude";
  }
  if (inputs.allowedBots !== undefined) {
    config.allowedBots = inputs.allowedBots;
  }

  if (errors.length > 0) {
    return {
      ok: false,
      configError: errors.join("; "),
      config,
      reviewMode: config.mode,
    };
  }
  return { ok: true, config };
}

function tokenizeClaudeArgs(claudeArgs: string): string[] {
  const withoutComments = claudeArgs
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  return parseShellArgs(escapeShellMeta(withoutComments))
    .map((token) => {
      if (typeof token === "string") return unescapeShellMeta(token);
      if (token && typeof token === "object" && "pattern" in token) {
        return unescapeShellMeta((token as { pattern: string }).pattern);
      }
      return null;
    })
    .filter((token): token is string => token !== null);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function escapeSingleQuoted(value: string): string {
  return value.replace(/'/g, "'\\''");
}

const VALUE_FLAGS = new Set([
  "allowedTools",
  "allowed-tools",
  "mcp-config",
  "permission-mode",
  "json-schema",
  "max-turns",
  "max-budget-usd",
  "system-prompt",
  "append-system-prompt",
  "settings",
  "setting-sources",
]);

const ACCUMULATING_FLAGS = new Set([
  "allowedTools",
  "allowed-tools",
  "disallowedTools",
  "disallowed-tools",
  "mcp-config",
]);

const PRESERVED_VALUE_FLAGS = new Set(["model", "fallback-model"]);

export interface SanitizedUserClaudeArgs {
  args: string;
  droppedFlags: string[];
  disallowedTools: string[];
}

/**
 * Keep only trusted user flags (`--model`, `--fallback-model`), merge user
 * `--disallowedTools` into the deny list, and drop every flag that could widen
 * permissions, inject settings/MCP servers, or override the review contract.
 */
export function sanitizeUserClaudeArgs(
  userClaudeArgs: string | undefined,
): SanitizedUserClaudeArgs {
  if (!userClaudeArgs?.trim()) {
    return { args: "", droppedFlags: [], disallowedTools: [] };
  }
  const tokens = tokenizeClaudeArgs(userClaudeArgs);
  const kept: string[] = [];
  const dropped: string[] = [];
  const disallowed: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith("--")) continue;
    const body = token.slice(2);
    const eqIndex = body.indexOf("=");
    const name = eqIndex === -1 ? body : body.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : body.slice(eqIndex + 1);

    const consumeValues = (accumulate: boolean): string[] => {
      const values: string[] = [];
      if (inlineValue !== undefined) {
        values.push(inlineValue);
        return values;
      }
      while (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("--")) {
        i++;
        values.push(tokens[i]!);
        if (!accumulate) break;
      }
      return values;
    };

    if (PRESERVED_VALUE_FLAGS.has(name)) {
      const values = consumeValues(false);
      const value = values[0];
      if (value !== undefined) {
        kept.push(`--${name} ${shellQuote(value)}`);
      } else {
        kept.push(`--${name}`);
      }
      continue;
    }

    if (name === "disallowedTools" || name === "disallowed-tools") {
      const values = consumeValues(true);
      for (const value of values) {
        for (const tool of value.split(",")) {
          const trimmed = tool.trim();
          if (trimmed) disallowed.push(trimmed);
        }
      }
      continue;
    }

    if (
      ACCUMULATING_FLAGS.has(name) ||
      VALUE_FLAGS.has(name) ||
      name === "dangerously-skip-permissions" ||
      name === "allow-dangerously-skip-permissions"
    ) {
      consumeValues(ACCUMULATING_FLAGS.has(name));
      dropped.push(`--${name}`);
      continue;
    }

    // Unknown flags are dropped. Consume one following value so it is not
    // mistaken for anything else, while never consuming another flag.
    if (
      inlineValue === undefined &&
      i + 1 < tokens.length &&
      !tokens[i + 1]!.startsWith("--")
    ) {
      i++;
    }
    dropped.push(`--${name}`);
  }

  return {
    args: kept.join(" "),
    droppedFlags: dropped,
    disallowedTools: disallowed,
  };
}

export interface BuildReviewClaudeArgsInput {
  userClaudeArgs?: string;
  maxTurns: number;
  maxBudgetUsd?: number;
}

export function buildReviewClaudeArgs(
  input: BuildReviewClaudeArgsInput,
): string {
  const sanitized = sanitizeUserClaudeArgs(input.userClaudeArgs);
  const disallowed = [
    ...new Set([...REVIEW_DISALLOWED_TOOLS, ...sanitized.disallowedTools]),
  ];
  const parts: string[] = [];
  if (sanitized.args.trim()) parts.push(sanitized.args.trim());
  parts.push("--permission-mode auto");
  parts.push(
    `--allowedTools '${escapeSingleQuoted(REVIEW_ALLOWED_TOOLS.join(","))}'`,
  );
  parts.push(`--disallowedTools '${escapeSingleQuoted(disallowed.join(","))}'`);
  parts.push(
    `--json-schema '${escapeSingleQuoted(structuredOutputJsonSchemaString())}'`,
  );
  parts.push(`--max-turns ${input.maxTurns}`);
  if (input.maxBudgetUsd !== undefined) {
    parts.push(`--max-budget-usd ${input.maxBudgetUsd}`);
  }
  return parts.join(" ");
}
