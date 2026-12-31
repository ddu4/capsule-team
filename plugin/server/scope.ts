// What edits and commands both need: paths and folder ownership.
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ownsMatch } from "./core/owns.ts";
import type { Grant } from "./standing.ts";

export type Request = AgentPermissionRequest;
export type Context = {
  root: string; cwd: string; role: "supervisor" | "seat"; seat: string;
  owners: readonly { name: string; owns: readonly string[] }[];
  /** The workspace path as requests may spell it, before links are resolved. */
  alias?: string;
  /** Files outside its folders that the seat's open assignments name, relative to the workspace. */
  extra?: readonly string[];
  /** Whether the user has allowed this for good. Set only while one whole command is judged. */
  allow?: (grant: Grant) => boolean;
  /** Collects the places that a command visibly changes. */
  changed?: string[];
  /** The environment a command starts with, where it is not the plugin's own with what the providers' settings set. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Set only for a copy that is judged from its own worktree (`root`): the main folder, the repository's worktrees and the folder that holds this one. */
  apart?: readonly string[];
  /** The team's supervisor decides what is not risky, so it has a tool to answer with. */
  decides?: boolean;
};

export const within = (path: string, base: string) => path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
/** What a command writes to without changing a file: the streams it has and the terminal. */
export const isStream = (path: string) => /^\/dev\/(null|stdin|stdout|stderr|tty|fd\/\d+)$/.test(path);
export const canonical = (c: Context, path: string) => (c.alias && isAbsolute(path) && within(path, c.alias) ? join(c.root, relative(c.alias, path)) : path);

export const shortPath = (path: string) => (within(path, homedir()) ? `~${path.slice(homedir().length)}` : path);
/** Without links, as far as the path exists. */
export function real(path: string): string {
  for (let at = path, rest = ""; ; rest = join(basename(at), rest), at = dirname(at)) {
    try { return join(realpathSync(at), rest).replace(/(.)\/$/, "$1"); } catch { if (at === dirname(at)) return path; }
  }
}

// A real path inside root without links on the way, or undefined. The target and its new parent folders may be missing.
export function inside(root: string, base: string, value: string): { path: string; exists: boolean } | undefined {
  if (!value.trim() || /[\\\x00-\x1f\x7f]/.test(value) || value.split("/").includes("..")) return;
  const absolute = resolve(base, value);
  if (!within(absolute, root)) return;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return { path: absolute, exists: false };
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink > 1)) return;
  }
  return { path: absolute, exists: true };
}

const PRIVATE = /(^|\/)\.(git|team)(\/|$)/i;
export const own = (c: Pick<Context, "owners" | "seat">, path: string) => {
  const owns = c.owners.find((o) => o.name === c.seat)?.owns ?? [];
  return !PRIVATE.test(path) && !/^\.(github|claude|paseo)(\/|$)/i.test(path) && (ownsMatch(path, owns) || ownsMatch(`${path}/any`, owns));
};
/** Its own folders, or a file that an open assignment names. */
const mayEdit = (c: Context, path: string) => own(c, path) || (!PRIVATE.test(path) && (c.extra ?? []).includes(path));
/** For the audit: which of these files another seat owns, unless an assignment of this seat names them. A seat's write to the supervisor's knowledge, or to the user's rules, is listed too. */
export function ofOthers(c: Context, files: readonly string[]): string | undefined {
  const by = new Map<string, Set<string>>(), supervisors = new Set<string>(), rules = new Set<string>();
  for (const file of files) {
    const path = within(file, c.root) ? relative(c.root, file) : "";
    // Only the plugin writes there, and what it writes is no request. What stands there counts as what the user decided.
    const team = c.role === "seat" ? relative(real(c.root), real(file)) : "";
    if (/^\.team\/seats\/supervisor(\/|$)/i.test(team)) supervisors.add(team);
    if (/^\.team\/rules\.md$/i.test(team)) rules.add(team);
    if (!path || PRIVATE.test(path) || mayEdit(c, path)) continue;
    const owner = c.owners.find((o) => o.name !== c.seat && (ownsMatch(path, o.owns) || ownsMatch(`${path}/any`, o.owns) || o.owns.some((f) => within(f, path))))?.name;
    if (owner) by.set(owner, (by.get(owner) ?? new Set()).add(path));
  }
  const some = ([first, ...more]: Set<string>) => `${first}${more.length ? ` and ${more.length} more` : ""}`;
  const parts = [...(rules.size ? [`${some(rules)}, the user's rules for the team`] : []), ...(supervisors.size ? [`${some(supervisors)}, the supervisor's own knowledge`] : []),
    ...[...by].map(([owner, names]) => `${some(names)}, which ${owner} owns`)];
  return parts.length ? `changes ${parts.join(", and ")}` : undefined;
}
export const SECRET = /(^|[\s"'=/:])\.env(?!\.(example|sample|template)\b)(\.[\w-]+)?($|[\s"';|&)])|\.ssh\b|\bid_(rsa|ed25519|ecdsa)\b|\.(pem|p12|pfx)\b|\.aws\b|\.kube\b|\.(netrc|npmrc|pypirc)\b|\bcredentials\b(\.json)?($|[\s"';|&)])|\bsecrets?\.(json|ya?ml|toml)\b/i;

/** Checks a file that an assignment lets a seat edit outside its folders: one exact workspace file, which may still have to be made. */
export function exactFile(root: string, value: string): string {
  const no = (why: string) => new Error(`extra_files: '${value}' ${why}. Name exact files in this workspace, such as package.json.`);
  if (/[*?[\]{}]/.test(value) || value.endsWith("/")) throw no("is a pattern or a folder");
  const target = inside(root, root, value);
  if (!target) throw no("is not a plain file inside this workspace");
  const path = relative(root, target.path);
  if (!path || (target.exists && !lstatSync(target.path).isFile())) throw no("is a folder");
  if (SECRET.test(path)) throw no("may hold secrets, so its edits are the user's decision");
  if (PRIVATE.test(path)) throw no("belongs to git or to the team's own records");
  return path;
}
