// Runs `kn` in-process, or as its own program for the parallel-writer and `real` cases.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { knMain } from "../../../server/core/kn.ts";

export interface Result { returncode: number; stdout: string; stderr: string }
export interface RunOpts { env: Record<string, string>; input?: string; cwd?: string; real?: boolean }
export interface Target {
  prepare(teamDir: string): void;
  run(teamDir: string, tool: string, args: readonly string[], opts: RunOpts): Promise<Result>;
  argv(teamDir: string, tool: string, args: readonly string[]): string[];
}

export function spawnResult(argv: string[], opts: RunOpts): Promise<Result> {
  return new Promise((resolve, reject) => {
    const p = spawn(argv[0], argv.slice(1), { env: opts.env, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ returncode: code ?? -1, stdout, stderr }));
    p.stdin.end(opts.input ?? "");
  });
}

export const currentTarget = (): Target => ({
  prepare() {},
  argv: (teamDir, _tool, args) => [process.execPath, "--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "kn-cli.ts"), teamDir, ...args],
  async run(teamDir, tool, args, opts) {
    if (opts.real) return spawnResult(this.argv(teamDir, tool, args), opts);
    const r = knMain(args, { teamDir, env: opts.env, cwd: opts.cwd ?? process.cwd(), stdin: opts.input ?? "" });
    return { returncode: r.code, stdout: r.stdout, stderr: r.stderr };
  },
});

export function git(args: string[], cwd: string, env?: Record<string, string>): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
