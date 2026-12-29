import { describe, expect, test } from "bun:test";
import {
  parseStructuredOutput,
  STRUCTURED_OUTPUT_JSON_SCHEMA,
  structuredOutputJsonSchemaString,
} from "../../src/review/schema";

const validFinding = {
  file: "src/app.ts",
  line_start: 10,
  line_end: 12,
  category: "correctness",
  severity: "Important",
  confidence: 0.9,
  evidence: "line 10 dereferences value without checking for null",
  root_cause_class: "missing-null-check",
  all_instances: [{ file: "src/app.ts", line_start: 20 }],
  suggested_fix: "Check value before use",
  suggestion_patch: "-  value.foo()\n+  value?.foo()",
  enabling_diff_line: { file: "src/app.ts", line: 10, side: "RIGHT" },
  in_diff: true,
};

describe("structured output schema", () => {
  test("accepts a valid structured output with findings and verifications", () => {
    const raw = JSON.stringify({
      findings: [validFinding],
      verifications: [
        {
          fingerprint: "a".repeat(64),
          verdict: "FIXED",
          evidence: "removed the dereference",
          remaining_instances: [{ file: "src/app.ts", line_start: 20 }],
          followup_reply: "thanks",
        },
      ],
    });
    const parsed = parseStructuredOutput(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.findings[0]?.file).toBe("src/app.ts");
      expect(parsed.value.verifications[0]?.verdict).toBe("FIXED");
    }
  });

  test("accepts empty findings and verifications", () => {
    expect(parseStructuredOutput('{"findings":[],"verifications":[]}')).toEqual(
      {
        ok: true,
        value: { findings: [], verifications: [] },
      },
    );
  });

  test.each([
    ["undefined", undefined],
    ["empty string", ""],
    ["whitespace", "   \n "],
  ])("rejects %s structured_output", (_name, raw) => {
    const parsed = parseStructuredOutput(raw);
    expect(parsed.ok).toBe(false);
  });

  test("rejects malformed JSON", () => {
    const parsed = parseStructuredOutput("{not json");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("valid JSON");
  });

  test.each([
    ["missing required top-level field", JSON.stringify({ findings: [] })],
    [
      "missing required finding field",
      JSON.stringify({
        findings: [{ ...validFinding, evidence: undefined }],
        verifications: [],
      }),
    ],
    [
      "additional top-level property",
      JSON.stringify({ findings: [], verifications: [], extra: true }),
    ],
    [
      "additional finding property",
      JSON.stringify({
        findings: [{ ...validFinding, extra: true }],
        verifications: [],
      }),
    ],
    [
      "invalid category enum",
      JSON.stringify({
        findings: [{ ...validFinding, category: "not-a-category" }],
        verifications: [],
      }),
    ],
    [
      "invalid severity enum",
      JSON.stringify({
        findings: [{ ...validFinding, severity: "Blocker" }],
        verifications: [],
      }),
    ],
    [
      "confidence out of range",
      JSON.stringify({
        findings: [{ ...validFinding, confidence: 1.5 }],
        verifications: [],
      }),
    ],
    [
      "non-integer line_start",
      JSON.stringify({
        findings: [{ ...validFinding, line_start: 1.5 }],
        verifications: [],
      }),
    ],
    [
      "invalid verification verdict",
      JSON.stringify({
        findings: [],
        verifications: [
          { fingerprint: "abc", verdict: "MAYBE", evidence: "x" },
        ],
      }),
    ],
  ])("rejects %s", (_name, raw) => {
    const parsed = parseStructuredOutput(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason.length).toBeGreaterThan(0);
  });

  test("JSON schema is flat draft-07 and matches the zod-required fields", () => {
    expect(STRUCTURED_OUTPUT_JSON_SCHEMA.$schema).toContain("draft-07");
    expect(STRUCTURED_OUTPUT_JSON_SCHEMA.additionalProperties).toBe(false);
    expect(STRUCTURED_OUTPUT_JSON_SCHEMA.required).toEqual([
      "findings",
      "verifications",
    ]);
    const findingItems =
      STRUCTURED_OUTPUT_JSON_SCHEMA.properties.findings.items;
    expect(findingItems.additionalProperties).toBe(false);
    expect(findingItems.required).toEqual([
      "file",
      "line_start",
      "category",
      "severity",
      "confidence",
      "evidence",
      "root_cause_class",
    ]);
    expect(findingItems.properties.all_instances.type).toBe("array");
    const minified = structuredOutputJsonSchemaString();
    expect(minified).not.toContain("\n");
    expect(JSON.parse(minified)).toEqual(STRUCTURED_OUTPUT_JSON_SCHEMA);
  });
});
