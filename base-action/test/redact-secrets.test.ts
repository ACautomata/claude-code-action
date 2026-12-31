import { describe, expect, test } from "bun:test";
import { redactGitHubTokens, redactSecrets } from "../src/redact-secrets";

const ZHIPU_KEY = "0123456789abcdef0123456789abcdef.1234567890abcdef";
const ANTHROPIC_KEY = `sk-ant-api03-${"A1b2".repeat(10)}`;
const AWS_KEY_ID = "AKIA0123456789ABCDEF";
const AWS_TEMP_KEY_ID = "ASIA0123456789ABCDEF";
// Build vendor-shaped fixtures from parts so GitHub push protection does not
// flag literal secret-shaped strings in source while the exact patterns still
// reach redactSecrets intact.
const SLACK_TOKEN = [
  "xoxb",
  "123456789012",
  ["abcd", "efgh", "ijkl", "mnop", "qrstuv"].join(""),
].join("-");
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const BASE64_LINE = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";

describe("base-action redactGitHubTokens (direct unit tests)", () => {
  const gitHubTokens = [
    `ghp_${"a".repeat(36)}`,
    `gho_${"b".repeat(36)}`,
    `ghu_${"c".repeat(36)}`,
    `ghs_${"d".repeat(36)}`,
    `ghr_${"e".repeat(36)}`,
    `github_pat_${"Ab1_".repeat(8)}`,
    `ghs_12345678_eyJ${"abcDEF012_".repeat(3)}.eyJ${"xyz789".repeat(5)}`,
  ];

  test.each(gitHubTokens)("redacts GitHub credential %s", (token) => {
    expect(redactGitHubTokens(`Authorization: ${token}`)).toBe(
      "Authorization: [REDACTED_GITHUB_TOKEN]",
    );
    expect(redactSecrets(`token=${token} trailing`)).toBe(
      "token=[REDACTED_GITHUB_TOKEN] trailing",
    );
  });

  test("leaves short non-credential lookalikes alone", () => {
    const text = "ghp_short github_pat_tiny ordinary-hex-0123456789";
    expect(redactGitHubTokens(text)).toBe(text);
  });
});

describe("base-action redactSecrets vendor formats (direct unit tests)", () => {
  test.each([
    [ANTHROPIC_KEY, "[REDACTED_ANTHROPIC_KEY]"],
    [ZHIPU_KEY, "[REDACTED_ZHIPU_KEY]"],
    [AWS_KEY_ID, "[REDACTED_AWS_KEY_ID]"],
    [AWS_TEMP_KEY_ID, "[REDACTED_AWS_KEY_ID]"],
    [SLACK_TOKEN, "[REDACTED_SLACK_TOKEN]"],
    [JWT, "[REDACTED_JWT]"],
  ])("redacts %s as %s and removes the raw value", (secret, placeholder) => {
    const input = `prefix: ${secret} suffix`;
    const output = redactSecrets(input);
    expect(output).toBe(`prefix: ${placeholder} suffix`);
    expect(output).not.toContain(secret);
  });

  test("redacts Zhipu keys next to JSON escapes and ANSI color prefixes", () => {
    for (const boundary of ['"', "\\n", "\u001b[32m", " "]) {
      const output = redactSecrets(`${boundary}${ZHIPU_KEY}\\n`);
      expect(output).toContain("[REDACTED_ZHIPU_KEY]");
      expect(output).not.toContain(ZHIPU_KEY);
    }
  });

  test("does not redact Zhipu-like strings embedded in longer tokens", () => {
    const longerPrefix = `f${ZHIPU_KEY}`;
    const longerSuffix = `${ZHIPU_KEY}0abcdef`;
    expect(redactSecrets(longerPrefix)).toBe(longerPrefix);
    expect(redactSecrets(longerSuffix)).toBe(longerSuffix);
  });

  test("respects leading word boundaries on AWS access key IDs", () => {
    const embedded = `x${AWS_KEY_ID}`;
    expect(redactSecrets(embedded)).toBe(embedded);
    expect(redactSecrets(`key=${AWS_KEY_ID},`)).toContain(
      "[REDACTED_AWS_KEY_ID]",
    );
  });

  test("redacts complete OpenSSH and PKCS8 private keys but not prose mentions", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${BASE64_LINE}\n${BASE64_LINE}\n-----END PRIVATE KEY-----`;
    expect(redactSecrets(`before\n${pem}\nafter`)).toBe(
      "before\n[REDACTED_PRIVATE_KEY]\nafter",
    );

    const openSsh = `-----BEGIN OPENSSH PRIVATE KEY-----\n${BASE64_LINE}\n${BASE64_LINE}\n-----END OPENSSH PRIVATE KEY-----`;
    expect(redactSecrets(openSsh)).toBe("[REDACTED_PRIVATE_KEY]");

    const prose =
      "-----BEGIN PRIVATE KEY----- see the manual for how to rotate keys -----END PRIVATE KEY-----";
    expect(redactSecrets(prose)).toBe(prose);
  });

  test("redacts a truncated private key up to the base64 body", () => {
    const truncated = `-----BEGIN RSA PRIVATE KEY-----\n${BASE64_LINE}\n${BASE64_LINE}`;
    const output = redactSecrets(`log:\n${truncated}`);
    expect(output).toContain("[REDACTED_PRIVATE_KEY]");
    expect(output).not.toContain(BASE64_LINE);
  });

  test("redacts multiple secrets in one log string while preserving surrounding text", () => {
    const input = [
      "auth failed:",
      `gh=${`ghp_${"z".repeat(36)}`}`,
      `zhipu=${ZHIPU_KEY}`,
      `aws=${AWS_KEY_ID}`,
      "plain status message",
    ].join(" ");
    const output = redactSecrets(input);
    expect(output).toContain("auth failed:");
    expect(output).toContain("plain status message");
    expect(output).not.toContain(ZHIPU_KEY);
    expect(output).not.toContain(AWS_KEY_ID);
    expect(output).not.toContain("ghp_");
    expect(output).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(output).toContain("[REDACTED_ZHIPU_KEY]");
    expect(output).toContain("[REDACTED_AWS_KEY_ID]");
  });

  test("leaves ordinary non-secret log text unchanged", () => {
    const text =
      "Review gate decision: shouldRun=false reason=error; commit 0123456789abcdef0123456789abcdef01234567 (40 hex)";
    expect(redactSecrets(text)).toBe(text);
  });
});
