// What git itself says about an assignment. Every seat commits to one checkout with the user's name, so the author does not tell them apart.
// The plugin gives each member its own GIT_REFLOG_ACTION, and git then notes in the local reflog who made a commit. The commit itself stays as it is.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const UNKNOWN = "unknown";
export const reflogEnv = (member: string) => ({ GIT_REFLOG_ACTION: `capsule:${member}` });
const SHOWN = 8;
/** How many reflog entries `commitsSince` reads at most. */
export const SCAN = { entries: 20_000 };
/** Oldest first; of many, the newest. */
const shortList = (shas: string[]) => shas.slice(-SHOWN).map((s) => s.slice(0, 7)).join(" ") + (shas.length > SHOWN ? ` and ${shas.length - SHOWN} older` : "");

export function gitIn(root: string, ...args: string[]): string | undefined {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
  return r.status === 0 ? r.stdout.trim() : undefined;
}
export const headOf = (root: string) => gitIn(root, "rev-parse", "--short", "--verify", "HEAD");
/** The `base` of an assignment sent on a branch that has no commit yet: every commit made later counts. Distinct from an absent base, which is a checkout that is no git repository. */
export const UNBORN = "unborn";
export const baseOf = (root: string) => headOf(root) ?? (gitIn(root, "rev-parse", "--git-dir") !== undefined ? UNBORN : undefined);
const since = (root: string, base: string) => base === UNBORN && !headOf(root) ? "" : gitIn(root, "rev-list", "--reverse", base === UNBORN ? "HEAD" : `${base}..HEAD`);

/** The files the commits changed. Empty if git cannot say. */
export const filesOf = (root: string, commits: readonly string[]) => (commits.length ? (gitIn(root, "-c", "core.quotePath=false", "show", "--name-only", "--format=", ...commits, "--") ?? "").split("\n").filter(Boolean) : []);

/** Plain documentation text. Not .txt, which also holds dependency and build lists. */
const DOC = /\.(md|markdown|rst|adoc)$/i;
/** An ordinary file, or none on that side: no link and no other repository (`160000`). */
const FILE_MODES = /^:(?:000000|100644|100755) (?:000000|100644|100755) /;
/** Whether every file that each of the commits changed is plain documentation text. False if git cannot say. A renamed file counts under both names.
 *  `diff-tree` and the flags keep the user's git settings from hiding a change. */
export const onlyDocs = (root: string, commits: readonly string[]) => commits.length > 0 && commits.every((c) => {
  const lines = gitIn(root, "-c", "core.quotePath=false", "diff-tree", "-r", "-m", "--root", "--no-commit-id", "--no-renames", "--ignore-submodules=none", "--raw", "--numstat", c, "--")?.split("\n").filter(Boolean);
  // A raw line gives the modes, a numstat line "-" in place of the counts for a binary file.
  return !!lines?.length && lines.every((l) => DOC.test(l.slice(l.lastIndexOf("\t") + 1)) && (l.startsWith(":") ? FILE_MODES.test(l) : /^\d+\t\d+\t/.test(l)));
});

/** Who made each commit, by full hash, from the reflog marks of `reflogEnv`, in the newest `last` entries. Newest first; only an entry that carries the commit's own subject made that commit, resets and checkouts carry other words. */
export function markedCommits(root: string, last = 2000): Map<string, string> {
  const mark = "capsule:", by = new Map<string, string>();
  for (const line of (gitIn(root, "log", "-g", "-n", String(last), "--format=%H%x00%gs%x00%s", "HEAD") ?? "").split("\n")) {
    const [sha, action = "", subject = ""] = line.split("\0");
    if (action.startsWith(mark) && action.endsWith(`: ${subject}`) && !by.has(sha)) by.set(sha, action.slice(mark.length, action.length - subject.length - 2));
  }
  return by;
}

/** The member's own commits since `base` that are still there. Commits without any member's mark are named as such, never claimed. */
export function commitsBy(root: string, member: string, base: string | undefined): string {
  const range = base && since(root, base);
  if (range === undefined || !base) return UNKNOWN;
  const by = markedCommits(root);
  const all = range.split("\n").filter(Boolean);
  const own = all.filter((s) => by.get(s) === member), unmarked = all.filter((s) => !by.has(s));
  return [shortList(own), unmarked.length ? `${UNKNOWN} whose: ${shortList(unmarked)}` : ""].filter(Boolean).join(", ") || "none";
}

/** A point in time in the reflogs: unix seconds, and the commits already noted in that second. */
export type Mark = { at: number; seen: string[] };
/** The commits noted since `last` in the reflog of any branch or worktree: the member's own, and whether some have no member's mark.
 * Undefined if git cannot say: no reflog, one that is off or misses a commit, or more entries than are read. `now` is where the next look starts. */
export function commitsSince(root: string, member: string, last?: Mark): { own: string[]; unmarked: boolean; now: Mark } | undefined {
  const at = Math.floor(Date.now() / 1000);
  if (gitIn(root, "config", "--bool", "core.logAllRefUpdates") === "false") return;
  const log = gitIn(root, "log", "-g", "--all", "-n", String(SCAN.entries), "--date=unix", "--format=%H%x00%gd%x00%gs%x00%s");
  // Empty before the first commit; with commits there, it means that git keeps none.
  if (log === undefined || (!log && gitIn(root, "rev-list", "-n", "1", "--all"))) return;
  const lines = log.split("\n");
  if (lines.length >= SCAN.entries) return;
  // A commit that no reflog names could be anybody's: fetched, made by plumbing, or on a branch without a log.
  const fresh = last && gitIn(root, "rev-list", `--since=${last.at}`, "--exclude=refs/stash", "--exclude=refs/remotes/*", "--exclude=refs/tags/*", "--all");
  if (last && fresh === undefined) return;
  const logged = new Set(lines.map((line) => line.split("\0", 1)[0]));
  const own = new Set<string>(), seen = new Set<string>();
  let unmarked = !!fresh && fresh.split("\n").some((sha) => !logged.has(sha));
  for (const line of lines) {
    const [sha, ref = "", action = "", subject = ""] = line.split("\0");
    const by = /^capsule:([^ :]+)(?: \([a-z]+\))?: /.exec(action)?.[1];
    // Commit, cherry-pick, revert and am name the commit's subject, and so does a pick of a rebase; a checkout or reset has other words.
    const made = action.endsWith(`: ${subject}`) || /^commit\b|^filter-branch: |\((?:pick|reword|edit|squash|fixup|continue)\): |: Merge made by /.test(action);
    const time = Number(/@\{(\d+)/.exec(ref)?.[1]);
    if (!made) continue;
    if (time >= at) seen.add(sha);
    if (!last || time < last.at || last.seen.includes(sha)) continue;
    if (by === member) own.add(sha);
    else if (!by) unmarked = true;
  }
  return { own: [...own], unmarked, now: { at, seen: [...seen] } };
}

/** Those of the commits that a branch or worktree holds but HEAD does not, as one short list; "" if none. */
export function elsewhere(root: string, commits: readonly string[]): string {
  if (!commits.length) return "";
  const away = new Set(gitIn(root, "rev-list", "-n", "2000", "--all", "--not", "HEAD")?.split("\n"));
  return shortList(commits.filter((c) => away.has(c)).reverse());
}

/** All commits of the member since `base` that carry its own mark, oldest first, as short hashes. Never HEAD in their place: without a mark there are none. */
export function ownCommits(root: string, member: string, base: string | undefined): string[] {
  const range = base && since(root, base);
  if (!range) return [];
  const by = markedCommits(root);
  return range.split("\n").filter((s) => by.get(s) === member).map((s) => s.slice(0, 7));
}

/** How long HEAD's reflog is now; undefined without one. */
export const reflogLength = (root: string) => { const n = gitIn(root, "rev-list", "--walk-reflogs", "--count", "HEAD"); return n === undefined ? undefined : Number(n); };

/** The commits the member made since the reflog had `length` entries, as full hashes. Unlike a range of commits this does not take in older work that a
 * switch of branch brings under HEAD. */
export function madeSince(root: string, member: string, length: number | undefined): string[] {
  const now = reflogLength(root);
  if (length === undefined || now === undefined || now <= length) return [];
  return [...markedCommits(root, now - length)].filter(([, by]) => by === member).map(([sha]) => sha);
}

/** The full ids of the given hashes that are commits here. */
export const fullIds = (root: string, hashes: readonly string[]) => hashes.flatMap((h) => gitIn(root, "rev-parse", "--verify", "--quiet", `${h}^{commit}`) ?? []);

/** Sources of a verified report that are none of: a link, an existing file with a line or a page, an existing commit, a command with its time, "nothing found". */
export const unverifiable = (root: string, sources: readonly string[]) => sources.filter((source) => {
  const t = source.trim();
  if (/^https?:\/\/\S+/i.test(t) || /^\W*(nothing|none|no \w+) found\b/i.test(t)) return false;
  const file = /^(.+?):(\d+)(?:-(\d+))?\b/.exec(t);
  if (file && existsSync(resolve(root, file[1]))) {
    try { return Number(file[3] ?? file[2]) > readFileSync(resolve(root, file[1]), "utf8").split("\n").length; } catch { return true; }
  }
  const page = /^(.+?)[\s,:(]+(?:p|pp|page|pages|slide|sheet|section|s)\.?\s*[\w.-]+\)?$/i.exec(t);
  if (page && existsSync(resolve(root, page[1].replace(/^`|`$/g, "")))) return false;
  if (/\S.*(\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2})/.test(t) && !/^[0-9a-f]{7,40}$/i.test(t)) return false;
  const sha = /^(?:commit )?([0-9a-f]{7,40})\b/i.exec(t)?.[1];
  return !sha || gitIn(root, "cat-file", "-e", `${sha}^{commit}`) === undefined;
});
