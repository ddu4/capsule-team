// The processes of the running Paseo and of Capsule, and which of them a command that finds programs by name or pattern would hit.
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { runInNewContext } from "node:vm";
import { step } from "./bound.ts";

export type Proc = { pid: number; ppid: number; name: string; args: string };
export type Word = { texts: string[]; open: boolean };

/** `ucomm` is the name that pkill and killall look at, `args` the command line that pkill -f looks at. */
function list(): Proc[] {
  const ps = (field: string) => new Map(execFileSync("ps", ["-A", "-ww", "-o", `pid=,ppid=,${field}=`], { encoding: "utf8", timeout: 2000, maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "ignore"] })
    .split("\n").flatMap((line) => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); return m ? [[Number(m[1]), [Number(m[2]), m[3].trimEnd()]] as const] : []; }));
  try {
    const names = ps("ucomm");
    return [...ps("args")].map(([pid, [ppid, args]]) => ({ pid, ppid, args, name: names.get(pid)?.[1] ?? "" }));
  } catch {
    return [{ pid: process.pid, ppid: process.ppid, name: basename(process.execPath), args: [process.execPath, ...process.argv.slice(1)].join(" ") }];
  }
}

let seen: { at: number; all: Proc[] } | undefined;
/** Tests put their own processes here. */
export const running = {
  all: (): Proc[] => (seen && Date.now() - seen.at < 2000 ? seen : (seen = { at: Date.now(), all: list() })).all,
  self: () => process.pid,
};

/** Where the walk up from Capsule ends: a terminal or the system that started Paseo is not part of it. */
const ABOVE = /^-?((ba|z|fi|k|c|tc|da)?sh|login|sudo|tmux.*|screen|launchd|systemd|init)$/;
const INSTALLED = /\/node_modules\/@getpaseo\/|\/Paseo\.app\//;

/** Capsule, what started it, the daemons of `pids` and what started them, and whatever else runs from Paseo's own installation. */
export function paseoProcesses(pids: readonly number[]): Proc[] {
  const all = running.all(), by = new Map(all.map((p) => [p.pid, p])), found = new Map<number, Proc>();
  for (const pid of [running.self(), ...pids])
    for (let p = by.get(pid); p && p.pid > 1 && !found.has(p.pid) && !ABOVE.test(p.name); p = by.get(p.ppid)) found.set(p.pid, p);
  for (const p of all) if (INSTALLED.test(p.args)) found.set(p.pid, p);
  return [...found.values()];
}

const CLASSES: Record<string, string> = { alpha: "a-zA-Z", digit: "0-9", alnum: "a-zA-Z0-9", space: "\\s", upper: "A-Z", lower: "a-z", punct: "!-\\/:-@\\[-`{-~", word: "\\w" };
type How = { exact?: boolean; ignoreCase?: boolean };

/**
 * Which of the texts each pattern matches. The patterns are a member's: each runs with a time limit, and all within the judgement's.
 * Undefined where one cannot be read or time runs out: then every process counts as hit, also for an inverted search.
 */
function match(patterns: readonly string[], texts: readonly string[], how: How = {}): boolean[] | undefined {
  try {
    const hit = patterns.map((pattern) => {
      step();
      const source = pattern.replace(/\[:(\w+):\]/g, (m, name: string) => CLASSES[name] ?? m).replace(/\\[<>]/g, "\\b");
      return runInNewContext("const r = new RegExp(source, flags); texts.map((t) => r.test(t))",
        { source: how.exact ? `^(?:${source})$` : source, flags: how.ignoreCase ? "i" : "", texts }, { timeout: 100 }) as boolean[];
    });
    return texts.map((_, i) => hit.some((h) => h[i]));
  } catch { return; }
}

/** Options and operands. `valued`: the short options that take a value; `long`: the long ones. */
function parse(words: readonly Word[], valued: string, long: RegExp) {
  const flags = new Set<string>(), values: [string, string][] = [], operands: Word[] = [];
  for (let i = 0, over = false; i < words.length; i++) {
    const w = words[i], text = w.texts[0] ?? "";
    if (over || !text.startsWith("-") || text === "-") { operands.push(w); continue; }
    if (text === "--") over = true;
    else if (text.startsWith("--")) {
      const [name, value] = text.slice(2).split("=", 2);
      if (long.test(name)) values.push([name, value ?? words[++i]?.texts[0] ?? ""]);
      else flags.add(name);
    } else if (!/^-(\d+|(SIG)?[A-Z]{2,}\d?)$/.test(text)) { // a signal
      for (let j = 1; j < text.length; j++) {
        if (valued.includes(text[j])) { values.push([text[j], text.slice(j + 1) || (words[++i]?.texts[0] ?? "")]); break; }
        flags.add(text[j]);
      }
    }
  }
  return { flags, values, operands };
}
const spelled = (words: readonly Word[]) => words.filter((w) => !w.open).flatMap((w) => w.texts);
const called = (p: Proc, name: string, how: (a: string) => string = (a) => a) =>
  [p.name, basename(p.args.split(" ")[0] ?? "")].some((n) => how(n) === how(name) || (n.length >= 15 && how(name).startsWith(how(n))));

/** Which of `own` a command would find by name or pattern; undefined where it is no such command. */
export function named(program: string, words: readonly Word[], own: readonly Proc[]): Proc[] | undefined {
  if (program === "pkill" || program === "pgrep") {
    const { flags, values, operands } = parse(words, "uUgGPtsFdjMNcr", /^(signal|uid|euid|parent|pgroup|group|session|terminal|pidfile|ns|nslist|delimiter|runstates|older|cgroup|env)$/);
    const has = (short: string, long: string) => flags.has(short) || flags.has(long);
    const parents = values.filter(([o]) => o === "P" || o === "parent").flatMap(([, v]) => v.split(",").map(Number));
    const among = parents.length ? own.filter((p) => parents.includes(p.ppid)) : own;
    // All of a user's processes, or the children of one.
    if (!operands.length) return parents.length ? [...among] : values.some(([o]) => /^(u|U|G|uid|euid|group)$/.test(o)) ? [...own] : [];
    const full = has("f", "full"), how = { exact: has("x", "exact"), ignoreCase: has("i", "ignore-case") }, inverse = has("v", "inverse");
    const patterns = spelled(operands);
    if (!patterns.length) return [];
    const hit = match(patterns, among.map((p) => (full ? p.args : p.name)), how);
    return hit ? among.filter((_, i) => hit[i] !== inverse) : [...among];
  }
  if (program === "killall" || program === "skill" || program === "fkill" || program === "pidof") {
    // killall's -g takes no value: it says to signal the process group.
    const { flags, values, operands } = parse(words, program === "killall" ? "utcsZoyn" : "o", /^(user|signal|context|older-than|younger-than|ns)$/);
    const names = [...spelled(operands), ...values.filter(([o]) => o === "c").map(([, v]) => v)];
    if (!names.length) return !operands.length && values.some(([o]) => o === "u" || o === "user") ? [...own] : [];
    if (program === "killall" && (flags.has("m") || flags.has("r") || flags.has("regexp"))) {
      const hit = match(names, own.map((p) => p.name), { ignoreCase: flags.has("I") || flags.has("ignore-case") });
      return own.filter((_, i) => !hit || hit[i]);
    }
    const any = program === "fkill" || flags.has("I") || flags.has("ignore-case");
    return own.filter((p) => names.some((name) => called(p, name, any ? (a) => a.toLowerCase() : undefined)));
  }
  if (program === "ps") {
    const names = words.flatMap((w, i) => (w.texts[0] === "-C" ? spelled(words.slice(i + 1, i + 2)).flatMap((v) => v.split(",")) : []));
    return names.length ? own.filter((p) => names.some((name) => called(p, name))) : undefined;
  }
}

/** The lines of `ps` that a grep or awk behind it keeps; undefined where it narrows nothing. */
export function grepped(program: string, words: readonly Word[], lines: readonly Proc[]): Proc[] | undefined {
  const texts = () => lines.map((p) => `${p.pid} ${p.name} ${p.args}`);
  let patterns: string[], how: How = {};
  if (/^[gmn]?awk$/.test(program)) {
    const code = parse(words, "Fvf", /^(field-separator|assign|file)$/).operands[0]?.texts[0] ?? "";
    patterns = [...code.matchAll(/(?<![\w)\]"])\/((?:\\.|[^/\\\n])+)\//g)].map((m) => m[1]);
  } else {
    const { flags, values, operands } = parse(words, "efmABCd", /^(regexp|file|max-count|after-context|before-context|context)$/);
    if (flags.has("v") || flags.has("invert-match")) return;
    const given = values.filter(([o]) => o === "e" || o === "regexp").map(([, v]) => v);
    patterns = given.length ? given : spelled(operands.slice(0, 1));
    const basic = program === "grep" && !flags.has("E") && !flags.has("P");
    if (flags.has("F") || program === "fgrep") patterns = patterns.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    else if (basic) patterns = patterns.map((s) => s.replace(/\\([|()+?{}])|([|()+?{}])/g, (_, escaped?: string, plain?: string) => escaped ?? `\\${plain}`));
    if (flags.has("w")) patterns = patterns.map((s) => `\\b(?:${s})\\b`);
    how = { ignoreCase: flags.has("i") || flags.has("ignore-case") };
  }
  if (!patterns.length) return;
  const hit = match(patterns, texts(), how);
  return lines.filter((_, i) => !hit || hit[i]);
}
