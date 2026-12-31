// Which of the files that only the team's own tools change a command reaches without naming them: by cleaning, by
// deleting what find finds, or by unpacking an archive. What an archive holds cannot be seen.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { operands, standsFor, values } from "./cli.ts";
import type { Part } from "./commands.ts";
import { within, type Context } from "./scope.ts";

const REMOVES = /^(rm|rmdir|unlink|shred|trash|truncate|mv)$/;
export const removes = (program: string, plain: readonly string[]) => REMOVES.test(program) || (/^(sed|perl)$/.test(program) && plain.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a)));

const roots = (c: Context) => [...new Set([c.root, c.alias ?? c.root, ...(c.apart ?? [])])];
// Without regard to case, as on the usual disk of a Mac.
const inside = (path: string, folder: string) => within(path.toLowerCase(), folder.toLowerCase());

type Held = { path: string; dir: boolean };
function held(c: Context): Held[] {
  return roots(c).flatMap((root) => {
    const team = join(root, ".team"), run = join(team, "run");
    if (!existsSync(team)) return [];
    const all: Held[] = [{ path: team, dir: true }, ...["team.toml", "team.local.json"].map((n) => ({ path: join(team, n), dir: false }))];
    if (existsSync(run)) all.push({ path: run, dir: true }, ...readdirSync(run, { recursive: true, withFileTypes: true }).map((e) => ({ path: join(e.parentPath, e.name), dir: e.isDirectory() })));
    return all.filter((h) => existsSync(h.path));
  });
}

/** The files of the team that `find` would act on. `recursive`: what it does to a folder takes everything in it along. */
export function found(p: Part, c: Context, recursive: boolean): string[] {
  const plain = p.step.plain, deletes = plain.includes("-delete");
  let at = 0;
  while (/^-[HLPEXdsx]+$|^--$/.test(plain[at] ?? "")) at++;
  const starts: string[] = [];
  while (at < plain.length && !/^(-|!$|\($)/.test(plain[at])) starts.push(plain[at++]);
  const expression = plain.slice(at), either = expression.some((a) => a === "-o" || a === "-or");
  const names: RegExpTester[] = [], paths: RegExpTester[] = [], notNames: RegExpTester[] = [], notPaths: RegExpTester[] = [];
  let min = 0, max = Infinity;
  expression.forEach((a, i) => {
    const not = /^(!|-not)$/.test(expression[i - 1] ?? ""), value = expression[i + 1] ?? "";
    const kind = /^-i?name$/.test(a) ? "name" : /^-i?(path|wholename)$/.test(a) ? "path" : undefined;
    if (kind) {
      const fold = a.startsWith("-i"), match = (text: string) => standsFor(fold ? value.toLowerCase() : value, fold ? text.toLowerCase() : text);
      // What is pruned is not entered, except with -delete, which looks at the depths first.
      const pruned = !deletes && expression[i + 2] === "-prune";
      (kind === "name" ? (not || pruned ? notNames : names) : not || pruned ? notPaths : paths).push(match);
    } else if (a === "-mindepth") min = Number(value);
    else if (a === "-maxdepth") max = Number(value);
  });
  const only = (test: string, value?: string) => !either && expression.some((a, i) => a === test && !/^(!|-not)$/.test(expression[i - 1] ?? "") && (value === undefined || expression[i + 1] === value));
  // Empty things hold nothing, and -delete removes a folder only if it is empty.
  if (only("-empty") || (only("-type", "d") && !recursive)) return [];
  const all = held(c);
  return (starts.length ? starts : ["."]).flatMap((start) => {
    const from = resolve(p.step.base, start);
    return all.filter(({ path, dir }) => {
      if (!inside(path, from) || (dir && !recursive)) return false;
      const rel = relative(from.toLowerCase(), path.toLowerCase()), depth = rel ? rel.split("/").length : 0;
      if (depth < min || depth > max) return false;
      const name = basename(path), written = rel ? `${start.replace(/\/$/, "")}/${path.slice(-rel.length)}` : start;
      // Folders on the way also count for what is left out: a pruned folder takes its files with it.
      const under = written.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
      if (notNames.some((m) => m(name)) || notPaths.some((m) => under.some(m))) return false;
      const named = names.some((m) => m(name)), placed = paths.some((m) => m(written));
      if (either && (names.length || paths.length)) return named || placed;
      return (!names.length || named) && (!paths.length || placed);
    }).map((h) => h.path);
  });
}
type RegExpTester = (text: string) => boolean;

/** `git clean` that removes ignored files, which the team's folder is, or all of them where it is not ignored. */
function cleaned(p: Part, c: Context): string[] {
  const plain = p.step.plain, at = plain.indexOf("clean"), rest = plain.slice(at + 1);
  const has = (letter: string, long: string) => rest.some((a) => a === long || new RegExp(`^-[a-zA-Z]*${letter}`).test(a.replace(/^(-[a-df-zA-Z]*)e.*/, "$1")));
  if (has("n", "--dry-run") || !(has("f", "--force") || has("i", "--interactive"))) return [];
  const excluded = values(rest, "e", "exclude"), paths = operands(rest, /^(-e|--exclude)$|^-[a-df-zA-Z]+e$/).map((w) => w.text);
  if (excluded.some((e) => standsFor(e.replace(/^\/|\/$/g, ""), ".team")) || paths.some((s) => /^:([!^]|\(exclude\))\/?\.team\/?$/.test(s))) return [];
  const given = paths.filter((s) => !s.startsWith(":"));
  if (!given.length && !has("d", "-d")) return [];
  const folder = values(plain.slice(0, at), "C").reduce((base, to) => resolve(base, to), p.step.base);
  const all = has("x", "-x") || has("X", "-X") || roots(c).some((root) => !ignoresTeam(root));
  if (!all) return [];
  const from = given.length ? given.map((s) => resolve(folder, s)) : [folder];
  return held(c).filter((h) => !h.dir && from.some((f) => inside(h.path, f))).map((h) => h.path);
}
function ignoresTeam(root: string): boolean {
  if (!existsSync(join(root, ".git", "info"))) return true;
  return [join(root, ".git", "info", "exclude"), join(root, ".gitignore")].some((f) => existsSync(f) && /^\/?\.team\/?\s*$/m.test(readFileSync(f, "utf8")));
}

/** Where an archive is unpacked into, or out of it by name. */
function unpacked(p: Part, c: Context): string[] {
  const { program, step: { plain, base } } = p, unzip = program === "unzip";
  if (unzip ? plain.some((a) => /^-[a-zA-Z]*[ltpZvz]/.test(a)) : !plain.some((a, i) => /^--(extract|get)$/.test(a) || (/^-?[a-zA-Z]*x/.test(a) && !a.startsWith("--") && (a.startsWith("-") || !i))) || plain.some((a) => /^--to-stdout$|^-?[a-zA-Z]*O/.test(a))) return [];
  const into = (unzip ? values(plain, "d") : values(plain, "C", "directory")).reduce((from, to) => resolve(from, to), base);
  const words = operands(plain, unzip ? /^-[dPx]$/ : /^(-?[a-zA-Z]*[fC]|--file|--directory|--exclude)$/).map((w) => w.text);
  // The first word of unzip is the archive, and so is the first of tar where its letters carry no dash.
  const members = unzip ? words.slice(1) : plain[0]?.startsWith("-") ? words : words.slice(2);
  const team = roots(c).some((root) => inside(into, join(root, ".team", "run")) || into.toLowerCase() === join(root, ".team").toLowerCase());
  return [...(team ? [join(into, "team.local.json")] : []), ...members.map((m) => resolve(into, m.replace(/\*.*$/, "x")))];
}

export function reachedFiles(p: Part, c: Context): string[] {
  if (p.program === "find") {
    const plain = p.step.plain, at = plain.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a)), run = at >= 0 && removes(plain[at + 1]?.split("/").at(-1) ?? "", plain.slice(at + 1));
    return plain.includes("-delete") || run ? found(p, c, run && plain.slice(at + 1).some((a) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(a))) : [];
  }
  if (p.program === "git") return p.sub === "clean" ? cleaned(p, c) : [];
  return /^(tar|gtar|bsdtar|unzip)$/.test(p.program) ? unpacked(p, c) : [];
}
