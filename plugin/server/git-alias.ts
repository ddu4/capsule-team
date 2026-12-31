// What a git alias stands for. git uses one only for a word that is none of its own commands.
import { existsSync } from "node:fs";
import { quote } from "./cli.ts";
import type { Part } from "./commands.ts";
import { gitIn } from "./git.ts";

let own: Set<string> | undefined;
const ownCommand = (name: string) => (own ??= new Set(gitIn(".", "--list-cmds=main,others")?.split("\n"))).has(name);

/** A part of `git …` as the command that its alias runs. Undefined if it is no alias, null if that cannot be told. `text`: the whole command. */
export function aliasOf(p: Part, cwd: string, text: string): { text: string; cwd: string } | null | undefined {
  const { sub = "" } = p, plain = p.step.plain;
  if (!sub || ownCommand(sub)) return;
  const at = plain.indexOf(sub), front = plain.slice(0, at), rest = plain.slice(at + 1).map(quote);
  // An earlier part, or this one, can set an alias.
  const inText = /\bGIT_CONFIG\w*=|\bgit\b[^;&|\n]{0,500}?\bconfig\b[^;&|\n]{0,500}?\balias\./i.test(text);
  // A word that is filled in at run time, as in `git "$@"`, names no alias by itself.
  if (p.args[at]?.open && !inText && !front.some((a) => /^(alias\.|--config-env)/i.test(a))) return;
  if (p.adrift || p.args.slice(0, at + 1).some((a) => a.open) || front.some((a) => a.startsWith("--config-env")) || inText
    || p.settings.some((s) => /^(GIT_CONFIG\w*|GIT_DIR|GIT_COMMON_DIR|HOME|XDG_CONFIG_HOME)$/.test(s.name))) return null;
  const given: string[] = [], where: string[] = [];
  front.forEach((a, i) => {
    if (a === "-C") where.push(a, front[i + 1] ?? "");
    else if (a === "-c" && /^(alias\.|include)/i.test(front[i + 1] ?? "")) given.push(a, front[i + 1]);
    else if (a.startsWith("--git-dir")) where.push(a.includes("=") ? a : `${a}=${front[i + 1] ?? ""}`);
  });
  // A folder that an earlier part makes is not there yet.
  const base = existsSync(p.step.base) ? p.step.base : cwd, there = gitIn(base, ...where, "rev-parse", "--git-dir") !== undefined ? where : [];
  const get = (key: string) => gitIn(base, ...there, ...given, "config", "--get", key);
  const value = get(`alias.${sub}`) ?? get(`alias.${sub}.command`);
  if (value === undefined) return;
  if (value.startsWith("!")) return { text: [value.slice(1), ...rest].join(" "), cwd: gitIn(base, ...there, "rev-parse", "--show-toplevel") ?? base };
  return { text: ["git", ...front.map(quote), value, ...rest].join(" "), cwd: base };
}
