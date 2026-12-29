import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { StateStore } from "../ports";
import { ReviewStateSchema, type ReviewState, statePath } from "../state";

export class StateFileStore implements StateStore {
  private readonly file: string;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir.replace(/\/+$/, "");
    this.file = statePath(this.dir);
  }

  async clear(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }

  async write(state: ReviewState): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
    await rename(temp, this.file);
  }

  async read(): Promise<ReviewState | null> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const result = ReviewStateSchema.safeParse(parsed);
      if (!result.success) {
        console.warn(
          `Ignoring invalid review state at ${this.file}: ${result.error.issues[0]?.message ?? "schema mismatch"}`,
        );
        return null;
      }
      return result.data as ReviewState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      console.warn(
        `Could not read review state at ${this.file}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  async remove(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }

  /** Exposed for diagnostics and tests. */
  get path(): string {
    return this.file;
  }

  /** Exposed for diagnostics and tests. */
  get directory(): string {
    return this.dir;
  }

  /** Not used by the action, kept for parity with path helpers. */
  static directoryOf(file: string): string {
    return dirname(file);
  }
}
