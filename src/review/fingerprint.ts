import { createHash } from "node:crypto";

export function normalizePath(file: string): string {
  let path = file.trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

export function normalizeCategory(category: string): string {
  return category.trim().toLowerCase();
}

export function normalizeRootCause(rootCause: string): string {
  return rootCause.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Normalize source lines so indentation, trailing whitespace and line ending changes do not matter. */
export function normalizeAnchor(lines: string[]): string {
  const normalized = lines
    .map((line) =>
      line
        .normalize("NFKC")
        .replace(/[ \t]+/g, " ")
        .trim(),
    )
    .filter((line) => line !== "");
  return normalized.length === 0 ? "∅" : normalized.join("\n");
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function anchorHash(lines: string[]): string {
  return sha256Hex(normalizeAnchor(lines));
}

export function fingerprintFromAnchorHash(
  file: string,
  category: string,
  hash: string,
): string {
  return sha256Hex(
    `claude-review-fp:v1\n${normalizePath(file)}\n${normalizeCategory(category)}\n${hash}`,
  );
}

export function computeFingerprint(input: {
  file: string;
  category: string;
  anchorLines: string[];
}): string {
  return fingerprintFromAnchorHash(
    input.file,
    input.category,
    anchorHash(input.anchorLines),
  );
}

export function fileCategoryKey(file: string, category: string): string {
  return `${normalizePath(file)}\0${normalizeCategory(category)}`;
}

export function rootCauseKey(
  file: string,
  category: string,
  rootCause: string,
): string {
  return `${fileCategoryKey(file, category)}\0${normalizeRootCause(rootCause)}`;
}
