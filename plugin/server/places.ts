// What the shell puts into the words of a command: variables, `~`, and the output of a few well-known commands. Only what is certain is filled in.
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { basename } from "node:path";
import { once, step } from "./bound.ts";

/** In a word's `live` text: a `$` or backtick that the shell leaves alone, because it is quoted or escaped. */
export const LITERAL = { "$": "\u0001", "`": "\u0002" } as const;
export const literal = (s: string) => s.replace(/[$`]/g, (x) => LITERAL[x as "$" | "`"]);

/** The values a variable can have at this point; undefined when nobody can tell. A variable without an entry is not set by the command. */
export type Env = Map<string, string[] | undefined>;
export const startEnv = (): Env => new Map([["HOME", [homedir()]], ["USER", [basename(homedir())]], ["LOGNAME", [basename(homedir())]], ["TMPDIR", [tmpdir()]]]);

/** Where the `)` for the `$(` at `from` is, or -1. */
export function closing(s: string, from: number): number {
  for (let i = from + 2, depth = 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "'") { const end = s.indexOf("'", i + 1); if (end < 0) return -1; i = end; }
    else if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** What a command prints, as far as it matters for a path. "x" stands for a name that cannot lead anywhere else. */
function output(command: string, base: string | undefined): string | undefined {
  const c = command.trim();
  if (c === "pwd") return base;
  if (/^mktemp( -[dq]+)*( -t [\w.-]+)?$/.test(c)) return "/tmp/x";
  if (c === "git rev-parse --show-toplevel") return base && once(`top ${base}`, () => spawnSync("git", ["-C", base, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim()) || undefined;
  return /^(date|basename|wc|uuidgen|whoami|hostname|git rev-parse( --short(=\d+)?| --verify)* HEAD|git (ls-files|diff --name-only|diff --cached --name-only))\b[^;|&]*$/.test(c) ? "x" : undefined;
}

export type Filled = { text: string; /** Part of it is known only to the shell, and stands in the text as it was written. */ open: boolean };
/** Every text that a word can become. */
export function fill(live: string, env: Env, base: string | undefined): Filled[] {
  let out: Filled[] = [{ text: "", open: false }];
  const add = (values: string[] | undefined, raw: string) => { out = values?.length ? out.flatMap((o) => values.map((v) => ({ text: o.text + v, open: o.open }))).slice(0, 50) : out.map((o) => ({ text: o.text + raw, open: true })); };
  const one = (v: string | undefined) => (v === undefined ? undefined : [v]);
  for (let i = 0; i < live.length; i++) {
    const rest = live.slice(i), ch = live[i];
    if (ch === "$" || ch === "`") step();
    if (ch === "$" && live[i + 1] === "(") {
      const end = closing(live, i);
      if (end < 0) return [{ text: live, open: true }];
      add(live[i + 2] === "(" ? ["1"] : one(output(live.slice(i + 2, end), base)), live.slice(i, end + 1));
      i = end;
    } else if (ch === "`") {
      const end = live.indexOf("`", i + 1);
      if (end < 0) return [{ text: live, open: true }];
      add(one(output(live.slice(i + 1, end), base)), live.slice(i, end + 1));
      i = end;
    } else if (ch === "$") {
      const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\}|([?#!$])|\{[^}]*\}|[@*\d-])/.exec(rest);
      const name = m?.[1] ?? m?.[2];
      add(!m ? ["$"] : m[3] ? ["0"] : name === "PWD" ? one(base) : name ? env.get(name) : undefined, m?.[0] ?? "$");
      i += (m?.[0].length ?? 1) - 1;
    } else add([ch === LITERAL.$ ? "$" : ch === LITERAL["`"] ? "`" : ch], ch);
  }
  return out;
}
