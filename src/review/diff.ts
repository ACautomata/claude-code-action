import { normalizePath, sha256Hex } from "./fingerprint";
import type { DiffFileEntry, DiffIndex, InstanceRef } from "./types";

interface ChangeEntry {
  op: "+" | "-";
  content: string;
}

function stripDiffPrefix(value: string): string {
  const withoutTab = value.split("\t")[0]!;
  if (withoutTab.startsWith("a/") || withoutTab.startsWith("b/")) {
    return normalizePath(withoutTab.slice(2));
  }
  return normalizePath(withoutTab);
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

export function parseUnifiedDiff(text: string): DiffIndex {
  const files: Record<string, DiffFileEntry> = {};
  const changes = new Map<string, ChangeEntry[]>();

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let currentPath: string | null = null;
  let currentChangeKey: string | null = null;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  let hasDiffGit = false;
  let pendingOldPath: string | undefined;
  let pendingNewPath: string | undefined;
  let pendingIsNew = false;
  let pendingIsDeleted = false;
  let pendingRenameFrom: string | undefined;
  let pendingRenameTo: string | undefined;

  const resetPending = () => {
    pendingOldPath = undefined;
    pendingNewPath = undefined;
    pendingIsNew = false;
    pendingIsDeleted = false;
    pendingRenameFrom = undefined;
    pendingRenameTo = undefined;
  };

  const beginFile = (
    path: string,
    oldPath: string | undefined,
    status: DiffFileEntry["status"],
  ) => {
    const normalized = normalizePath(path);
    const entry: DiffFileEntry = {
      oldPath:
        oldPath && normalizePath(oldPath) !== normalized
          ? normalizePath(oldPath)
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

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;

    if (line.startsWith("diff --git ")) {
      const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      resetPending();
      if (match) {
        pendingOldPath = match[1];
        pendingNewPath = match[2];
      }
      hasDiffGit = true;
      currentPath = null;
      currentChangeKey = null;
      inHunk = false;
      continue;
    }

    if (line.startsWith("@@ ")) {
      const hunk = parseHunkHeader(line);
      if (hunk && currentPath && files[currentPath]) {
        files[currentPath]!.hunks.push(hunk);
        oldLine = hunk.oldStart;
        newLine = hunk.newStart;
        inHunk = true;
      }
      continue;
    }

    // New file headers only appear outside hunks. A removed line may start
    // with `--` inside a hunk, so detect the `---`/`+++` pair with lookahead.
    if (inHunk && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      inHunk = false;
    }

    if (!inHunk) {
      if (line.startsWith("new file mode")) {
        pendingIsNew = true;
        continue;
      }
      if (line.startsWith("deleted file mode")) {
        pendingIsDeleted = true;
        continue;
      }
      if (line.startsWith("rename from ")) {
        pendingRenameFrom = normalizePath(
          line.slice("rename from ".length).trim(),
        );
        continue;
      }
      if (line.startsWith("rename to ")) {
        pendingRenameTo = normalizePath(line.slice("rename to ".length).trim());
        continue;
      }
      if (
        line.startsWith("index ") ||
        line.startsWith("similarity index ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("Binary files ") ||
        line.startsWith("GIT binary patch")
      ) {
        continue;
      }
      if (line.startsWith("--- ")) {
        if (line === "--- /dev/null") {
          pendingIsNew = true;
          pendingOldPath = undefined;
        } else if (line.startsWith("--- a/")) {
          pendingOldPath = stripDiffPrefix(line.slice(4));
        } else {
          pendingOldPath = stripDiffPrefix(line.slice(4));
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        let newPath: string | undefined;
        if (line === "+++ /dev/null") {
          pendingIsDeleted = true;
          newPath = pendingNewPath ?? pendingOldPath;
        } else if (line.startsWith("+++ b/")) {
          newPath = stripDiffPrefix(line.slice(4));
        } else {
          newPath = stripDiffPrefix(line.slice(4));
        }
        const finalPath =
          newPath ?? pendingRenameTo ?? pendingNewPath ?? pendingOldPath;
        if (finalPath) {
          const oldPath =
            pendingRenameFrom ?? pendingOldPath ?? pendingOldPath ?? undefined;
          let status: DiffFileEntry["status"] = "modified";
          if (pendingIsNew) status = "added";
          else if (pendingIsDeleted) status = "deleted";
          else if (
            pendingRenameFrom !== undefined ||
            pendingRenameTo !== undefined ||
            (oldPath !== undefined &&
              normalizePath(oldPath) !== normalizePath(finalPath))
          ) {
            status = "renamed";
          }
          beginFile(
            finalPath,
            status === "added" || status === "deleted" ? undefined : oldPath,
            status,
          );
        }
        resetPending();
        continue;
      }
      continue;
    }

    // Inside a hunk.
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
      continue;
    }
    if (line.startsWith(" ")) {
      if (!currentPath || !files[currentPath]) continue;
      const entry = files[currentPath]!;
      entry.newLines[String(newLine)] = line.slice(1);
      newLine++;
      oldLine++;
      continue;
    }
    // Empty / unrecognized lines inside a hunk are ignored. In particular the
    // trailing newline of the diff produces one empty element.
  }

  // If a `diff --git` section only had binary/rename headers (no ---/+++),
  // still record it when a path is known.
  if (hasDiffGit && Object.keys(files).length === 0 && pendingNewPath) {
    const status: DiffFileEntry["status"] = pendingIsNew
      ? "added"
      : pendingIsDeleted
        ? "deleted"
        : pendingRenameFrom
          ? "renamed"
          : "modified";
    beginFile(pendingNewPath, pendingRenameFrom ?? pendingOldPath, status);
  }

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
  return fileEntry(index, file)?.removed.includes(line) ?? false;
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

export function allowedRightRanges(
  index: DiffIndex,
): Map<string, Array<[number, number]>> {
  const result = new Map<string, Array<[number, number]>>();
  for (const [file, entry] of Object.entries(index.files)) {
    const sorted = [...new Set(entry.added)].sort((a, b) => a - b);
    const ranges: Array<[number, number]> = [];
    for (const line of sorted) {
      const last = ranges.at(-1);
      if (last && line === last[1] + 1) {
        last[1] = line;
      } else {
        ranges.push([line, line]);
      }
    }
    if (ranges.length > 0) result.set(file, ranges);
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
