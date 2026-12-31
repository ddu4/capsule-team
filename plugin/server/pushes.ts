// What a push would do: whether it destroys or publishes a tag, whether it sends workflows, whether it stays in the workspace,
// and what would go out, to compare with what was seen when somebody was asked.
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { once } from "./bound.ts";
import type { Part } from "./commands.ts";
import { mentionsProduction, productionBranch } from "./danger.ts";
import { gitIn } from "./git.ts";
import { within } from "./scope.ts";
import { unsure } from "./standing.ts";

/** Commands that move branches or make commits before a later push sends them. */
const MOVES = /\bgit\b[^;&|\n]{0,500}?\s(commit|merge|rebase|cherry-pick|am|apply|reset|checkout|switch|pull|stash|revert)\b/;
const DESTROYS = /^(-[a-zA-Z46]*[fd][a-zA-Z46]*|--force(-with-lease|-if-includes)?(=.*)?|--delete|--mirror|--prune)$/;

/** In what a push would send where there are too many new files to read them: the rest is still compared. */
export const NOT_ALL_READ = "capsule: not every new file read";

/**
 * `root`: the workspace. `user`: it is one of the dangers. `production`: a target branch or remote is production itself.
 * `unaimed`: where it goes could not be worked out.
 */
export function pushed(p: Part, text: string, root: string): { user: boolean; local?: boolean; sends?: string; production?: boolean; unaimed?: true } {
  const { sub = "" } = p, plain = p.step.plain;
  // Mail and the other ways git has to send are not looked into.
  if (/^(send-email|imap-send|subtree|lfs|svn|p4)$/.test(sub)) return { user: false, unaimed: true };

  const at = plain.indexOf(sub), front = plain.slice(0, at), folders = front.flatMap((a, i) => (a === "-C" ? [plain[i + 1] ?? ""] : []));
  const rest = plain.slice(at + 1), flags: string[] = [], words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--") { words.push(...rest.slice(i + 1)); break; }
    else if (/^(-o|--push-option|--receive-pack|--exec)$/.test(rest[i])) flags.push(rest[i++]);
    else if (rest[i].startsWith("--repo=")) words.unshift(rest[i].slice(7));
    else if (rest[i].startsWith("-") && rest[i] !== "-") flags.push(rest[i]);
    else words.push(rest[i]);
  }
  const forced = flags.some((f) => DESTROYS.test(f)) || words.slice(1).some((r) => /^[+:]/.test(r));

  const unreadable = !!p.adrift || p.args.some((a) => a.open && folders.includes(a.texts[0])) || front.some((a) => /^--(git-dir|work-tree)/.test(a)) || p.settings.some((s) => /^GIT_(DIR|WORK_TREE|COMMON_DIR)$/.test(s.name));
  const git = (...args: string[]) => once(`git ${p.step.base} ${JSON.stringify([folders, args])}`, () => gitIn(p.step.base, ...folders.flatMap((f) => ["-C", f]), ...args));
  /** A remote by its name; an address names a repository, not production. */
  const aimed = (to: string, branches: readonly string[]) => (!/[/:]/.test(to) && mentionsProduction(to)) || branches.some(productionBranch);
  const targets = words.slice(1).map((r) => r.replace(/^\+/, "").split(":").at(-1)!);
  if (unreadable || git("rev-parse", "--git-dir") === undefined) return { user: forced, production: aimed(words[0] ?? "", targets), unaimed: true };

  const current = git("symbolic-ref", "--quiet", "--short", "HEAD"), config = (name: string) => git("config", "--get", name);
  const [remote = (current && (config(`branch.${current}.pushRemote`) ?? config("remote.pushDefault") ?? config(`branch.${current}.remote`))) || "origin", ...refs] = words;
  // Without a written target the branch in hand is it, also one that the chain switches to first.
  if (!targets.length || targets.some((t) => t === "HEAD" || /[$`]/.test(t))) {
    targets.push(current ?? "", ...(/^(upstream|tracking)$/.test(config("push.default") ?? "") ? [config(`branch.${current}.merge`) ?? ""] : []));
    for (const e of p.earlier) if (e.program === "git" && e.plain.some((w) => /^(checkout|switch)$/.test(w))) targets.push(...e.plain);
  }
  const production = aimed(remote, targets);
  const every = flags.some((f) => /^--(all|branches|mirror)$/.test(f)), allTags = flags.some((f) => /^--(tags|follow-tags)$/.test(f)) || refs.includes("tag");
  // A name that only the shell knows, many branches at once, no branch in hand, or targets that the settings give.
  const unaimed = every || words.some((w) => /[$`*]/.test(w)) || (!current && (!refs.length || targets.includes(""))) || (!refs.length && (!!config(`remote.${remote}.push`) || config("push.default") === "matching"));
  // A tag is what a release is made of.
  const tags = allTags || config("push.followtags") === "true" || refs.some((r) => {
    const name = r.replace(/^\+/, "").split(":").at(-1)!;
    return name.startsWith("refs/tags/") || (!/[$`*]/.test(name) && git("rev-parse", "--verify", "--quiet", `refs/tags/${name}`) !== undefined);
  });
  const known = git("remote")?.split("\n").includes(remote);

  // A workflow runs from the pushed commit, with the repository's secrets.
  const moved = MOVES.test(text), sources = refs.map((r) => r.replace(/^\+/, "").split(":")[0]).filter(Boolean);
  const named = moved || sources.some((s) => /[$`*]/.test(s)) ? [...new Set(text.split(/[\s"';&|()]+/))].filter((w) => /^[\w][\w./-]*$/.test(w)).slice(0, 40).filter((w) => git("rev-parse", "--verify", "--quiet", `${w}^{commit}`) !== undefined) : [];
  const from = [...new Set([...sources.filter((s) => !/[$`*]/.test(s)), ...named, ...(!refs.length || moved || sources.length < refs.length ? ["HEAD"] : [])])];
  if (every || allTags) from.push("--branches", ...(allTags ? ["--tags"] : []));
  const sent = from.length ? git("log", "--format=", "--name-only", "--no-renames", "-m", ...from, "--not", known ? `--remotes=${remote}` : "--remotes", "--") : "";
  const waiting = /\bgit\b[^;&|\n]{0,500}?\scommit\b/.test(text) ? git("status", "--porcelain", "--untracked-files=all", "--", ":/.github") : "";
  const workflows = /\.github\b/i.test(text) || !!waiting || !!sent?.split("\n").some((l) => /^\.github\//i.test(l));

  const local = !unsure(text) && !/hooks/i.test(text) && (words.length > 0 || !moved) && staysHere(remote, known === true);
  // Where it goes and which commits; for a chain that commits first, also what it can take in.
  const sends = JSON.stringify([git("remote", "get-url", "--push", "--all", remote) ?? remote, git("rev-parse", ...from), sent, ...(moved ? pending() : [])]);
  return { user: forced || tags || workflows, local, sends, production, ...(unaimed ? { unaimed: true as const } : {}) };

  /** What is staged, and the changes of the files that the chain names. All changes where it may take in any. */
  function pending(): (string | undefined)[] {
    const staged = git("diff", "--cached"), named: string[] = [];
    let any = false, forced = false;
    /** The contents of the new files, which neither the status nor the diff shows. */
    const fresh = (paths: string[]) => {
      const files = (git("ls-files", "--others", "-z", ...(forced ? [] : ["--exclude-standard"]), "--", ...paths) ?? "").split("\0").filter(Boolean);
      // Of too many, or of one that git cannot read, it cannot be told.
      return files.length ? (files.length <= 500 && git("hash-object", "--", ...files)) || `${NOT_ALL_READ} ${files.join("\0")}` : "";
    };
    for (const { program, plain: words } of p.earlier) {
      if (program !== "git") continue;
      const at = words.findIndex((w, i) => !w.startsWith("-") && !/(^|\/)git$/.test(w) && !/^(-C|-c)$/.test(words[i - 1] ?? "")), verb = words[at] ?? "", rest = words.slice(at + 1);
      const operands = rest.filter((w, i) => !w.startsWith("-") && !(verb === "commit" && /^(-[a-zA-Z]*[mFCc]|--(message|file|author|date|trailer))$/.test(rest[i - 1] ?? "")));
      // These take in what lies there.
      if (/^(stash|apply|am|reset|update-index|restore)$/.test(verb) || (/^(checkout|switch)$/.test(verb) && (rest.includes("--") || operands.length > 1))) any = true;
      else if (verb === "add" || verb === "rm" || verb === "mv" || verb === "commit") {
        const flags = verb === "commit" ? /^(-[a-zA-Z]*a[a-zA-Z]*|--all|--include|--only|-i|-o|-p|--patch|--interactive)$/ : /^(-[a-zA-Z]*[Aupie][a-zA-Z]*|--all|--update|--patch|--interactive|--edit|--pathspec-from-file.*)$/;
        if (verb === "add") forced ||= rest.some((w) => /^(-[a-zA-Z]*f[a-zA-Z]*|--force)$/.test(w));
        if (rest.some((w, i) => flags.test(w) && !(verb === "commit" && /^-[a-zA-Z]*m.*\s/.test(w)) && !/^(-m|--message)$/.test(rest[i - 1] ?? "")) || operands.some((w) => w === "." || w.startsWith(":") || /[$`*?[]/.test(w))) any = true;
        else named.push(...operands);
      }
    }
    if (any) return [staged, git("status", "--porcelain", "--untracked-files=all"), git("diff", "HEAD"), fresh([":/"])];
    return [staged, ...(named.length ? [git("status", "--porcelain", "--untracked-files=all", "--", ...named), git("diff", "HEAD", "--", ...named), fresh(named)] : [])];
  }

  /** Every address the push goes to is certainly a folder inside the workspace, so nothing is sent anywhere. */
  function staysHere(to: string, named: boolean): boolean {
    let addresses: string[];
    if (named) addresses = (git("remote", "get-url", "--push", "--all", to) ?? "").split("\n").filter(Boolean);
    else {
      // git may rewrite a written address by its settings.
      const rewrites = (git("config", "--get-regexp", "^url\\..*\\.(push)?insteadof$") ?? "").split("\n").filter(Boolean);
      addresses = rewrites.some((l) => to.startsWith(l.slice(l.indexOf(" ") + 1))) ? [] : [to];
    }
    // Joined as written: `path.resolve` would drop `link/..`, where the system follows the link first.
    const join = (base: string, path: string) => (isAbsolute(path) ? path : `${base}/${path}`);
    const top = git("rev-parse", "--show-toplevel"), from = folders.reduce(join, p.step.base);
    return !!top && addresses.length > 0 && addresses.every((address) => {
      const path = address.replace(/^file:\/\//, "");
      // git decodes `%` in a file: address.
      if (!path || /^~|[:$`*?[{\\]/.test(path) || (path !== address && path.includes("%"))) return false;
      // git reads a relative address from the top of the worktree.
      return [join(top, path), ...(named ? [] : [join(from, path)])].every(quiet);
    });
  }

  /** A repository inside the workspace that runs nothing of its own when it receives. */
  function quiet(path: string): boolean {
    try {
      const at = realpathSync.native(path), dotGit = lstatSync(`${at}/.git`, { throwIfNoEntry: false });
      if (dotGit && !dotGit.isDirectory()) return false;
      const dir = dotGit ? `${at}/.git` : at;
      return within(dir, realpathSync.native(root)) && existsSync(`${dir}/HEAD`) && gitIn(dir, "config", "--get", "core.hooksPath") === undefined
        && (!existsSync(`${dir}/hooks`) || readdirSync(`${dir}/hooks`).every((f) => f.endsWith(".sample")));
    } catch {
      return false;
    }
  }
}
