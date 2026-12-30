import { normalizePath, sha256Hex } from "./fingerprint";
import type { DiffFileEntry, DiffIndex, InstanceRef } from "./types";

interface ChangeEntry {
  op: "+" | "-";
  content: string;
}

interface PendingFile {
  oldPath?: string;
  newPath?: string;
  isNew: boolean;
  isDeleted: boolean;
  renameFrom?: string;
  renameTo?: string;
  binary: boolean;
}

function emptyPending(): PendingFile {
  return {
    oldPath: undefined,
    newPath: undefined,
    isNew: false,
    isDeleted: false,
    renameFrom: undefined,
    renameTo: undefined,
    binary: false,
  };
}

function unquotePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\])/g, "$1")
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n");
  }
  return trimmed;
}

function parseHeaderPath(raw: string): string {
  const withoutTab = raw.split("\t")[0]!;
  return stripDiffPrefix(unquotePath(withoutTab));
}

function stripDiffPrefix(value: string): string {
  const withoutTab = value.split("\t")[0]!;
  if (withoutTab.startsWith("a/") || withoutTab.startsWith("b/")) {
    return normalizePath(withoutTab.slice(2));
  }
  return normalizePath(withoutTab);
}

function parseDiffGitLine(line: string): {
  oldPath?: string;
  newPath?: string;
} {
  const rest = line.slice("diff --git ".length).trimEnd();
  const quoted = rest.match(/^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/);
  if (quoted) {
    const oldPath = stripDiffPrefix(unquotePath(quoted[1]!));
    const newPath = stripDiffPrefix(unquotePath(quoted[2]!));
    return oldPath ? { oldPath, newPath } : { newPath };
  }
  const separators: number[] = [];
  let separator = rest.indexOf(" b/");
  while (separator > 0) {
    separators.push(separator);
    separator = rest.indexOf(" b/", separator + 1);
  }
  if (separators.length > 0) {
    // Prefer the split whose two sides name the same path so paths containing
    // spaces still parse for non-rename changes.
    let chosen = separators[0]!;
    for (const candidate of separators) {
      if (
        stripDiffPrefix(rest.slice(0, candidate)) ===
        stripDiffPrefix(rest.slice(candidate + 1))
      ) {
        chosen = candidate;
        break;
      }
    }
    const oldPath = stripDiffPrefix(rest.slice(0, chosen));
    const newPath = stripDiffPrefix(rest.slice(chosen + 1));
    return { oldPath, newPath };
  }
  return {};
}

function parseHunkHeader(line: string): {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
} | null {
  const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!match) return null;
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function looksLikeFileHeaderPair(lines: string[], index: number): boolean {
  const line = lines[index];
  const next = lines[index + 1];
  if (!line || !next) return false;
  if (!line.startsWith("--- ") || !next.startsWith("+++ ")) return false;
  const oldPath = line.slice(4).trim();
  const newPath = next.slice(4).trim();
  if (!oldPath || !newPath) return false;
  const oldIsPath = oldPath === "/dev/null" || oldPath.startsWith("a/");
  const newIsPath = newPath === "/dev/null" || newPath.startsWith("b/");
  if (!oldIsPath && !newIsPath) return false;
  const after = lines[index + 2];
  return (
    after === undefined ||
    after === "" ||
    after.startsWith("@@ ") ||
    after.startsWith("diff --git ") ||
    after.startsWith("Binary files ") ||
    after.startsWith("GIT binary patch")
  );
}

export function parseUnifiedDiff(text: string): DiffIndex {
  const files: Record<string, DiffFileEntry> = {};
  const changes = new Map<string, ChangeEntry[]>();

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let currentPath: string | null = null;
  let currentChangeKey: string | null = null;
  let inHunk = false;
  let inBinaryPatch = false;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  let pending: PendingFile = emptyPending();

  const beginFile = (
    path: string,
    oldPath: string | undefined,
    status: DiffFileEntry["status"],
  ) => {
    const normalized = normalizePath(path);
    const normalizedOld =
      oldPath !== undefined ? normalizePath(oldPath) : undefined;
    const entry: DiffFileEntry = {
      oldPath:
        normalizedOld !== undefined && normalizedOld !== normalized
          ? normalizedOld
          : undefined,
      status,
      added: [],
      removed: [],
      hunks: [],
      newLines: {},
    };
    files[normalized] = entry;
    currentPath = normalized;
    currentChangeKey =
      entry.oldPath !== undefined
        ? `${entry.oldPath}→${normalized}`
        : normalized;
    if (!changes.has(currentChangeKey)) changes.set(currentChangeKey, []);
    inHunk = false;
  };

  const flushPending = () => {
    const oldPath = pending.renameFrom ?? pending.oldPath;
    const newPath = pending.renameTo ?? pending.newPath;
    if (!oldPath && !newPath) return;
    let path: string;
    let status: DiffFileEntry["status"];
    let entryOldPath: string | undefined;
    if (pending.isDeleted) {
      path = oldPath ?? newPath!;
      status = "deleted";
    } else if (pending.isNew) {
      path = newPath ?? oldPath!;
      status = "added";
    } else {
      path = newPath ?? oldPath!;
      const renamed =
        pending.renameFrom !== undefined ||
        pending.renameTo !== undefined ||
        (oldPath !== undefined &&
          normalizePath(oldPath) !== normalizePath(path));
      status = renamed ? "renamed" : "modified";
      entryOldPath = oldPath;
    }
    beginFile(path, entryOldPath, status);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (line.startsWith("diff --git ")) {
      flushPending();
      const parsed = parseDiffGitLine(line);
      pending = emptyPending();
      pending.oldPath = parsed.oldPath;
      pending.newPath = parsed.newPath;
      currentPath = null;
      currentChangeKey = null;
      inHunk = false;
      inBinaryPatch = false;
      continue;
    }

    if (inBinaryPatch) continue;

    if (line.startsWith("@@ ")) {
      const hunk = parseHunkHeader(line);
      if (hunk && currentPath && files[currentPath]) {
        files[currentPath]!.hunks.push(hunk);
        oldLine = hunk.oldStart;
        newLine = hunk.newStart;
        oldRemaining = hunk.oldCount;
        newRemaining = hunk.newCount;
        inHunk = oldRemaining > 0 || newRemaining > 0;
      } else if (!hunk) {
        // A malformed hunk header does not open a hunk; recover on the next
        // valid header or file section.
        inHunk = false;
      }
      continue;
    }

    if (inHunk && looksLikeFileHeaderPair(lines, i)) {
      inHunk = false;
    }

    if (inHunk) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        if (!currentPath || !files[currentPath]) continue;
        const entry = files[currentPath]!;
        const content = line.slice(1);
        entry.added.push(newLine);
        entry.newLines[String(newLine)] = content;
        changes
          .get(currentChangeKey ?? currentPath)
          ?.push({ op: "+", content: content.trimEnd() });
        newLine++;
        newRemaining = Math.max(0, newRemaining - 1);
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
        continue;
      }
      if (line.startsWith("-")) {
        if (!currentPath || !files[currentPath]) continue;
        const entry = files[currentPath]!;
        const content = line.slice(1);
        entry.removed.push(oldLine);
        changes
          .get(currentChangeKey ?? currentPath)
          ?.push({ op: "-", content: content.trimEnd() });
        oldLine++;
        oldRemaining = Math.max(0, oldRemaining - 1);
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
        continue;
      }
      if (line.startsWith(" ")) {
        if (!currentPath || !files[currentPath]) continue;
        const entry = files[currentPath]!;
        entry.newLines[String(newLine)] = line.slice(1);
        newLine++;
        oldLine++;
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
        if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
        continue;
      }
      // Empty or unrecognized lines inside a hunk are ignored. In particular
      // the trailing newline of the diff produces one empty element.
      continue;
    }

    // File metadata and headers only appear outside hunks.
    if (line.startsWith("new file mode")) {
      pending.isNew = true;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      pending.isDeleted = true;
      continue;
    }
    if (line.startsWith("rename from ")) {
      pending.renameFrom = normalizePath(
        unquotePath(line.slice("rename from ".length)),
      );
      continue;
    }
    if (line.startsWith("rename to ")) {
      pending.renameTo = normalizePath(
        unquotePath(line.slice("rename to ".length)),
      );
      continue;
    }
    if (line.startsWith("Binary files ")) {
      pending.binary = true;
      continue;
    }
    if (line.startsWith("GIT binary patch")) {
      pending.binary = true;
      inBinaryPatch = true;
      continue;
    }
    if (
      line.startsWith("index ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ")
    ) {
      continue;
    }
    if (line.startsWith("--- ")) {
      if (line.trimEnd() === "--- /dev/null") {
        pending.isNew = true;
        pending.oldPath = undefined;
      } else {
        pending.oldPath = parseHeaderPath(line.slice(4));
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const isNull = line.trimEnd() === "+++ /dev/null";
      if (isNull) {
        pending.isDeleted = true;
        pending.newPath = undefined;
      } else {
        pending.newPath = parseHeaderPath(line.slice(4));
      }
      flushPending();
      pending = emptyPending();
      continue;
    }
  }

  flushPending();

  const canonical = [...changes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entries]) => [key, entries]);
  const changeHash = sha256Hex(JSON.stringify(canonical));

  return { files, changeHash };
}

export function changeHashOf(index: DiffIndex | null): string {
  return index?.changeHash ?? sha256Hex("[]");
}

function fileEntry(index: DiffIndex, file: string): DiffFileEntry | undefined {
  return index.files[normalizePath(file)];
}

export function isLineInHunks(
  index: DiffIndex,
  file: string,
  line: number,
): boolean {
  const entry = fileEntry(index, file);
  if (!entry) return false;
  return entry.hunks.some(
    (hunk) =>
      hunk.newCount > 0 &&
      line >= hunk.newStart &&
      line <= hunk.newStart + hunk.newCount - 1,
  );
}

/** Alias used while judging whether a finding can be posted inline. */
export function isLineInPrDiff(
  index: DiffIndex,
  file: string,
  line: number,
): boolean {
  return isLineInHunks(index, file, line);
}

export function isAddedRightLine(
  index: DiffIndex,
  file: string,
  line: number,
): boolean {
  return fileEntry(index, file)?.added.includes(line) ?? false;
}

export function isRemovedLeftLine(
  index: DiffIndex,
  file: string,
  line: number,
): boolean {
  const direct = fileEntry(index, file);
  if (direct) return direct.removed.includes(line);
  const key = normalizePath(file);
  return Object.values(index.files).some(
    (entry) =>
      entry.oldPath !== undefined &&
      normalizePath(entry.oldPath) === key &&
      entry.removed.includes(line),
  );
}

export function hunkContainingLine(
  index: DiffIndex,
  file: string,
  line: number,
): DiffFileEntry["hunks"][number] | null {
  const entry = fileEntry(index, file);
  if (!entry) return null;
  return (
    entry.hunks.find(
      (hunk) =>
        hunk.newCount > 0 &&
        line >= hunk.newStart &&
        line <= hunk.newStart + hunk.newCount - 1,
    ) ?? null
  );
}

export function allowedRightLines(index: DiffIndex): Map<string, number[]> {
  const result = new Map<string, number[]>();
  for (const [file, entry] of Object.entries(index.files)) {
    const lines = [...new Set(entry.added)].sort((a, b) => a - b);
    if (lines.length > 0) result.set(file, lines);
  }
  return result;
}

export function allowedRightRanges(
  index: DiffIndex,
): Map<string, Array<[number, number]>> {
  const result = new Map<string, Array<[number, number]>>();
  for (const [file, lines] of allowedRightLines(index)) {
    const ranges: Array<[number, number]> = [];
    for (const line of lines) {
      const last = ranges.at(-1);
      if (last && line === last[1] + 1) {
        last[1] = line;
      } else {
        ranges.push([line, line]);
      }
    }
    result.set(file, ranges);
  }
  return result;
}

export function mergeInstanceLists(
  ...lists: Array<InstanceRef[] | undefined>
): InstanceRef[] {
  const seen = new Set<string>();
  const merged: InstanceRef[] = [];
  for (const list of lists) {
    for (const instance of list ?? []) {
      const key = `${normalizePath(instance.file)}\0${instance.lineStart}\0${instance.lineEnd}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...instance, file: normalizePath(instance.file) });
    }
  }
  return merged;
}

export type DiffSourceKind = "git" | "github-pr" | "github-compare";

export interface DiffFetchPlan {
  from: string;
  to: string;
  sources: DiffSourceKind[];
  /** Ref to fetch before attempting git diff, when the checkout may lack it. */
  prefetchFrom?: string;
}

/** Pure strategy for the full PR diff and its fallback sources. */
export function planFullDiffFetch(input: {
  mergeBase: string | null;
  baseSha: string;
  headSha: string;
}): DiffFetchPlan {
  return {
    from: input.mergeBase ?? input.baseSha,
    to: input.headSha,
    sources: ["git", "github-pr", "github-compare"],
  };
}

/**
 * Pure strategy for the incremental fix diff between the last reviewed head
 * and the current head. Null when there is no previous head or it is the same.
 */
export function planFixDiffFetch(input: {
  lastReviewedHeadSha: string | null;
  headSha: string;
}): DiffFetchPlan | null {
  if (
    !input.lastReviewedHeadSha ||
    input.lastReviewedHeadSha === input.headSha
  ) {
    return null;
  }
  return {
    from: input.lastReviewedHeadSha,
    to: input.headSha,
    sources: ["git", "github-compare"],
    prefetchFrom: input.lastReviewedHeadSha,
  };
}
