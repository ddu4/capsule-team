// What the user can allow a team for good: one narrow thing each, said in a line and checked against the disk before every use.
// `narrow` names that thing for one part of a command. Whatever it does not fully understand has no name, and then the user is asked each time.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gitIn } from "./git.ts";
import { shortPath, within } from "./scope.ts";
import { onTarget } from "./targets.ts";

/** `key` changes with whatever decides what the command reaches, such as the remote's address. `files` hold that. */
export type Grant = { key: string; text: string; files: string[]; /** It also depends on the variables that the command sets. */ bare?: boolean };
type Start = { program: string; args: readonly { text: string; open: boolean }[]; base: string; root: string; /** It reads a script that the command line does not show. */ stdin?: boolean };

/** Commands that may change what a later part reaches, or hide it. */
const UNSURE = /\bremote\s+(add|set-|rename|rm|remove|update)|\bgit\b[^;|&\n]{0,1000}\s(config|submodule|init|clone)\b|\.git\/|\bgit\b[^;|&\n]{0,1000}\s-c[\s=]|\b(GIT|GH|GITHUB|NPM|XDG)_\w*=|\b[nN][pP][mM]_[cC][oO][nN][fF][iI][gG]|\bHOME=|\b(xargs|parallel|eval|alias|function)\b|-exec|\(\)\s*\{|\bnpm\s+(config|pkg|init|set)\b/;
/** The command sets variables, or loads some, that a script may read. */
export const setsVariables = (text: string) => /(^|[;&|(\n]|\b(?:export|declare|typeset|env|set\s+-a))\s*(?:[A-Za-z_]\w*\+?=)|\b(?:source|export|direnv|set\s+-a)\b|(^|[;&|\n])\s*\.\s/.test(text);
export const unsure = (text: string) => UNSURE.test(text) || /\b(cd|pushd|popd)\b/.test(text.replace(/^\s*cd\s+("[^"$`]+"|'[^']+'|[^\s;|&$`()'"-][^\s;|&$`()'"]*)\s*&&/, ""));

const shown = (address: string) => (/^[/~.]/.test(address) ? shortPath(address) : address.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]*@/, "").replace(/^([^/:]+):(?!\d+\/)/, "$1/").replace(/\/+$/, "").replace(/\.git$/, ""));
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const json = (file: string) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return; } };
const place = (root: string, dir: string) => (relative(root, dir) ? ` in ${relative(root, dir)}` : "");

export function narrow({ program, args: all, base: from, root, stdin }: Start): Grant | undefined {
  let base = from;
  // Where the output goes is judged on its own.
  const args = all.filter((a, i) => !/^(\d*|&)[<>]{1,2}[|&]?/.test(a.text) && !/^(\d*|&)[<>]{1,2}[|&]?$/.test(all[i - 1]?.text ?? ""));
  if (program === "gh") return onGitHub(args, base, root);
  if (/^(ssh|kubectl|oc|az|gcloud|psql|mysql|redis-cli)$/.test(program)) return onTarget(program, args, !!stdin);
  if (args.some((a) => a.open || !/^[\w@:./=,-]+$/.test(a.text))) return;
  let words = args.map((a) => a.text);
  if (program === "git") {
    if (words[0] === "-C" && words[1]) { base = resolve(base, words[1]); words = words.slice(2); }
    return words[0] === "push" ? push(words.slice(1), base, root) : undefined;
  }
  if (/^(npm|pnpm)$/.test(program) && words[0] === "publish") return publish(program, words.slice(1), base, root);
  return target(program, words, base, root);
}

function repoAt(base: string, root: string) {
  const top = gitIn(base, "rev-parse", "--show-toplevel"), dir = gitIn(base, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!top || !dir || !within(top, root)) return;
  const settings = (gitIn(base, "config", "--get-regexp", "^(remote|branch)\\.") ?? "").split("\n").filter(Boolean).map((l) => { const at = l.indexOf(" "); return at < 0 ? { name: l, value: "true" } : { name: l.slice(0, at), value: l.slice(at + 1) }; });
  return { top, file: join(dir, "config"), settings, of: (name: string) => settings.filter((s) => s.name === name).map((s) => s.value) };
}

/** Not a forced push, nothing that deletes a branch or tag, and only to a remote that git knows by name. */
function push(words: readonly string[], base: string, root: string): Grant | undefined {
  if (words.some((w) => w.startsWith("-") && !/^(-u|--set-upstream|-q|--quiet|-v|--verbose|--(no-)?progress|--porcelain|--tags|--follow-tags|-n|--dry-run|--atomic)$/.test(w))) return;
  const [given, ...refs] = words.filter((w) => !w.startsWith("-")), repo = repoAt(base, root);
  if (!repo || refs.some((r) => !/^[\w./@-]+(:[\w./@-]+)?$/.test(r))) return;
  // Without a remote, git takes the one of the branch. A command can change the branch first, so all branches have to agree.
  const names = given ? [given] : [...new Set(repo.settings.filter((s) => /^remote\.pushdefault$|^branch\..*\.(remote|pushremote)$/.test(s.name)).map((s) => s.value))];
  if (names.length > 1) return;
  const name = names[0] ?? "origin", of = (key: string) => repo.of(`remote.${name}.${key}`);
  if (!of("url").length || of("mirror").some((v) => v !== "false") || of("receivepack").length || (!refs.length && of("push").some((r) => /^[+:]|:$/.test(r)))) return;
  const addresses = gitIn(base, "remote", "get-url", "--push", "--all", name)?.split("\n") ?? [];
  if (addresses.length !== 1) return;
  // An address can hold a password.
  const address = addresses[0].replace(/^([a-z+]+:\/\/)[^@/]*@/i, "$1");
  return { key: JSON.stringify(["push", relative(root, repo.top), name, address]), text: `pushing to ${name} (${shown(address)})${relative(root, repo.top) ? ` from ${relative(root, repo.top)}` : ""}`, files: [repo.file] };
}

function publish(program: string, words: readonly string[], base: string, root: string): Grant | undefined {
  const rest = words.filter((w, i) => !/^--(access|tag|otp)(=|$)|^--(provenance|dry-run|no-git-checks)$/.test(w) && !/^--(access|tag|otp)$/.test(words[i - 1] ?? ""));
  const file = join(base, "package.json"), pkg = json(file);
  if (rest.length || typeof pkg?.name !== "string" || !within(base, root)) return;
  const scope = /^(@[^/]+)\//.exec(pkg.name)?.[1], rcs = [join(base, ".npmrc"), join(root, ".npmrc"), join(homedir(), ".npmrc")];
  const lines = rcs.filter((f) => existsSync(f)).flatMap((f) => readFileSync(f, "utf8").split("\n"));
  const set = (key: string) => pkg.publishConfig?.[key] ?? lines.find((l) => l.replace(/\s*=.*/s, "").trim() === key)?.replace(/^[^=]*=\s*/, "").trim();
  const registry = String((scope && set(`${scope}:registry`)) ?? set("registry") ?? "https://registry.npmjs.org/");
  if (/\$/.test(registry)) return;
  return { key: JSON.stringify(["publish", program, pkg.name, registry]), text: `publishing the package ${pkg.name} to ${shown(registry)}`, files: [file, ...rcs] };
}

const DEPLOYS = /(^|[^a-z])(deploy|releas\w*|publish|ship|prod|production|promote|push|upload)/i, UNDOES = /destroy|teardown|delete|remove|rollback|drop|reset|wipe/i;
/** The files that each runner reads, in its own order. */
const FILES: Record<string, string[]> = { make: ["Makefile", "makefile"], gmake: ["GNUmakefile", "makefile", "Makefile"], just: ["justfile", ".justfile", "Justfile"], task: ["Taskfile.yml", "taskfile.yml", "Taskfile.yaml", "taskfile.yaml"], rake: ["rakefile", "Rakefile", "rakefile.rb", "Rakefile.rb"] };
FILES.make.unshift("GNUmakefile");
const CODE = /\.(sh|bash|zsh|[cm]?[jt]sx?|py|rb|pl|mk|just)$/;
/**
 * A script with everything in the workspace that it calls, as far as names show it: other scripts of the package, and files. Undefined if that has no end.
 * With `partial`, what could be read is given all the same, and `partial.missed` says that something was not.
 */
export function reach(start: string, base: string, root: string, scripts: Record<string, unknown> = {}, partial?: { missed?: true }): { text: string; files: string[] } | undefined {
  const texts = new Map<string, string>(), files = new Set<string>(), queue: [name: string, text: string, dir: string][] = [["", start, base]];
  for (let next; (next = queue.shift());) {
    const [name, text, dir] = next;
    if (texts.has(name)) continue;
    if (texts.size > 60) {
      if (!partial) return;
      partial.missed = true;
      for (const [left, read] of [next, ...queue]) texts.set(left, read);
      break;
    }
    texts.set(name, text);
    for (const word of new Set(text.split(/[\s"'`();,&|<>=]+/).filter(Boolean))) {
      if (name === "" || name.startsWith("script ")) for (const script of [`pre${word}`, word, `post${word}`]) if (typeof scripts[script] === "string") queue.push([`script ${script}`, scripts[script] as string, base]);
      for (const file of new Set([resolve(dir, word), resolve(base, word), ...(/^\.{1,2}\//.test(word) && !CODE.test(word) ? [".js", ".ts", ".mjs"].map((x) => resolve(dir, word + x)) : [])])) {
        if (!within(file, root) || !(CODE.test(file) || /^\.{0,2}\//.test(word)) || texts.has(file)) continue;
        try {
          const stat = statSync(file, { throwIfNoEntry: false });
          if (!stat?.isFile()) continue;
          if (stat.size > 1e6) {
            // Compared by its size and time only.
            if (partial) { partial.missed = true; texts.set(file, `${stat.size} ${stat.mtimeMs}`); }
            continue;
          }
          files.add(file);
          queue.push([file, readFileSync(file, "utf8"), dirname(file)]);
        } catch (e) {
          if (!partial) throw e;
          // A word that is too long or goes through a file is no name of one.
          if (!/^(ENOTDIR|ENAMETOOLONG)$/.test((e as NodeJS.ErrnoException).code ?? "")) partial.missed = true;
        }
      }
    }
  }
  return { text: [...texts].sort(([a], [b]) => (a < b ? -1 : 1)).flat().join("\0"), files: [...files] };
}

/** A deploy script by name, as long as what the name stands for stays the same. */
function target(program: string, words: readonly string[], base: string, root: string): Grant | undefined {
  const script = /^(npm|pnpm|yarn|bun)$/.test(program) && /^run(-script)?$/.test(words[0] ?? "") ? words[1] : undefined, line = [program, ...words].join(" ");
  if (!within(base, root) || UNDOES.test(line)) return;
  if (script) {
    const file = join(base, "package.json"), scripts = json(file)?.scripts ?? {}, does = [`pre${script}`, script, `post${script}`].map((n) => scripts[n] ?? "").filter(Boolean).join(" && ");
    const all = DEPLOYS.test(script) && typeof scripts[script] === "string" ? reach(does, base, root, scripts) : undefined;
    if (!all || UNDOES.test(does)) return;
    return { key: JSON.stringify(["target", relative(root, base), line, hash(all.text)]), text: `running "${line}"${place(root, base)} (${does.length > 80 ? `${does.slice(0, 79)}…` : does}), as long as it and the scripts it calls stay the same`, files: [file, ...all.files], bare: true };
  }
  if (words.length !== 1 || !DEPLOYS.test(words[0])) return;
  const file = FILES[program]?.map((f) => join(base, f)).find((f) => existsSync(f)), all = file && reach(readFileSync(file, "utf8"), base, root);
  return file && all ? { key: JSON.stringify(["target", relative(root, base), line, hash(all.text)]), text: `running "${line}"${place(root, base)}, as long as its ${relative(base, file)} and the scripts it calls stay the same`, files: [file, ...all.files], bare: true } : undefined;
}

const slug = (address: string) => /^(?:[a-z+]+:\/\/)?(?:[^@/]*@)?(?:([\w-]+(?:\.[\w-]+)+)[/:])?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(address)?.slice(1).map((x, i) => (x ?? (i ? "" : "github.com")).toLowerCase()).join("/");
/** The same kind of change to one repo on GitHub, such as opening pull requests. */
function onGitHub(args: Start["args"], base: string, root: string): Grant | undefined {
  const words = args.map((a) => a.text), [group, verb] = words, free = /^(--(body|title|notes)|-[btn])$/;
  if (!/^(pr|issue|release|workflow|run|label)$/.test(group ?? "") || !/^[a-z-]+$/.test(verb ?? "") || /delete|remove|transfer|lock|disable|cancel|clone/.test(verb)) return;
  if (args.some((a, i) => (a.open || /^https?:\/\/\S+$/.test(a.text)) && !free.test(words[i - 1] ?? "") && !/^--(body|title|notes)=/.test(a.text))) return;
  if (/^(merge|close)$/.test(verb) && words.some((w) => /^(-\w*d|--delete-branch|--admin)/.test(w))) return;
  const at = words.findIndex((w) => /^(-R|--repo(=|$))/.test(w)), given = at < 0 ? undefined : words[at].replace(/^(-R|--repo)=?/, "") || words[at + 1] || "?";
  const repo = given === undefined ? repoAt(base, root) : undefined, chosen = repo?.settings.find((s) => /^remote\..*\.gh-resolved$/.test(s.name));
  const urls = chosen ? (chosen.value === "base" ? repo!.of(chosen.name.replace(/gh-resolved$/, "url")) : [chosen.value]) : repo?.settings.filter((s) => /^remote\..*\.url$/.test(s.name)).map((s) => s.value);
  const found = [...new Set((given !== undefined ? [given] : urls ?? []).map(slug))];
  return found.length === 1 && found[0] ? { key: JSON.stringify(["gh", group, verb, found[0]]), text: `"gh ${group} ${verb}" in ${found[0]}`, files: repo ? [repo.file] : [] } : undefined;
}
