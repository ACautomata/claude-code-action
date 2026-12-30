import { describe, expect, test } from "bun:test";
import {
  anchorHash,
  computeFingerprint,
  fileCategoryKey,
  normalizeAnchor,
  normalizePath,
} from "../../src/review/fingerprint";

describe("fingerprint", () => {
  const anchor = ["  const value = compute(input);  ", "  return value;"];

  test("is a 64 character sha256 hex digest", () => {
    const fp = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: anchor,
    });
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });

  test("matches a known worked example", () => {
    // Independent worked example: sha256("claude-review-fp:v1\nsrc/app.ts\ncorrectness\n" + anchorHash)
    const fp = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: ["const value = compute(input);"],
    });
    expect(anchorHash(["const value = compute(input);"])).toBe(
      "f0479133ab880424248c36cd37e83bdcf59701c2f051464ce2068839104db2c9",
    );
    expect(fp).toBe(
      "d95ea4b11e5a868f121ee8e7690012b25e166bd3d3b0bf294de6d72333869514",
    );
  });

  test("ignores indentation, trailing whitespace and blank lines", () => {
    const shifted = ["", "const value = compute(input);", "", "return value;"];
    expect(anchorHash(anchor)).toBe(anchorHash(shifted));
  });

  test("ignores CRLF line endings", () => {
    expect(anchorHash(["const a = 1;\r", "const b = 2;\r"])).toBe(
      anchorHash(["const a = 1;", "const b = 2;"]),
    );
  });

  test("is independent of line numbers: different files/categories differ", () => {
    const base = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: anchor,
    });
    expect(
      computeFingerprint({
        file: "src/other.ts",
        category: "correctness",
        anchorLines: anchor,
      }),
    ).not.toBe(base);
    expect(
      computeFingerprint({
        file: "src/app.ts",
        category: "security",
        anchorLines: anchor,
      }),
    ).not.toBe(base);
    expect(
      computeFingerprint({
        file: "./src\\app.ts",
        category: " Correctness ",
        anchorLines: anchor,
      }),
    ).toBe(base);
  });

  test("different anchor content changes the fingerprint", () => {
    const a = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: ["const a = 1;"],
    });
    const b = computeFingerprint({
      file: "src/app.ts",
      category: "correctness",
      anchorLines: ["const a = 2;"],
    });
    expect(a).not.toBe(b);
  });

  test("empty anchors use a stable constant", () => {
    expect(normalizeAnchor([])).toBe("∅");
    expect(normalizeAnchor(["   ", "\t"])).toBe("∅");
  });

  test("normalizes paths and file/category keys", () => {
    expect(normalizePath(".\\src\\app.ts ")).toBe("src/app.ts");
    expect(fileCategoryKey("src/app.ts", "Correctness")).toBe(
      "src/app.ts\0correctness",
    );
  });
});
