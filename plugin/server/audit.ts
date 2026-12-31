// What is worth a look after it was approved: not dangerous enough to stop, but a person would want to know. Everything else is only in the log.
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { once } from "./bound.ts";
import { isLoopback, WEB, webRequest } from "./cli.ts";
import { follow, isTemp, scriptOf, type Part } from "./commands.ts";
import { gitIn } from "./git.ts";
import { GIT_READ, INSTALLERS, READERS, RUNTIMES, SHELLS, SYSTEM, WRITERS } from "./programs.ts";
import { readsFar } from "./reach.ts";
import { ofOthers, shortPath, within, type Context } from "./scope.ts";

const INSTALLS = /^((npm|pnpm|yarn|bun) (install|i|ci|add|update|up|upgrade|dlx|x|exec)|pip3? (install|download)|(cargo|gem|composer|bundle|dotnet|deno|mix) (install|add|update|require)|go (get|install)|(uv|poetry) (add|sync|pip|tool|install|update))$/;
const LOOKS = /^(-[lgp]|--(list|help|version)|read|list|print|status|help|info|search|show|outdated|--prefix)$/;
const flag = (plain: readonly string[], letters: RegExp, words: RegExp) => plain.some((a) => (/^-[a-zA-Z]+$/.test(a) ? letters.test(a) : words.test(a)));

/** Why a command is worth a look: one reason for each kind of thing. `changed` holds the places that it visibly changes. */
export function worthIn(text: string, c: Context, changed: readonly string[], depth = 0): string[] {
  const found = new Set<string>();
  if (/\b(curl|wget)\b[^;&\n]{0,1000}\|\s*(sudo\s+)?(ba|z)?sh\b/.test(text)) found.add("runs a script that it downloads");
  follow(text, c, (p) => { for (const why of [installs(p), system(p), discards(p, c), folder(p, c), elsewhere(p), unknown(p), login(p), reaches(p, c)]) if (why) found.add(why); if (depth < 2) for (const x of nested(p)) for (const why of worthIn(x, c, [], depth + 1)) found.add(why); });
  const others = ofOthers(c, changed);
  return others ? [...found, others] : [...found];
}

function nested({ program, step: { plain } }: Part): string[] {
  const at = SHELLS.has(program) ? plain.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a)) : -1;
  return at >= 0 ? [plain[at + 1] ?? ""] : program === "eval" ? [plain.join(" ")] : [];
}

function installs({ program, step: { plain, base } }: Part) {
  const words = plain.filter((a) => !a.startsWith("-")), tool = program === "npx" || program === "bunx" ? words[0] : /^(exec|x|dlx)$/.test(words[0] ?? "") ? words[1] : undefined;
  // A tool that the project has already is only started.
  for (let dir = base; tool; dir = dirname(dir)) { if (existsSync(join(dir, "node_modules/.bin", tool))) return; if (dir === dirname(dir)) break; }
  const line = /^python/.test(program) && plain[0] === "-m" && plain[1] === "pip" ? `pip ${plain[2]}` : `${program} ${words[0] ?? ""}`.trim();
  if (INSTALLS.test(line) || line === "yarn") return `installs packages (${line})`;
  return INSTALLERS.has(program) && plain.length && !plain.some((a) => LOOKS.test(a)) ? `installs or downloads programs (${line})` : undefined;
}

const system = ({ program, step: { plain } }: Part) => (SYSTEM.has(program) && !(plain[0] && LOOKS.test(plain[0])) ? (/^(sudo|su|doas)$/.test(program) ? `runs with the rights of another user (${program})` : `changes system settings (${program})`) : undefined);

function discards({ sub, step: { plain, base } }: Part, c: Context) {
  if (sub === undefined || (!within(base, c.root) && isTemp(base))) return;
  const rest = plain.slice(plain.indexOf(sub) + 1), line = `git ${[sub, ...rest].slice(0, 3).join(" ")}`;
  const lost = sub === "reset" ? rest.some((a) => /^--(hard|merge|keep)$/.test(a)) : sub === "clean" ? !flag(rest, /n/, /^--dry-run$/) : sub === "checkout" ? rest.includes("--") || rest.includes(".") || flag(rest, /f/, /^--force$/)
    : sub === "restore" ? !flag(rest, /S/, /^--staged$/) || flag(rest, /W/, /^--worktree$/) : sub === "stash" ? /^(drop|clear)$/.test(rest[0] ?? "") : sub === "branch" || sub === "tag" ? flag(rest, /[dD]/, /^--delete$/)
    : sub === "worktree" ? rest[0] === "remove" && rest.slice(1).some((a) => !a.startsWith("-") && !isTemp(a) && existsSync(resolve(base, a))) : sub === "reflog" ? rest[0] === "expire" : /^filter-(branch|repo)$/.test(sub) || (sub === "update-ref" && rest.includes("-d"));
  return lost ? `throws work away in git (${line})` : undefined;
}

/** Whole folders of the workspace, unless git ignores them: those are build output and the like. */
function folder({ program, step: { plain, base }, prints }: Part, c: Context) {
  const removes = program === "rm" && flag(plain, /[rR]/, /^--recursive$/), finds = program === "find" && (plain.includes("-delete") || /-exec(dir)? (\S*\/)?rm /.test(plain.join(" ")));
  if (prints || (!removes && !finds)) return;
  const at = plain.findIndex((a) => /^[-(!]/.test(a)), roots = finds ? plain.slice(0, at < 0 ? 1 : Math.max(at, 0)) : plain.filter((a) => !a.startsWith("-"));
  const place = (r: string) => resolve(base, r.replace(/\/?[^/]*[*?[].*$/, "") || "."), here = (roots.length ? roots : ["."]).filter((r) => { const path = place(r); return within(path, c.root) && !!statSync(path, { throwIfNoEntry: false })?.isDirectory(); });
  const paths = [...new Set(here.map(place))].filter((path) => path !== c.root).slice(0, 200), ignored = paths.length ? once(paths.join("\0"), () => gitIn(c.root, "-c", "core.quotePath=false", "check-ignore", ...paths))?.split("\n") ?? [] : [];
  const gone = here.filter((r) => !ignored.includes(place(r)));
  return gone.length ? `deletes ${finds ? "files by pattern in" : "the folder"} ${gone.slice(0, 3).join(", ")}${gone.length > 3 ? ` and ${gone.length - 3} more` : ""}` : undefined;
}

function elsewhere(p: Part) {
  const { program, sub, step: { plain } } = p;
  if (p.from) return `runs ${shortPath(p.from)}, a program outside the workspace`;
  const file = (RUNTIMES.has(program) && p.source === undefined) || SHELLS.has(program) || /^(source|\.)$/.test(program) ? scriptOf(plain) : undefined, out = file && !file.startsWith("/dev/") ? p.outside(file) : undefined;
  if (out) return `runs ${shortPath(out)}, a program outside the workspace`;
  // Inline code shows what it does, and the stop list has read it.
  return p.strayed && program && p.source === undefined && !READERS.has(program) && !WRITERS.has(program) && !(sub !== undefined && GIT_READ.has(sub)) && !/^(for|while|if|then|do|done|fi|cd)$/.test(program) ? `runs ${program} in ${shortPath(p.strayed)}, outside the workspace` : undefined;
}

function login({ program, step: { plain } }: Part) {
  const { logins, urls } = WEB.test(program) ? webRequest(program, plain) : { logins: [], urls: [] }, to = logins.length ? urls.find((u) => !isLoopback(u)) : undefined;
  return to && `sends a login to ${to.replace(/^\w+:\/\//, "").replace(/^[^@/]*@/, "").split("/")[0]}`;
}

/** A place that starts with something the command does not show, such as `$X/y`. */
const HIDDEN = /^[$`]/;
function unknown({ program, args, openTargets, adrift, targets, step: { plain } }: Part) {
  if (HIDDEN.test(program)) return `starts a program that only the shell knows (${program})`;
  const removes = /^(rm|rmdir|unlink|shred)$/.test(program), inPlace = program === "sed" && plain.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a));
  const written = removes || inPlace ? args : /^(cp|mv|ln)$/.test(program) ? args.slice(-1) : WRITERS.has(program) ? args : [];
  const place = openTargets.find((t) => HIDDEN.test(t)) ?? written.find((a) => a.open && !a.data && HIDDEN.test(a.texts[0]))?.texts[0] ?? (adrift && HIDDEN.test(adrift) && (targets.some((t) => !/^[/~]/.test(t)) || written.length) ? adrift : undefined);
  return place && `${removes ? "deletes" : "changes"} a place that only the shell knows (${place})`;
}

function reaches(p: Part, c: Context) {
  const what = readsFar(p, c);
  return what && `reaches another system (${what})`;
}
