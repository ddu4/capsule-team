// Throwaway HOME and context roots for the conformance suite.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir as osTmp } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import { currentTarget, type Target } from "./target.ts";

export const SID1 = "a1b2c3d4-1111-4111-8111-111111111111";
export const SID2 = "b2c3d4e5-2222-4222-8222-222222222222";

/** A fresh temp dir removed when the test finishes. */
export function tmpdir(t: TestContext, prefix = "team-test-"): string {
  const d = realpathSync(mkdtempSync(join(osTmp(), prefix)));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

export function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.HOME = home;
  env.CAPSULE_CLI = join(home, "no-such-capsule-cli");
  env.PYTHONDONTWRITEBYTECODE = "1";
  for (const k of ["CAPSULE_HOME", "TMUX", "CLAUDE_CONFIG_DIR", "TEAM_PYTHON", "TEAM_CORE_TARGET", "TEAM_CORE_BUNDLE"]) delete env[k];
  for (const k of Object.keys(env)) {
    if (/^(TEAM_PI_|PI_CODING_AGENT_|CLAUDE_TEAM_)/.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

export function write(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
  return path;
}

export function readJsonl(path: string): Record<string, any>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/** Relative paths of leftover `*.tmp` files under `team`. */
export function tmpFiles(team: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f.endsWith(".tmp")) out.push(relative(team, p));
    }
  };
  walk(team);
  return out.sort();
}

/** The pid of a process that has exited (and been reaped). */
export function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

/** Minimal context root: `.team/` with the target's tools, `team.toml` and `seats/<seat>/`. */
export function toolkitTeam(root: string, toml: string, seatDirs: readonly string[] = [], target: Target = currentTarget()): string {
  const team = join(root, ".team");
  mkdirSync(join(team, "bin"), { recursive: true });
  target.prepare(team);
  write(join(team, "team.toml"), toml);
  for (const s of seatDirs) mkdirSync(join(team, "seats", s), { recursive: true });
  return team;
}

/** Run `argvs` at once and wait for all (upstream run_parallel). */
export async function runParallel(argvs: string[][], env: Record<string, string>) {
  const { spawnResult } = await import("./target.ts");
  return Promise.all(argvs.map((a) => spawnResult(a, { env })));
}
