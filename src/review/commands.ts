import type { ReviewCommand } from "./types";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse a review command from the first line of a comment body.
 * Ticket 4 extends permission and trigger handling; the grammar lives here.
 */
export function parseReviewCommand(
  body: string | undefined | null,
  triggerPhrase: string,
): ReviewCommand | null {
  if (!body) return null;
  const phrase = triggerPhrase.trim() || "@claude";
  const firstLine = body.split(/\r?\n/)[0]?.trim() ?? "";
  const regex = new RegExp(
    `^${escapeRegExp(phrase)}\\s+review(?:\\s+(always|stop))?\\s*$`,
    "i",
  );
  const match = firstLine.match(regex);
  if (!match) return null;
  const sub = match[1]?.toLowerCase();
  if (sub === "always") return { kind: "always" };
  if (sub === "stop") return { kind: "stop" };
  return { kind: "review" };
}
