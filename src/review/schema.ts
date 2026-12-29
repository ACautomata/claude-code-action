import { z } from "zod";

export const CATEGORIES = [
  "correctness",
  "security",
  "data-loss",
  "error-handling",
  "concurrency",
  "type-safety",
  "rule-violation",
  "api-compat",
  "performance",
  "maintainability",
  "style",
  "other",
] as const;

export const SEVERITIES = ["Important", "Nit", "Pre-existing"] as const;

/** Flat draft-07 JSON Schema passed to Claude through `--json-schema`. */
export const STRUCTURED_OUTPUT_JSON_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  required: ["findings", "verifications"],
  properties: {
    findings: {
      type: "array",
      maxItems: 40,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "file",
          "line_start",
          "category",
          "severity",
          "confidence",
          "evidence",
          "root_cause_class",
        ],
        properties: {
          file: { type: "string", maxLength: 1024 },
          line_start: { type: "integer", minimum: 1 },
          line_end: { type: "integer", minimum: 1 },
          category: { type: "string", enum: [...CATEGORIES] },
          severity: { type: "string", enum: [...SEVERITIES] },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          evidence: { type: "string", maxLength: 4000 },
          root_cause_class: { type: "string", maxLength: 120 },
          all_instances: {
            type: "array",
            maxItems: 20,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["file", "line_start"],
              properties: {
                file: { type: "string", maxLength: 1024 },
                line_start: { type: "integer", minimum: 1 },
                line_end: { type: "integer", minimum: 1 },
              },
            },
          },
          suggested_fix: { type: "string", maxLength: 2000 },
          suggestion_patch: { type: "string", maxLength: 4000 },
          enabling_diff_line: {
            type: "object",
            additionalProperties: false,
            required: ["file", "line", "side"],
            properties: {
              file: { type: "string" },
              line: { type: "integer", minimum: 1 },
              side: { type: "string", enum: ["RIGHT", "LEFT"] },
            },
          },
          in_diff: { type: "boolean" },
          oscillation_of: { type: "string", maxLength: 64 },
        },
      },
    },
    verifications: {
      type: "array",
      maxItems: 40,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["fingerprint", "verdict", "evidence"],
        properties: {
          fingerprint: { type: "string", maxLength: 64 },
          verdict: {
            type: "string",
            enum: ["FIXED", "NOT_FIXED", "DISMISSED_BY_REPLY"],
          },
          evidence: { type: "string", maxLength: 2000 },
          remaining_instances: {
            type: "array",
            maxItems: 20,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["file", "line_start"],
              properties: {
                file: { type: "string" },
                line_start: { type: "integer", minimum: 1 },
                line_end: { type: "integer", minimum: 1 },
              },
            },
          },
          followup_reply: { type: "string", maxLength: 2000 },
        },
      },
    },
  },
} as const;

export const StructuredOutputSchema = z
  .object({
    findings: z
      .array(
        z
          .object({
            file: z.string().max(1024),
            line_start: z.number().int().min(1),
            line_end: z.number().int().min(1).optional(),
            category: z.enum(CATEGORIES),
            severity: z.enum(SEVERITIES),
            confidence: z.number().min(0).max(1),
            evidence: z.string().max(4000),
            root_cause_class: z.string().max(120),
            all_instances: z
              .array(
                z
                  .object({
                    file: z.string().max(1024),
                    line_start: z.number().int().min(1),
                    line_end: z.number().int().min(1).optional(),
                  })
                  .strict(),
              )
              .max(20)
              .optional(),
            suggested_fix: z.string().max(2000).optional(),
            suggestion_patch: z.string().max(4000).optional(),
            enabling_diff_line: z
              .object({
                file: z.string(),
                line: z.number().int().min(1),
                side: z.enum(["RIGHT", "LEFT"]),
              })
              .strict()
              .optional(),
            in_diff: z.boolean().optional(),
            oscillation_of: z.string().max(64).optional(),
          })
          .strict(),
      )
      .max(40),
    verifications: z
      .array(
        z
          .object({
            fingerprint: z.string().max(64),
            verdict: z.enum(["FIXED", "NOT_FIXED", "DISMISSED_BY_REPLY"]),
            evidence: z.string().max(2000),
            remaining_instances: z
              .array(
                z
                  .object({
                    file: z.string(),
                    line_start: z.number().int().min(1),
                    line_end: z.number().int().min(1).optional(),
                  })
                  .strict(),
              )
              .max(20)
              .optional(),
            followup_reply: z.string().max(2000).optional(),
          })
          .strict(),
      )
      .max(40),
  })
  .strict();

export type StructuredOutput = z.infer<typeof StructuredOutputSchema>;
export type RawFinding = StructuredOutput["findings"][number];
export type RawVerification = StructuredOutput["verifications"][number];

export type ParseStructuredOutputResult =
  | { ok: true; value: StructuredOutput }
  | { ok: false; reason: string };

export function parseStructuredOutput(
  raw: string | undefined | null,
): ParseStructuredOutputResult {
  if (raw === undefined || raw === null || raw.trim() === "") {
    return { ok: false, reason: "structured_output is empty" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "structured_output is not valid JSON" };
  }
  const result = StructuredOutputSchema.safeParse(parsed);
  if (!result.success) {
    const detail = result.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    return {
      ok: false,
      reason: `structured_output does not match the review schema (${detail})`,
    };
  }
  return { ok: true, value: result.data };
}

export function structuredOutputJsonSchemaString(): string {
  return JSON.stringify(STRUCTURED_OUTPUT_JSON_SCHEMA);
}
