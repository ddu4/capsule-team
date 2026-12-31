// Running a trigger's command: whether it may run, whether what stands behind it is still the same, and the run itself. No model.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Board } from "./core/board.ts";
import { parse } from "./events.ts";
import { providerEnvs } from "./paseo-config.ts";
import { onlyReads } from "./reads.ts";
import { judge, type Request } from "./rules.ts";
import { within } from "./scope.ts";
import { reach, unsure } from "./standing.ts";
import { standingOf } from "./team.ts";

export const RUN = { timeout: 60_000, bytes: 64 * 1024, events: 200 };

/** Why the supervisor would have to ask the user before running this; undefined if it may run it: what the usual rules pass and Capsule can see to only read. */
export function needsApproval(board: Board, root: string, command: string): string | undefined {
  const request = { id: "trigger", provider: "copilot", name: "bash", kind: "tool", title: "", detail: { type: "shell", command, cwd: root }, actions: [{ id: "allow_once", label: "", behavior: "allow" }] } as Request;
  const { stop, deny } = judge(request, { root, cwd: root, role: "supervisor", seat: "supervisor", owners: board.seats().map((s) => ({ name: s.name, owns: s.owns ?? [] })), extra: [], standing: standingOf(board) });
  const reads = onlyReads(command, runEnv());
  const why = stop ?? deny ?? (unsure(command) ? "what it reaches cannot be told from the command line" : reads?.why);
  if (!why || !reads?.runs) return why;
  const files = named(command, root).map((f) => (within(f, root) ? relative(root, f) : f));
  const shown = files.length > 3 ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more` : files.join(", ");
  return `${why}. ${files.length ? `Capsule pauses the trigger when ${shown} changes, but may not notice a change of anything else it runs` : "If what it runs changes later, Capsule may not notice"}`;
}

/** The files that the command names, also after `cd` or an option that names a folder. Not those it writes: it would pause itself. */
function named(command: string, root: string): string[] {
  const dirs = [root], files = new Set<string>(), written = new Set<string>();
  let output = false;
  for (const [, double, single, redirect, bare] of command.matchAll(/"([^"]*)"|'([^']*)'|(>+|<)|([^\s"'`();|&<>=]+)/g)) {
    if (redirect) { output = redirect !== "<"; continue; }
    const whole = double ?? single ?? bare, writes = output;
    output = whole === "-o" || whole === "--output";
    // A quoted text may hold a command of its own.
    for (const given of new Set([whole, ...whole.split(/[\s"'`();|&<>=]+/)])) {
      const word = given.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir());
      if (!word) continue;
      for (const dir of dirs.slice(0, 20)) {
        const path = resolve(dir, word), stat = statOf(path);
        if (writes) written.add(path);
        // The system's own programs change with the system.
        else if (stat?.isFile() && !/^\/(s?bin|usr|opt|System|Library)\//.test(path)) files.add(path);
        else if (stat?.isDirectory() && !dirs.includes(path)) dirs.push(path);
      }
    }
  }
  return [...files].filter((f) => !written.has(f)).sort();
}
const statOf = (path: string) => { try { return statSync(path, { throwIfNoEntry: false }); } catch { return; /* no name of a file */ } };
const content = (path: string) => {
  try {
    const stat = statSync(path);
    return stat.size > 1e6 ? `${stat.size} ${stat.mtimeMs}` : readFileSync(path);
  } catch { return "unreadable"; }
};

export function scriptsOf(command: string, root: string): Record<string, unknown> {
  const file = join(root, "package.json");
  if (/\b(npm|pnpm|yarn|bun)\b/.test(command) && existsSync(file)) try { return JSON.parse(readFileSync(file, "utf8")).scripts ?? {}; } catch { /* no scripts to follow */ }
  return {};
}

/**
 * What stands behind a command that does more than read: the files it names, and what they and package scripts name as far as that can be followed.
 * What only reads runs nothing of the workspace, and the data it reads may change.
 */
export function fingerprint(command: string, root: string): string {
  const hash = createHash("sha256");
  if (onlyReads(command, runEnv())) {
    hash.update(reach(command, root, root, scriptsOf(command, root))?.text ?? "too much to follow");
    for (const file of named(command, root)) hash.update(`\0${file}\0`).update(content(file));
  }
  return hash.digest("hex").slice(0, 16);
}

export type Ran = { out: string; error?: undefined } | { error: string };

/** The shell's own word that a program is not there, which a later stage of a pipe would hide. */
const MISSING = /^(?:\S*\/)?(?:ba|da)?sh: .*\bnot found$|is not recognized as an internal or external command/m;

/** The last few lines a command printed beside, as one short text: what says why is often not the last one. */
const said = (errors: string) => errors.split("\n").map((l) => l.trim()).filter(Boolean).slice(-5).map((l) => (l.length > 150 ? `${l.slice(0, 149)}…` : l)).join(" | ");

/** An exit of 0 hides a failed stage of a pipe: a missing program, or errors and not one event. */
function hidden(out: string, errors: string): string {
  const lines = errors.split("\n"), missing = lines.find((l) => MISSING.test(l.trim()));
  if (missing) {
    const also = said(lines.filter((l) => l !== missing).join("\n"));
    return `a program was not found: ${missing.trim()}${also ? `; also printed: ${also}` : ""}`;
  }
  return errors.trim() && !parse(out).items.length ? `listed nothing and printed an error (if it is harmless, silence it with 2>/dev/null): ${said(errors)}` : "";
}

/** A trigger's command gets what a member's shell gets: Paseo's environment with what the user set for Copilot there. */
export const runEnv = () => ({ ...process.env, ...providerEnvs("copilot") });

/** With the shell, in the workspace. A failed run gives no output: nothing of it is recorded. */
export function run(command: string, cwd: string, stop?: AbortSignal): Promise<Ran> {
  return new Promise((resolve) => {
    const group = process.platform !== "win32";
    const child = spawn(command, { cwd, shell: true, env: runEnv(), detached: group, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0, errors = "", failed = "", over = false;
    const kill = () => { try { if (group) process.kill(-child.pid!, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* gone already */ } };
    const done = (error: string) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      stop?.removeEventListener("abort", abort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const text = Buffer.concat(out).toString("utf8"), why = error || hidden(text, errors);
      // On Linux the output of this run cannot be opened by its name.
      const byName = /\/dev\/(stdout|stderr)['"]?: No such device or address/.test(errors) ? " (Here /dev/stdout and /dev/stderr cannot be opened by name: leave out `> /dev/stdout` and `2>/dev/stderr`, and write `>&2` instead of `> /dev/stderr`.)" : "";
      resolve(why ? { error: why + byName } : { out: text });
    };
    const fail = (why: string) => { failed ||= why; kill(); };
    const abort = () => { fail("stopped"); done("stopped"); };
    // A program that left the group may still hold the pipes, so this does not wait for them.
    const timer = setTimeout(() => { fail(`took over ${RUN.timeout / 1000} s`); done(failed); }, RUN.timeout);
    stop?.addEventListener("abort", abort);
    child.stdout!.on("data", (d: Buffer) => { if ((size += d.length) > RUN.bytes) fail(`printed more than ${RUN.bytes / 1024} KB`); else out.push(d); });
    child.stderr!.on("data", (d: Buffer) => { errors = (errors + d.toString("utf8")).slice(-1000); });
    child.on("error", (e) => done(e.message));
    // What the command left running ends with it.
    child.on("exit", kill);
    child.on("close", (code, signal) => done(failed || (code === 0 ? "" : `exit ${code ?? signal}${errors.trim() ? `: ${said(errors)}` : ""}`)));
  });
}
