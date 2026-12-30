import type { ReviewThreadSnapshot } from "./ports";

export interface Identity {
  viewerLogin: string | null;
  botName: string | null;
}

export interface AuthorIdentity {
  authorLogin?: string | null;
  authorType?: string | null;
}

function normalizeLogin(login: string | null | undefined): string {
  return (login ?? "").trim().toLowerCase();
}

/** The legacy bot heuristic used when no authenticated viewer is known. */
export function isBotAuthor(author: AuthorIdentity): boolean {
  const login = (author.authorLogin ?? "").trim();
  return author.authorType === "Bot" || login.toLowerCase().endsWith("[bot]");
}

/**
 * Whether a comment or thread root belongs to the action's own identity.
 * When the authenticated viewer is known, only that login matches. Otherwise
 * fall back to the configured bot name and the historical bot heuristic.
 */
export function isOwnAuthor(
  author: AuthorIdentity,
  viewerLogin?: string | null,
  botName?: string | null,
): boolean {
  const login = normalizeLogin(author.authorLogin);
  if (!login) return false;
  const viewer = normalizeLogin(viewerLogin);
  if (viewer) return login === viewer;
  const bot = normalizeLogin(botName);
  if (bot && login === bot) return true;
  return isBotAuthor(author);
}

/**
 * Recompute thread ownership from the root comment identity. This keeps
 * prepare/publish aligned with the authenticated token and prevents another
 * user from claiming ownership by pasting our finding marker.
 */
export function resolveThreadOwnership(
  threads: ReviewThreadSnapshot[],
  viewerLogin?: string | null,
  botName?: string | null,
): ReviewThreadSnapshot[] {
  return threads.map((thread) => {
    const root = thread.comments[0];
    const startedByUs = root ? isOwnAuthor(root, viewerLogin, botName) : false;
    return startedByUs === thread.startedByUs
      ? thread
      : { ...thread, startedByUs };
  });
}
