import { describe, expect, test } from "bun:test";
import { parseReviewCommand } from "../../src/review/commands";
import type { ReviewCommand } from "../../src/review/types";

describe("parseReviewCommand", () => {
  test.each<[string, ReviewCommand["kind"]]>([
    ["@claude review", "review"],
    ["@claude review always", "always"],
    ["@claude review stop", "stop"],
    ["  @claude review  ", "review"],
    ["\n  @claude review \n", "review"],
    ["@claude review   stop  ", "stop"],
    ["@claude\treview", "review"],
    ["@claude review\r\nsecond line", "review"],
    ["@claude review\nplease focus on security", "review"],
    ["@claude review stop\nextra line ignored", "stop"],
    ["@claude REVIEW", "review"],
    ["@claude Review Always", "always"],
    ["@claude review STOP", "stop"],
  ])("parses %j as %s", (body, kind) => {
    expect(parseReviewCommand(body, "@claude")).toEqual({ kind });
  });

  test.each([
    "@claude",
    "@claude reviewing",
    "@claude review please",
    "@claude review always extra",
    "@claude review stop now",
    "@claude fix this",
    "hello @claude review",
    "hi\n@claude review",
    "prefix @claude review",
    "",
  ])("does not parse %j", (body) => {
    expect(parseReviewCommand(body, "@claude")).toBeNull();
  });

  test("ignores empty or missing bodies", () => {
    expect(parseReviewCommand("", "@claude")).toBeNull();
    expect(parseReviewCommand(undefined, "@claude")).toBeNull();
    expect(parseReviewCommand(null, "@claude")).toBeNull();
    expect(parseReviewCommand("   \n\t", "@claude")).toBeNull();
  });

  test("respects a custom trigger phrase", () => {
    expect(parseReviewCommand("@reviewer review", "@reviewer")).toEqual({
      kind: "review",
    });
    expect(parseReviewCommand("@reviewer review always", "@reviewer")).toEqual({
      kind: "always",
    });
    expect(parseReviewCommand("@claude review", "@reviewer")).toBeNull();
  });

  test("escapes regex metacharacters in the trigger phrase", () => {
    expect(parseReviewCommand("@bot.ai review", "@bot.ai")).toEqual({
      kind: "review",
    });
    expect(parseReviewCommand("@botXai review", "@bot.ai")).toBeNull();
  });

  test("falls back to @claude when the trigger phrase is blank", () => {
    expect(parseReviewCommand("@claude review", "  ")).toEqual({
      kind: "review",
    });
    expect(parseReviewCommand("@claude review always", "")).toEqual({
      kind: "always",
    });
  });

  test("requires the command to be on the first line", () => {
    expect(
      parseReviewCommand("Some context first\n@claude review", "@claude"),
    ).toBeNull();
    expect(
      parseReviewCommand("Some context first\n@claude review stop", "@claude"),
    ).toBeNull();
  });
});
