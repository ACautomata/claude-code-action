import { describe, expect, test } from "bun:test";
import {
  allowedRightLines,
  allowedRightRanges,
  isAddedRightLine,
  isLineInHunks,
  isRemovedLeftLine,
  mergeInstanceLists,
  parseUnifiedDiff,
} from "../../src/review/diff";
import type { InstanceRef } from "../../src/review/types";

const MULTI_HUNK_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 line1
-removed2
+added2
+added3
 line3
@@ -20,2 +21,3 @@
 context20
+added22
 context21
`;

const NO_NEWLINE_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
-old
\\ No newline at end of file
+new
\\ No newline at end of file
@@ -5,2 +5,3 @@
+added
 ctx
 ctx2
`;

describe("parseUnifiedDiff", () => {
  test("parses added, removed and context lines with multi-hunk new-side offsets", () => {
    const index = parseUnifiedDiff(MULTI_HUNK_DIFF);
    expect(Object.keys(index.files)).toEqual(["src/a.ts"]);
    const file = index.files["src/a.ts"]!;
    expect(file.status).toBe("modified");
    expect(file.oldPath).toBeUndefined();
    expect(file.added).toEqual([2, 3, 22]);
    expect(file.removed).toEqual([2]);
    expect(file.hunks).toEqual([
      { oldStart: 1, oldCount: 3, newStart: 1, newCount: 4 },
      { oldStart: 20, oldCount: 2, newStart: 21, newCount: 3 },
    ]);
    expect(file.newLines["1"]).toBe("line1");
    expect(file.newLines["2"]).toBe("added2");
    expect(file.newLines["4"]).toBe("line3");
    expect(file.newLines["21"]).toBe("context20");
    expect(file.newLines["22"]).toBe("added22");
    expect(file.newLines["23"]).toBe("context21");

    expect(isLineInHunks(index, "src/a.ts", 1)).toBe(true);
    expect(isLineInHunks(index, "src/a.ts", 4)).toBe(true);
    expect(isLineInHunks(index, "src/a.ts", 5)).toBe(false);
    expect(isLineInHunks(index, "src/a.ts", 21)).toBe(true);
    expect(isLineInHunks(index, "src/a.ts", 24)).toBe(false);
    expect(isAddedRightLine(index, "src/a.ts", 2)).toBe(true);
    expect(isAddedRightLine(index, "src/a.ts", 1)).toBe(false);
    expect(isAddedRightLine(index, "src/a.ts", 22)).toBe(true);
    expect(isRemovedLeftLine(index, "src/a.ts", 2)).toBe(true);
    expect(isRemovedLeftLine(index, "src/a.ts", 1)).toBe(false);

    expect(allowedRightRanges(index).get("src/a.ts")).toEqual([
      [2, 3],
      [22, 22],
    ]);
    expect(allowedRightLines(index).get("src/a.ts")).toEqual([2, 3, 22]);
  });

  test("does not count no-newline markers and keeps later hunk offsets intact", () => {
    const index = parseUnifiedDiff(NO_NEWLINE_DIFF);
    const file = index.files["src/a.ts"]!;
    expect(file.added).toEqual([1, 5]);
    expect(file.removed).toEqual([1]);
    expect(file.newLines["1"]).toBe("new");
    expect(file.newLines["5"]).toBe("added");
    expect(file.newLines["6"]).toBe("ctx");
    expect(file.newLines["7"]).toBe("ctx2");
  });

  test("tracks an added file", () => {
    const index = parseUnifiedDiff(`diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+first
+second
`);
    const file = index.files["src/new.ts"]!;
    expect(file.status).toBe("added");
    expect(file.oldPath).toBeUndefined();
    expect(file.added).toEqual([1, 2]);
    expect(file.removed).toEqual([]);
    expect(file.newLines).toEqual({ "1": "first", "2": "second" });
  });

  test("tracks a deleted file using its old path and left-side lines", () => {
    const index = parseUnifiedDiff(`diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 1234567..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-first
-second
`);
    expect(Object.keys(index.files)).toEqual(["src/old.ts"]);
    const file = index.files["src/old.ts"]!;
    expect(file.status).toBe("deleted");
    expect(file.oldPath).toBeUndefined();
    expect(file.added).toEqual([]);
    expect(file.removed).toEqual([1, 2]);
    expect(isRemovedLeftLine(index, "src/old.ts", 2)).toBe(true);
  });

  test("tracks a renamed file with edits under its new path", () => {
    const index = parseUnifiedDiff(`diff --git a/src/before.ts b/src/after.ts
similarity index 80%
rename from src/before.ts
rename to src/after.ts
--- a/src/before.ts
+++ b/src/after.ts
@@ -1,2 +1,2 @@
 keep
-before
+after
`);
    expect(Object.keys(index.files)).toEqual(["src/after.ts"]);
    const file = index.files["src/after.ts"]!;
    expect(file.status).toBe("renamed");
    expect(file.oldPath).toBe("src/before.ts");
    expect(file.added).toEqual([2]);
    expect(file.removed).toEqual([2]);
  });

  test("keeps pure renames alongside patched files in a multi-file diff", () => {
    const index = parseUnifiedDiff(`diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts
diff --git a/src/other.ts b/src/other.ts
--- a/src/other.ts
+++ b/src/other.ts
@@ -1 +1 @@
-old
+new
`);
    expect(Object.keys(index.files).sort()).toEqual([
      "src/new.ts",
      "src/other.ts",
    ]);
    expect(index.files["src/new.ts"]).toMatchObject({
      status: "renamed",
      oldPath: "src/old.ts",
      added: [],
      removed: [],
    });
    expect(index.files["src/other.ts"]!.added).toEqual([1]);
    expect(index.files["src/other.ts"]!.removed).toEqual([1]);
  });

  test("does not treat ---/+++ file headers as hunk lines or miscount code lines starting with --/++", () => {
    const index = parseUnifiedDiff(`--- a/src/header.ts
+++ b/src/header.ts
@@ -1,2 +1,2 @@
--- removed comment
+++ added comment
 context
`);
    expect(Object.keys(index.files)).toEqual(["src/header.ts"]);
    const file = index.files["src/header.ts"]!;
    expect(file.status).toBe("modified");
    expect(file.removed).toEqual([1]);
    expect(file.added).toEqual([1]);
    expect(file.newLines["1"]).toBe("++ added comment");
    expect(file.newLines["2"]).toBe("context");
  });

  test("handles empty and malformed diffs without throwing", () => {
    const empty = parseUnifiedDiff("");
    expect(empty.files).toEqual({});
    expect(allowedRightRanges(empty).size).toBe(0);
    expect(empty.changeHash).toBe(parseUnifiedDiff("\n\n").changeHash);

    const malformed = parseUnifiedDiff(`not a diff
@@ -1,2 +1,2 @@
+garbage before file
diff --git a/x.ts b/x.ts
--- a/x.ts
+++ b/x.ts
@@ -bad @@
+hunkless
@@ -1,2 +2,2 @@
+one
@@@ bad
`);
    expect(Object.keys(malformed.files)).toEqual(["x.ts"]);
    expect(malformed.files["x.ts"]!.added).toEqual([2]);
    expect(malformed.files["x.ts"]!.newLines["2"]).toBe("one");
  });
});

describe("mergeInstanceLists", () => {
  test("dedupes and normalizes instance paths", () => {
    const a: InstanceRef = {
      file: "./src\\a.ts",
      lineStart: 2,
      lineEnd: 3,
    };
    const b: InstanceRef = { file: "src/a.ts", lineStart: 2, lineEnd: 3 };
    const c: InstanceRef = { file: "src/b.ts", lineStart: 5, lineEnd: 5 };
    expect(mergeInstanceLists([a, b], undefined, [c])).toEqual([
      { file: "src/a.ts", lineStart: 2, lineEnd: 3 },
      { file: "src/b.ts", lineStart: 5, lineEnd: 5 },
    ]);
  });
});
