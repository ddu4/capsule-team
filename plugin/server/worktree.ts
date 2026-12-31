// A copy that works in its own git worktree: when its requests are judged from there, and what a shared repository adds to the stop list.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { freeTemp, type Part } from "./commands.ts";
import type { Board } from "./core/board.ts";
import { GIT_LIST, GIT_READ, READERS } from "./programs.ts";
import { real, shortPath, within, type Context } from "./scope.ts";

/**
 * The folder a copy's requests are judged from, and the places around it that stay outside even where they lie in a temp folder. Only with the team's switch on,
 * or for a clone that Capsule gave its worktree (`into`), which goes on when the switch is turned off; and only if the agent runs in the very worktree of this
 * repository that is recorded for it.
 */
export function worktreeOf(board: Board, seat: string, cwd: string): { root: string; apart: string[] } | undefined {
  const copy = board.copies()[seat];
  if (!copy?.into && (board.config() as { limits?: { worktrees?: unknown } }).limits?.worktrees !== true) return;
  const tree = copy?.worktree, main = dirname(board.team);
  if (!tree || !isAbsolute(tree) || real(cwd) !== real(tree) || within(real(main), real(tree))) return;
  // A linked worktree has a file `.git` that points into the repository it belongs to.
  if (!statSync(join(tree, ".git"), { throwIfNoEntry: false })?.isFile()) return;
  const link = /^gitdir: (.+)/.exec(readFileSync(join(tree, ".git"), "utf8"))?.[1];
  if (!link || !within(real(resolve(tree, link)), join(real(main), ".git", "worktrees"))) return;
  // The worktrees may lie under different parents, so each one that git has registered is named. The parent also covers what was left beside this one.
  const around = [main, dirname(tree), ...registered(join(main, ".git", "worktrees"))];
  return { root: tree, apart: around.flatMap((path) => [path, real(path)]) };
}

function registered(list: string): string[] {
  return readdirSync(list).flatMap((name) => {
    const file = join(list, name, "gitdir");
    return statSync(file, { throwIfNoEntry: false })?.isFile() ? [dirname(resolve(list, name, readFileSync(file, "utf8").trim()))] : [];
  });
}

/** Git that changes only this worktree's files and the branch it is on. */
const OWN_BRANCH = /^(add|rm|mv|commit|restore|apply|merge|cherry-pick|revert|am|reset|clean|checkout)$/;
const ELSEWHERE = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|NAMESPACE|CONFIG\w*)$/;
const SHELL_WORDS = /^(cd|pushd|popd|for|while|until|if|then|else|elif|fi|do|done|case|esac)$/;

/** For a copy in its worktree: why a part of a command, which a member in the main folder may run, waits all the same. */
export function apartStop(p: Part, c: Context): string | undefined {
  const { program, sub } = p, plain = p.step.plain;
  if (!c.apart || !program || SHELL_WORDS.test(program)) return;
  const line = sub ? plain.slice(plain.indexOf(sub)).join(" ") : "";
  if (sub !== undefined ? !sub || GIT_READ.has(sub) || (GIT_LIST.test(line) && !/^reflog (expire|delete)\b/.test(line)) : READERS.has(program)) return;
  const mine = (path: string) => within(path, c.root) || freeTemp(c, path);
  if (p.adrift) return `runs ${program} in a folder that only the shell knows`;
  const base = real(p.step.base);
  if (!mine(base)) return `runs ${program} in ${shortPath(base)}, outside its worktree`;
  const named = p.refs.map(real).find((path) => !within(path, c.root) && c.apart!.some((a) => within(path, a)));
  if (named) return `runs ${program} with ${shortPath(named)}, outside its worktree`;
  if (sub === undefined) return;
  const shared = `changes, or may change, what the whole repository shares (git ${sub})`;
  const front = plain.slice(0, plain.indexOf(sub));
  for (let i = 0; i < front.length; i++) {
    if (/^(--no-pager|-P|--literal-pathspecs|--no-optional-locks)$/.test(front[i])) continue;
    if (front[i] !== "-C" || p.args[i + 1]?.open || !mine(real(resolve(p.step.base, front[++i] ?? "")))) return shared;
  }
  if (p.settings.some((s) => ELSEWHERE.test(s.name)) || ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].some((name) => p.known(name))) return shared;
  // Only with `--` is it sure that a checkout takes files and does not move to another branch.
  if (!OWN_BRANCH.test(sub) || (sub === "checkout" && !plain.includes("--"))) return shared;
}
