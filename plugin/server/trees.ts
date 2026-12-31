// A clone that changes files works in its own Paseo worktree, on its own branch. Here it is made, merged and taken down again; worktree.ts has its rules.
// Merging is a fast-forward or nothing, and a worktree with anything that no commit holds is kept.
import type { PaseoApi } from "@getpaseo/client";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { copyLabel } from "../shared/team.ts";
import type { Compactor } from "./compaction.ts";
import type { Board, Copy } from "./core/board.ts";
import { gitIn } from "./git.ts";
import { answered } from "./queue.ts";
import { setSettingUp } from "./waiting.ts";
import { mayWrite } from "./write-gate.ts";

/** How long a worktree's setup may take, and how often it is looked at. */
export const SETUP = { wait: 180_000, every: 1000 };
const SHOWN = 5;

const preparing = new Set<string>();
const keyOf = (board: Board, name: string) => `${board.team}\0${name}`;
export const preparingTree = (board: Board, name: string) => preparing.has(keyOf(board, name));
export const worktreesOn = (board: Board) => (board.config() as { limits?: { worktrees?: unknown } }).limits?.worktrees === true;

/** Why this team's folder can have no worktrees at all, or "". */
export const noTrees = (board: Board) => statSync(join(dirname(board.team), ".git"), { throwIfNoEntry: false })?.isDirectory() ? ""
  : "The team's folder is not the main folder of a git repository (it may be a linked worktree or a subfolder), so no worktree is made from it.";

/** The branch a new clone's worktree starts from. Throws why there can be none. */
export function treeBase(board: Board): string {
  const main = dirname(board.team);
  if (!worktreesOn(board)) throw new Error("Clones in their own worktree are switched off for this team. Only the user switches them on; without worktree, a clone works as before and changes no product files.");
  const none = noTrees(board);
  if (none) throw new Error(none);
  const branch = gitIn(main, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (!branch) throw new Error("No branch is checked out in the main folder, so a clone's work would have nowhere to go. Check one out first.");
  if (gitIn(main, "rev-parse", "--verify", "--quiet", "HEAD") === undefined) throw new Error(`Branch ${branch} has no commit yet, so no worktree can start from it.`);
  return branch;
}

export const markTree = (board: Board, name: string, into: string) => board.updateLocal((l) => { l.copies![name].into = into; });
const note = (board: Board, name: string, add: Partial<Copy>) => board.updateLocal((l) => { Object.assign(l.copies![name], add); });

/** Makes the worktree of the clone `name`, if it has none yet, and waits for its setup. Returns a branch left by an earlier try, if one is in the way. */
export async function prepareTree(paseo: PaseoApi, compactor: Compactor, board: Board, name: string, id: string, args: Record<string, unknown>): Promise<string | undefined> {
  const key = keyOf(board, name);
  preparing.add(key);
  setSettingUp(board, id, { seat: name, of: board.copies()[name].of, args });
  let stays = false;
  try {
    const main = dirname(board.team), copy = board.copies()[name];
    let workspace = copy.workspace, left: string | undefined;
    if (!workspace) {
      const wanted = `capsule/${name}-${id.toLowerCase()}`;
      let branch = wanted;
      for (let n = 2; gitIn(main, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) !== undefined; n++) { left = wanted; branch = `${wanted}-${n}`; }
      // Noted first, so that a stop while Paseo makes the worktree can still name the branch.
      note(board, name, { branch });
      const made = await answered(paseo.workspaces.create({ source: { kind: "worktree", cwd: main, action: "branch-off", refName: `refs/heads/${copy.into}`, branchName: branch }, title: `${copyLabel(name, copy.of)} ${id}` }))
        .catch((e: Error) => { throw new Error(`the worktree was not made (${e.message.replace(/\.$/, "")}); look for a leftover branch ${branch}`); });
      if (!made.directory) throw new Error(`Paseo gave no folder for the worktree on branch ${branch}`);
      workspace = made.id;
      note(board, name, { workspace, branch: gitIn(made.directory, "symbolic-ref", "--quiet", "--short", "HEAD") ?? branch, worktree: made.directory });
    }
    const ws = paseo.workspaces.ref(workspace), until = Date.now() + SETUP.wait;
    const late = () => new Error(`the worktree's setup was not done after ${SETUP.wait / 1000} s`);
    // An answer that comes after the limit does not count, also one that says completed.
    const inTime = async <T>(call: Promise<T>): Promise<T> => {
      const stop = new AbortController();
      const over = sleep(Math.max(0, until - Date.now()), undefined, { signal: stop.signal }).then(() => { throw late(); });
      try {
        const got = await Promise.race([call, over]);
        if (Date.now() > until) throw late();
        return got;
      } finally { stop.abort(); }
    };
    for (;;) {
      if (!(await inTime(answered(ws.refresh())))) throw new Error("its worktree was archived");
      const setup = await inTime(compactor.setupOf(workspace));
      if (setup?.status === "completed") break;
      if (setup?.status === "failed" || setup?.status === "blocked") throw new Error(`the worktree's setup ${setup.status}${setup.error ? `: ${setup.error}` : ""}`);
      if (Date.now() >= until) throw late();
      await sleep(SETUP.every);
    }
    noteBuilt(board.copies()[name].worktree!);
    note(board, name, { ready: true });
    if (compactor.isStopped) throw new Error("Capsule is stopping");
    return left;
  } catch (e) {
    // Then the note stays, and the next start tells the supervisor.
    stays = await compactor.leaving(e);
    throw e;
  } finally {
    if (!stays) setSettingUp(board, id, null);
    preparing.delete(key);
  }
}

/** The Paseo workspace a worktree clone starts in. Never the main folder's: without its own there is no start. */
export async function treeWorkspace(paseo: PaseoApi, board: Board, name: string): Promise<string> {
  const c = board.copies()[name];
  if (!c.ready || !c.workspace || !(await answered(paseo.workspaces.ref(c.workspace).refresh()))) {
    throw new Error(`${copyLabel(name, c.of)} has no worktree to start in${c.ready ? ": it was archived" : ""}. Close its assignment as cancelled and assign anew${c.branch ? `; what it committed is on branch ${c.branch}` : ""}.`);
  }
  return c.workspace;
}

/** "branch X (2 commits not on main)". */
export function branchOf(board: Board, c: Copy): string {
  const count = gitIn(dirname(board.team), "rev-list", "--count", `refs/heads/${c.into}..refs/heads/${c.branch}`);
  return `branch ${c.branch}${count === undefined ? "" : ` (${count} ${count === "1" ? "commit" : "commits"} not on ${c.into})`}`;
}

const listed = (at: string, ...args: string[]) => (gitIn(at, "-c", "core.quotePath=false", ...args) ?? "").split("\n").filter(Boolean);

/** Where `commit` stands against the branch the clone started from: already in it, or why it cannot be fast-forwarded now. */
function landState(board: Board, c: Copy, commit: string): { full: string; done?: true; no?: string } {
  const main = dirname(board.team), into = c.into!, again = `give ${c.assignment} a follow_up`;
  const full = gitIn(main, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`);
  if (!full) return { full: "", no: `git does not have commit ${commit} any more. Look at branch ${c.branch}; for a new review, ${again}` };
  const holds = (older: string, newer: string) => gitIn(main, "merge-base", "--is-ancestor", older, newer) !== undefined;
  if (holds(full, `refs/heads/${into}`)) return { full, done: true };
  const on = gitIn(main, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (on !== into) return { full, no: `the main folder is ${on ? `on ${on}` : "on no branch"}, not on ${into}, where this work belongs. Have ${into} checked out there again (the user), then close again` };
  if (!holds(`refs/heads/${into}`, full)) return { full, no: `${into} has moved: it has commits that ${commit} does not have, so there is nothing to fast-forward. ${again[0].toUpperCase()}${again.slice(1)}: merge ${into} into your branch, test, commit and report again. The review or check then starts anew` };
  const only = onlyThere(board, c, full);
  return only ? { full, no: only } : { full };
}

/** Why the work cannot be merged, as far as branches and commits tell, or "". Whether the files allow it only git's merge says. */
export const landRefusal = (board: Board, c: Copy, commit: string): string => landState(board, c, commit).no ?? "";

const said = (out: string) => out.split("\n").map((l) => l.trim()).filter((l) => l && !/^(Updating [0-9a-f]+\.\.|hint:|Please |Aborting)/.test(l)).join(" ").slice(0, 500);

/** How long a close waits for git to merge. git is never killed, as that could leave the main folder half changed. */
export const MERGE = { wait: 120_000 };
const merging = new Map<string, string>();
/** The assignment whose work git is merging into this team's main folder right now. */
export const mergingNow = (board: Board) => merging.get(dirname(board.team));

/** Merges beside the plugin's one thread, as a hook may run for long. Returns why git did not merge, "" if it did, null if it still runs after MERGE.wait. */
async function gitMerge(board: Board, id: string, commit: string): Promise<string | null> {
  mayWrite();
  const main = dirname(board.team), log = join(board.team, "run", "merge.log");
  mkdirSync(dirname(log), { recursive: true });
  // Into a file and in a process group of its own, so that git goes on to its end if the plugin does not.
  const out = openSync(log, "w");
  const git = spawn("git", ["-C", main, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", commit], { stdio: ["ignore", out, out], detached: process.platform !== "win32", windowsHide: true });
  closeSync(out);
  merging.set(main, id);
  const ended = new Promise<string>((done) => {
    const over = (why: string) => { merging.delete(main); done(why); };
    git.on("error", (e) => over(e.message));
    git.on("exit", (code, signal) => {
      let why = "";
      if (code !== 0) try { why = said(readFileSync(log, "utf8")); } catch { /* the code is left to say it */ }
      over(code === 0 ? "" : why || `it ended with ${signal ?? code}`);
    });
  });
  const stop = new AbortController();
  try {
    return await Promise.race([ended, sleep(MERGE.wait, null, { signal: stop.signal })]);
  } finally { stop.abort(); }
}

/** Fast-forwards the branch the clone started from to `commit`, which must be checked out in the main folder. Never forces, stashes or resolves anything.
 * `no`: why nothing was merged. `running`: git is not done yet. `files`: what changed, absent if the branch had the commit already. */
export async function land(board: Board, c: Copy, commit: string): Promise<{ no: string } | { running: string } | { full: string; files?: string[]; later: string[] }> {
  const main = dirname(board.team), other = mergingNow(board);
  if (other) return { no: `git is still merging the work of ${other} into the main folder. Close again once that has ended` };
  const state = landState(board, c, commit);
  if (state.no) return { no: state.no };
  let files: string[] | undefined;
  if (!state.done) {
    files = listed(main, "diff", "--name-only", "--no-renames", `refs/heads/${c.into}`, state.full);
    // git would replace an ignored file without a word, and `merge.autostash` would set the user's changes aside.
    const why = await gitMerge(board, c.assignment!, state.full);
    if (why === null) return { running: `Not closed yet: git is still merging ${commit} into ${c.into} after ${MERGE.wait / 1000} s, most likely in a hook of the repository. It was not stopped, as that could leave the main folder half changed. Close ${c.assignment} again once it has ended; until then ${c.assignment} takes nothing else` };
    if (why) return { no: `git did not merge: ${why} If git failed while writing files (no permission, full disk), some new files can be in the main folder although the branch did not move: look there with git status first. Once what git names is committed or moved away by whoever made it, close again; or give ${c.assignment} a follow_up` };
  }
  const later = gitIn(main, "rev-list", "--reverse", "--abbrev-commit", `refs/heads/${c.branch}`, `^${state.full}`, `^refs/heads/${c.into}`);
  return { full: state.full, files, later: later?.split("\n").filter(Boolean) ?? [] };
}

/** The ignored files, one by one. Those in node_modules are left out: there can be very many, and they never keep a worktree. */
const ignoredIn = (tree: string) => gitIn(tree, "-c", "core.quotePath=false", "ls-files", "--others", "--ignored", "--exclude-standard", "--", ".", ":(exclude,glob)**/node_modules/**")
  ?.split("\n").filter((f) => f && !/(^|\/)node_modules"?$/.test(f));

/** What the setup left ignored, kept in the worktree's own git folder, so it goes with the worktree. */
function builtFile(tree: string): string | undefined {
  const dir = gitIn(tree, "rev-parse", "--absolute-git-dir");
  return dir && join(dir, "capsule-built");
}

/** Notes what the setup left ignored. Without the note the worktree is kept at its end. */
function noteBuilt(tree: string) {
  const file = builtFile(tree), ignored = ignoredIn(tree);
  if (!file || !ignored) return;
  try { writeFileSync(file, ignored.join("\n")); } catch (e) { console.error("[capsule] what the setup left ignored was not noted:", e); }
}

function builtIn(tree: string): Set<string> | undefined {
  const file = builtFile(tree);
  try { return file ? new Set(readFileSync(file, "utf8").split("\n")) : undefined; } catch { return undefined; }
}

/** Why a worktree must stay, or "": anything that is in no commit, other than node_modules and what its setup left ignored. `ran`: its setup was completed. */
function unsavedIn(tree: string, branch: string, ran: boolean): string {
  const on = gitIn(tree, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (on !== branch) return `it is not on ${branch} any more${on ? ` but on ${on}` : ""}`;
  const status = gitIn(tree, "-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=all"), ignored = ignoredIn(tree);
  if (status === undefined || !ignored) return "git cannot say what is in it";
  const setup = ran ? builtIn(tree) : undefined;
  const files = [...status.split("\n").filter((l) => l && !/^\?\? "?(.*\/)?node_modules(\/|"?$)/.test(l)).map((l) => l.replace(/^\s*\S{1,2}\s+/, "")), ...ignored.filter((f) => !setup?.has(f))];
  if (files.length) return `it has files that no commit holds: ${files.slice(0, SHOWN).join(", ")}${files.length > SHOWN ? ` and ${files.length - SHOWN} more` : ""}`;
  if (ran && !setup) return "Capsule could not note what its setup left ignored, so it cannot tell what came later";
  return submodulesIn(tree);
}

/** A commit made in a submodule here is in this worktree's own git folder and nowhere else, also when `git status` is clean. */
function submodulesIn(tree: string): string {
  // "-" at the start of a line: not initialised.
  const found = gitIn(tree, "submodule", "status", "--recursive"), dir = gitIn(tree, "rev-parse", "--absolute-git-dir");
  if (found === undefined || !dir) return "git cannot say whether it has submodules, whose commits would be only in this worktree";
  const set = found.split("\n").filter((l) => l && !l.startsWith("-")).map((l) => l.replace(/^.?[0-9a-f]{40,} /, "").replace(/ \([^)]*\)$/, ""));
  if (set.length) return `it has initialised submodules (${set.slice(0, SHOWN).join(", ")}), and commits made in one may be only in this worktree`;
  const modules = join(dir, "modules");
  return statSync(modules, { throwIfNoEntry: false }) ? `its git folder still holds a submodule's repository (${modules}), and commits made there may be nowhere else` : "";
}

/** The repositories under a git folder's `modules`. Each is named by its submodule's name, which need not be its path. */
const repositories = (dir: string): string[] => existsSync(join(dir, "HEAD")) ? [dir]
  : existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => repositories(join(dir, e.name))) : [];

/** Why `commit` must not be merged yet: it moves a submodule to a commit that only the clone's worktree has, or "". */
function onlyThere(board: Board, c: Copy, commit: string): string {
  const main = dirname(board.team), tree = c.worktree;
  const dir = tree && gitIn(tree, "rev-parse", "--absolute-git-dir");
  if (!tree || !dir) return "";
  const holds = (sha: string, at: string, ...where: string[]) => gitIn(at, ...where, "cat-file", "-e", `${sha}^{commit}`) !== undefined;
  // A repository under modules may name a working folder that is gone, which git would not start without.
  const bare = (dir: string) => ["--git-dir", dir, "--work-tree", dir];
  for (const line of listed(main, "diff", "--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", `refs/heads/${c.into}`, commit)) {
    const [modes, path] = line.split("\t"), [, mode, , sha] = modes.split(" ");
    if (mode !== "160000") continue;
    const own = join(main, path);
    if ((existsSync(join(own, ".git")) && holds(sha, own)) || repositories(join(main, ".git/modules")).some((r) => holds(sha, main, ...bare(r)))) continue;
    // In the worktree it is in the submodule's folder, or, once that is deinitialised or removed, in the git folder.
    const inside = join(tree, path);
    const at = existsSync(join(inside, ".git")) && holds(sha, inside) ? inside : repositories(join(dir, "modules")).find((r) => holds(sha, tree, ...bare(r))) ?? "";
    if (!at || gitIn(tree, ...bare(at === inside ? gitIn(at, "rev-parse", "--absolute-git-dir") ?? at : at), "for-each-ref", "--count=1", "--contains", sha, "refs/remotes")) continue;
    return `it moves submodule ${path} to commit ${sha.slice(0, 7)}, which only the clone's worktree has. Push it to the submodule's remote, or have the user bring it into the main folder: git -C "${own}" fetch "${at}" ${sha}:refs/heads/${c.branch} (first git submodule update --init "${path}" if the main folder has no copy of it). Then close again`;
  }
  return "";
}

/** Archives the worktree of a clone that ends, unless that would lose something; never by force. Returns what the supervisor must know, "" if nothing.
 * Throws if Paseo does not answer, for a later try. */
export async function leaveTree(paseo: PaseoApi, board: Board, name: string): Promise<string> {
  const c = board.copies()[name];
  if (!c?.into || !c.workspace) return "";
  const label = copyLabel(name, c.of), main = dirname(board.team);
  const ahead = gitIn(main, "rev-list", "--count", `refs/heads/${c.into}..refs/heads/${c.branch}`);
  const work = ahead === "0" ? "" : ` Its work is on ${branchOf(board, c)}.`;
  const kept = (why: string) => `${label}: its worktree ${c.worktree} is kept, as ${why}.${work}`;
  if (!(await answered(paseo.workspaces.ref(c.workspace).refresh()))) return work && `${label}: its worktree was already archived.${work}`;
  // Also before an agent ran in it: setup may have left files to be looked at.
  const unsaved = unsavedIn(c.worktree!, c.branch!, !!c.ready);
  if (unsaved) return kept(unsaved);
  const done = await answered(paseo.workspaces.archive(c.workspace));
  if (!done.archivedAt) return kept(`Paseo did not archive it (${done.error ?? JSON.stringify(done.warnings ?? "no reason given")})`);
  return work && `${label}:${work}`;
}
