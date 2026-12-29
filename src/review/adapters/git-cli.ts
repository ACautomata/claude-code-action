import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitPort } from "../ports";

const execFileAsync = promisify(execFile);

export class GitCliAdapter implements GitPort {
  private readonly cwd?: string;
  private readonly gitBinary: string;

  constructor(options: { cwd?: string; gitBinary?: string } = {}) {
    this.cwd = options.cwd;
    this.gitBinary = options.gitBinary ?? "git";
  }

  private async run(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(this.gitBinary, args, {
      cwd: this.cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  }

  async fetchRef(refspec: string, depth?: number): Promise<void> {
    const args = [
      "fetch",
      "origin",
      refspec,
      "--no-tags",
      "--no-recurse-submodules",
    ];
    if (depth !== undefined) args.push(`--depth=${depth}`);
    await this.run(args);
  }

  async revParse(ref: string): Promise<string | null> {
    try {
      const output = (await this.run(["rev-parse", "--verify", ref])).trim();
      return output || null;
    } catch {
      return null;
    }
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    try {
      const output = (await this.run(["merge-base", a, b])).trim();
      return output || null;
    } catch {
      return null;
    }
  }

  async showFile(ref: string, path: string): Promise<string | null> {
    try {
      return await this.run(["show", `${ref}:${path}`]);
    } catch {
      return null;
    }
  }

  async diff(from: string, to: string): Promise<string> {
    return await this.run([
      "diff",
      "--no-color",
      "--unified=3",
      "--no-ext-diff",
      "--no-textconv",
      from,
      to,
      "--",
    ]);
  }

  async fetchAndResolve(
    remoteRef: string,
    localRef: string,
  ): Promise<string | null> {
    try {
      await this.run([
        "fetch",
        "origin",
        remoteRef,
        "--no-tags",
        "--no-recurse-submodules",
      ]);
    } catch {
      return null;
    }
    return (
      (await this.revParse(localRef)) ?? (await this.revParse("FETCH_HEAD"))
    );
  }
}
