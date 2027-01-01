// What waits for the user: the few things that cannot be undone or reach beyond the team's work.
// It goes by what a command visibly does. Where that is unclear, the request passes; audit.ts lists what is worth a look afterwards.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { step } from "./bound.ts";
import { asksHelp, curlAddresses, detoured, isLoopback, launched, looksOnly, NPM_TAKES, operands, PASEO_COMMAND, quote, rerouted, standsFor, values, WEB, webRequest } from "./cli.ts";
import { providerEnvs } from "./paseo-config.ts";
import { argsAt, findsHome, started, written } from "./code.ts";
import { administers, onlyLooks } from "./admin.ts";
import { follow, freeTemp, runsDecoded, scriptOf, takeHeredocs, type Part } from "./commands.ts";
import { CHANGES_DATA, CLOUD, DATABASE, DEPLOY, FORGE, GIT_LIST, READERS, RISKY_TARGET, RUNNERS, RUNTIMES, SHELLS, WRITERS } from "./programs.ts";
import { isStream, real, SECRET, shortPath, within, type Context } from "./scope.ts";
import { SECRET_WORD, showsSecret } from "./printed.ts";
import { readsFar } from "./reach.ts";
import { plainRead } from "./targets.ts";
import { narrow } from "./standing.ts";
import { apartStop } from "./worktree.ts";
import { found as findReaches, reachedFiles, removes } from "./own.ts";
import { databaseDanger, dangerous, dangerousName, dangerousUrl, forgeDanger, mentionsProduction, onlyReads, productionBranch, remoteCommand, scriptDanger, stopped, TEST_TARGET, TOKEN_COUNT, toolDanger, untitled, withoutProduction, type ReasonId, type Stop } from "./danger.ts";
import { NOT_ALL_READ, pushed } from "./pushes.ts";
import { gitIn } from "./git.ts";
import { aliasOf } from "./git-alias.ts";
import { otherInput, plainMongoRead } from "./database.ts";
import { scriptsOf } from "./event-run.ts";
import { paseoHome } from "./paseo-config.ts";
import { grepped, named, paseoProcesses, type Proc } from "./own-processes.ts";

const HOME = homedir(), MAIN = join(HOME, ".paseo"), PORT = /(^|:)6767([/?#]|$)/;
/** Cloud tools that mostly work on this machine. */
const LOCAL_CLOUD = /^(docker|docker-compose|podman|nerdctl|buildah|skopeo|minikube|kind|vagrant|kustomize|packer)$/;
/** A pattern that would also match one of these. */
const matchesKeys = (path: string) => path.split("/").some((part) => /^\.[^/]*[*?[]/.test(part) && [".env", ".ssh", ".aws", ".netrc", ".npmrc", ".gnupg", ".pgpass", ".git-credentials"].some((k) => standsFor(part, k)));
/** `{a,b}` written out, as the shell does it where it is not quoted. A thousand words are more than anybody means. */
function braces(word: string): string[] {
  const done: string[] = [];
  for (const open = [word]; open.length;) {
    const next = open.pop()!, m = /\{([^{}]*,[^{}]*)\}/.exec(next);
    step();
    if (!m) done.push(next); else for (const x of m[1].split(",").reverse()) open.push(next.slice(0, m.index) + x + next.slice(m.index + m[0].length));
    if (done.length + open.length > 1_000) throw new Error("it stands for too many files");
  }
  return done;
}
const spelled = (a: Part["args"][number]) => (a.braced ? a.texts.flatMap(braces) : a.texts);
/** The argument as the words that the program gets, where the shell writes out `{a,b}` in it. */
function writtenOut(a: Part["args"][number]): Part["args"] {
  const words = a.braced ? spelled(a) : a.texts;
  return words.length > a.texts.length ? words.map((text) => ({ ...a, texts: [text], braced: false })) : [a];
}
const SENDS = /(^|[^a-z])(deploy|releas\w*|publish|destroy|provision|production|promote|roll(out|back)|terraform|teardown|ship|prod|push|upload)/i;
/** Names of scripts and targets that only build or check, also for production. */
const LOCAL_NAME = /^(build|test|lint|check|compile|bundle|typecheck|start|dev|serve|preview|clean|format|watch|pre)(?!.*(deploy|publish|releas|upload|push|ship))/i;
/** Tests of a deploy or release, and what is only said about one: `test:deploy`, `release-notes`. */
const TAME = /^(tests?|checks?|lint|verify|validate|e2e|unit|spec|typecheck):(?!.*(and|then))|[-_:.](notes?|changelog|check|status|verify|validate|lint|plan|diff|dry-?run)$/i;
/** A script whose name starts with deploy, publish or release, also deploy_app.sh and deployProd.sh; only a name about reporting, such as publish_metrics.py, is left out. */
const SCRIPT_NAME = /(^|\/)([Dd]eploy|[Pp]ublish|[Rr]elease)(?![a-z])[^/]*$/;
const REPORTING = /^(deploy|publish|release)[-_.]?(metrics?|stats?|statistics|reports?|summary|summaries|notes?|changelog|history|logs?|status|info|list|diff|plan)(?![a-z])(?!.*(\bto\b|and|then|prod|live|push|upload))/i;
const risky = (name: string) => SENDS.test(name) && RISKY_TARGET.test(name) && !LOCAL_NAME.test(name) && !TAME.test(name) && !/[./]/.test(name);
/** Programs that take such a word as a name to look for: `vitest deploy`. */
const NAMES_ONLY = /^(vitest|jest|mocha|ava|pytest|playwright|cypress|tsc|eslint|prettier|npm|pnpm|yarn|bun|make|gmake|just|task|rake|brew|cd|rm|open|code|sudo|docker|gh|glab)$/;
const REMOTE_HOST = /^(?:[\w.-]+@)?[\w-][\w.-]*:(?!\/\/|\\)/;

/** Variables that hold a login, and words for one in the arguments of a cloud tool. */
const SECRET_NAME = /(^|_)(TOKEN|SECRETS?|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY|CREDENTIALS?)(?!_(COUNTS?|LIMIT|LENGTH|LEN|SIZE|TTL|EXPIR\w*|FILE|PATH|DIR|NAME|TYPE|USAGE|USED|TOTAL|BUDGET|MAX|MIN)(_|$))(_|$)/i;
const KEY_FILE = /(^|[/:])([\w-][\w.-]*\.(key|jks|keystore|kdbx|ppk)|(login|default|user)\.keyring|\.(pgpass|git-credentials|htpasswd|vault-token))$/;
/** The variables that a text prints, without those that only tell whether one is set, or how long it is. */
const variables = (text: string) => [...text.matchAll(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?!:?\+)[^}]*\})/g)].map((m) => m[1] ?? m[2]);
/** Keys, logins and sessions, by where they are. */
const PRIVATE = /^(\.(ssh|gnupg|aws|azure|kube|netrc|npmrc|pypirc|password-store|1password)(\/|$)|\.docker\/config\.json|\.config\/(gh|gcloud|op|hub|rclone|configstore)(\/|$)|\.paseo\/(daemon-keypair|config)\.json|\.copilot\/(config|mcp-[\w-]+)\.json|Library\/(Keychains|Cookies)(\/|$))/;
const secret = (path: string) => SECRET.test(path) || KEY_FILE.test(path) || (within(path, HOME) && PRIVATE.test(relative(HOME, path))) || /^\/Library\/Keychains/.test(path) || LINUX_STORES.test(path);
/** Password files and keyrings of Linux, whoever's home they are in, with their backups. */
const LINUX_STORES = /^\/(private\/)?etc\/(sudoers|master\.passwd|g?shadow|security\/opasswd|ssl\/private\/|ssh\/ssh_host_\w+_key$|wireguard\/|NetworkManager\/system-connections\/)|^\/var\/backups\/g?shadow|\/\.local\/share\/(keyrings|kwalletd)(\/|$)|^\/proc\/[^/]+\/environ$/;
const SECRETS = "reads or changes keys, passwords or other secrets";
/** Of inline code only the name is seen: it may read the file, or just look for the name. */
const NAMES_SECRETS = "names a file with keys, passwords or other secrets in a script";
/** A file or program in a folder of logins that holds none. */
const NO_LOGIN = /^(\.ssh\/(known_hosts|[\w-]+\.pub)|\.azure\/(commandIndex|extensionCommandTree|versionCheck)\.json|\.azure\/(bin|cliextensions)(\/(?![^/]*(token|key|secret|cred))[\w.@+-]+)*|\.kube\/cache\/discovery(\/[\w.-]+)*)$/;
/** Whether inline code does more with a name than hold or look for it: it opens or loads the file. */
const opens = (code: string, name: string) => new RegExp(`(\\bopen|Path|[fF]ile\\w*|\\bread\\w*|\\bload\\w*|\\bsource)\\s*\\(\\s*[^()\\n]{0,80}['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"\`]`).test(code);
const secrets = (files: readonly string[] = [], id: ReasonId = "secrets", why = SECRETS) =>
  stopped(id, why, !(files.length && files.every((f) => isAbsolute(f) && NO_LOGIN.test(relative(HOME, f)))));
/** In a temporary folder, after links and `..`, and not around the workspace or what a copy is kept apart from. */
function temporary(c: Context, path: string): boolean {
  if (!isAbsolute(path) || /[*?[$`]/.test(path)) return false;
  const at = real(path);
  return freeTemp(c, resolve(path)) && freeTemp(c, at) && ![c.root, ...(c.apart ?? [])].some((r) => within(real(r), at));
}
/** Paseo's own folder holds its settings, and Capsule's say of who decides: nobody but the user. */
const paseos = (path: string) => [MAIN, paseoHome()].some((home) => within(real(resolve(path)), real(home)));
const beyond = (c: Context, path: string) => stopped("outside", `changes or deletes ${shortPath(path)}, which is outside the workspace`, paseos(path) || !temporary(c, path));
/** This machine, on whatever port: the login stays here. A write there still stops, since the port could be the user's Paseo. */
const hereOnAnyPort = (url: string) => isLoopback(url.replace(/:(\$\w+|\$\{\w+\})(?=\/|$)/, ""));
/** Headers that carry a login. */
const LOGIN_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|apikey|x-auth-token|private-token|x-gitlab-token|cookie):/i;
const REMOVERS = /^(rm|rmdir|unlink|shred|trash|trash-cli|srm|rimraf|del|del-cli)$/;
/** On a server or in a container, where nothing is the workspace, these delete for good by their own names. */
const DELETERS = /^(rm|rmdir|unlink|shred|srm|truncate|wipefs|dropdb|dropuser|mkfs(\..+)?)$/;
const HIDDEN = "runs hidden text: something is decoded and run at once, so nobody can read what it does";

/** The files of the team that an agent may read, but not change without the user. */
const HELD: Record<string, string> = {
  "team.toml": "changes .team/team.toml, which sets the team's limits and members",
  "team.local.json": "changes .team/team.local.json, which holds what you allowed for good (\"Always allow\") and which chats are the team's",
  "rules.md": "changes .team/rules.md, the rules of this team",
};
const RECORDS = "changes Capsule's own records in .team/run, such as whether a review passed";
/** A hard link is one of the team's files under another name; no path tells. */
function linked(team: string, path: string): string | undefined {
  try {
    const it = statSync(path, { throwIfNoEntry: false });
    if (!it?.isFile() || it.nlink < 2) return;
    const is = (other: string) => { const s = statSync(other, { throwIfNoEntry: false }); return s?.ino === it.ino && s.dev === it.dev; };
    const held = Object.keys(HELD).find((name) => is(join(team, name)));
    if (held) return HELD[held];
    const run = join(team, "run");
    if (existsSync(run) && readdirSync(run, { recursive: true, encoding: "utf8" }).some((name) => is(join(run, name)))) return RECORDS;
  } catch { /* a word of a command that names no file */ }
}
/** Why one of the paths a command or a tool changes is the team's own to change. */
export function teamFile(c: Context, paths: readonly string[]): string | undefined {
  // In a worktree the team is the main folder's, one of the places it is kept apart from.
  for (const p of paths) for (const x of [p, real(p)]) for (const root of [c.root, c.alias ?? c.root, ...(c.apart ?? [])]) {
    // Without regard to case, as on the usual disk of a Mac.
    const [folder, ...inside] = relative(root.toLowerCase(), x.toLowerCase()).split("/");
    // A pattern stands for a hidden folder only if it begins with the dot.
    const may = (part: string, name: string) => !part.includes("\n") && standsFor(part, name);
    if (inside.length && folder.startsWith(".") && may(folder, ".team")) {
      if (may(inside[0], "run")) return RECORDS;
      const held = inside.length === 1 ? Object.keys(HELD).find((name) => may(inside[0], name)) : undefined;
      if (held) return HELD[held];
    }
    const other = linked(join(root, ".team"), x);
    if (other) return other;
  }
}

/** The file `.git` of a worktree says which repository it belongs to. */
const linkFile = (c: Context, path: string) => !!c.apart && (path === join(c.root, ".git") || path === join(c.alias ?? c.root, ".git"));

/** The names that git runs from a folder that `core.hooksPath` points to, where other files may lie too. */
const HOOK_NAME = /^(applypatch-msg|pre-applypatch|post-applypatch|pre-commit|pre-merge-commit|prepare-commit-msg|commit-msg|post-commit|pre-rebase|post-checkout|post-merge|pre-push|pre-receive|update|proc-receive|post-receive|post-update|reference-transaction|push-to-checkout|pre-auto-gc|post-rewrite|post-index-change|fsmonitor-watchman|sendemail-validate)$/i;
/** `core.hooksPath` as the repository's own config sets it: the last value in `[core]`. In a worktree, `.git` is a file that leads to that config. */
function hooksPathOf(root: string): string[] {
  try {
    let dir = join(root, ".git");
    if (statSync(dir).isFile()) {
      const own = resolve(root, readFileSync(dir, "utf8").replace(/^gitdir:/, "").trim()), common = join(own, "commondir");
      dir = existsSync(common) ? resolve(own, readFileSync(common, "utf8").trim()) : own;
    }
    let core = false, path: string | undefined;
    for (const line of readFileSync(join(dir, "config"), "utf8").split("\n")) {
      const section = /^\s*\[([^\]]*)\]/.exec(line);
      if (section) core = section[1].trim().toLowerCase() === "core";
      const set = core && /^\s*hookspath\s*=\s*"?([^"#;]*)/i.exec(line.slice(section?.[0].length ?? 0));
      if (set) path = set[1].trim();
    }
    return path ? [path] : [];
  } catch { return []; }
}
/** A hook runs later, at a commit or a push, and nobody is asked then. One outside the workspace waits as any change there does. */
export function hookWritten(c: Context, paths: readonly string[]): Stop | undefined {
  if (!paths.length) return;
  const roots = [c.root, c.alias ?? c.root, ...(c.apart ?? [])];
  // Read from the file: asking git for every change would start a process each time.
  const folders = roots.flatMap(hooksPathOf).flatMap((dir) => roots.map((root) => resolve(root, dir.replace(/^~(?=\/|$)/, HOME))));
  const at = paths.flatMap((p) => [p, real(p)]).find((p) => roots.some((r) => within(p, r))
    && ((/\/\.git(\/(modules|worktrees)\/.+?)?\/hooks(\/|$)/i.test(p) && !p.endsWith(".sample")) || folders.some((dir) => p === dir || (within(p, dir) && HOOK_NAME.test(basename(p))))));
  return at ? stopped("git-hook", `writes a git hook, which runs later without asking (${shortPath(at)})`) : undefined;
}

/** Files that a tool reads or changes directly. */
export function stopAt(c: Context, paths: readonly string[], changes: boolean): Stop | undefined {
  const all = paths.map((p) => resolve(c.cwd, p));
  if (all.some(secret)) return secrets(all.filter(secret));
  const held = changes ? teamFile(c, all) : undefined;
  if (held) return stopped("team-files", held);
  const hooked = changes ? hookWritten(c, all) : undefined;
  if (hooked) return hooked;
  const mine = (p: string) => (within(p, c.root) || within(p, c.alias ?? c.root) || freeTemp(c, p)) && !linkFile(c, p), out = changes ? all.flatMap((p) => [p, real(p)]).find((p) => !mine(p)) : undefined;
  return out ? beyond(c, out) : undefined;
}

/** A name or pattern of files with keys. */
const keyName = (a: string) => SECRET.test(a) || KEY_FILE.test(a.replace(/^\*/, "x")) || matchesKeys(a);
/** A search's filter for file names that names files with keys. One that begins with `!` leaves them out; `.*`, which only happens to take them in, names none. */
const keyGlob = (glob: string) => !glob.startsWith("!") && braces(glob).some((a) => [a, a.split("/").pop()!.replace(/\*+$/, "")].some((n) => SECRET.test(n) || KEY_FILE.test(n.replace(/^\*/, "x"))));
const HOME_SEARCH = "reads your whole home folder, with keys and passwords";
/** What a provider's own reading or search tool reaches: `searches` reads what is in the files, `glob` narrows which. */
export function readStop(c: Context, paths: readonly string[], searches: boolean, glob?: string): Stop | undefined {
  const named = stopAt(c, paths, false);
  if (named) return named;
  if (glob !== undefined && keyGlob(glob)) return secrets();
  return searches && paths.some((p) => within(HOME, resolve(c.cwd, p))) ? stopped("home-read", HOME_SEARCH) : undefined;
}
/** What earlier parts of a command found out, for later parts that take it from a pipe, a variable or a substitution. */
type Before = { text: string; /** The command without its here-documents, where ssh gets one. */ head?: string; /** A place outside. */ looked?: string; /** The processes of the user's Paseo. */ hunted?: boolean; /** Paseo's processes that the filters behind `ps` keep. */ lined?: Proc[]; /** Files with keys. */ sought?: boolean; /** The environment. */ dumped?: boolean; /** A printed text. */ said?: string; /** The team's files that a find lists. */ listed?: string[] };
/** `lost`: the folder, known only to the shell, of the command that started this one. */
type Inside = Context & { fed?: boolean; lost?: string };
/** Why a command waits: the first reason, which is the one that is shown. */
export const stopIn = (text: string, c: Inside, depth = 0): string | undefined => stopsIn(text, c, depth)[0]?.why;
/** Every reason of every part. */
export function stopsIn(text: string, c: Inside, depth = 0): Stop[] {
  const found: Stop[] = [], seen = new Set<string>();
  const add = (s: Stop) => { const key = `${s.why}\n${s.user}\n${!!s.local}`; if (!seen.has(key)) { seen.add(key); found.push(s); } };
  const before: Before = { text };
  // What ssh is given in a here-document runs on the other machine, not on this one.
  const head = takeHeredocs(text)?.head;
  if (head && /(^|[;&|(\n])\s*(ssh|mosh)\s/.test(head)) before.head = head;
  const changed: string[] = [], inner: Inside = { ...c, changed };
  follow(text, inner, (p) => {
    const own = [...stop(p, inner, depth, before)];
    weigh(p, own, inner, depth, text);
    // The top folder of `/$a` does not exist, so no other rule sees it as a place. A delete that waits for the user already keeps its words.
    if (!own.some((s) => s.user && /^(outside|clone)$/.test(s.id))) own.push(...atRoot(p).map((x) => beyond(c, resolve(x))));
    const stake = atStake(p);
    // Only where the delete itself waits: its stop names the path, or says that the place is not known.
    if (stake) for (const s of own) if (/^(place-unknown|clone)$/.test(s.id) || (s.id === "outside" && (stake.root || s.why.includes(shortPath(stake.path))))) s.stake ??= stake.words;
    for (const s of own) add(s);
    // `[p]aseo` is how people keep grep from finding itself.
    const { program, step: { plain } } = p, line = plain.join(" ").replace(/\[(\w)\]/g, "$1");
    before.looked ??= p.refs[0] ?? p.strayed;
    if (program === "find") before.listed = [...(before.listed ?? []), ...findReaches(p, c, false)];
    before.hunted ||= (/^(lsof|fuser|ss|netstat)$/.test(program) && /6767/.test(line)) || (/^(pgrep|pidof)$/.test(program) && /paseo|6767/i.test(line)) || (/^([ef]?grep|rg|awk)$/.test(program) && /paseo|6767/i.test(line) && /\b(ps|lsof|netstat|ss)\b/.test(text)) || p.refs.some((x) => x === join(MAIN, "paseo.pid")) || (/^(pgrep|pidof|ps)$/.test(program) && !!named(program, p.args, ownProcesses())?.length);
    if (/^([ef]?grep|rg|[gmn]?awk)$/.test(program) && p.fed && /\bps\b/.test(text)) before.lined = grepped(program, p.args, before.lined ?? ownProcesses()) ?? before.lined;
    before.sought ||= /^(find|fd|ls|locate|mdfind)$|^git$/.test(program) && (p.sub === undefined || p.sub === "ls-files") && plain.some(keyName);
    before.dumped ||= (program === "printenv" && !plain.some((a) => !a.startsWith("-"))) || /^(set|export( -p)?|declare -[xp]+)$/.test(`${program} ${line}`.trim()) || /\bexec\b.*\s(printenv|env)$/.test(line);
    if (p.prints || program === "cat") before.said = p.prints ? plain.filter((a, i) => i || !/^-[neE]+$/.test(a)).join(" ") : undefined;
    // A lookup prints where the names are, and a shell behind the pipe runs that.
    if (program === "command" || program === "which") before.said = plain.filter((a) => !a.startsWith("-")).join("\n");
  });
  if (runsDecoded(text)) add(stopped("hidden", HIDDEN));
  c.changed?.push(...changed);
  const hooked = depth ? undefined : hookWritten(c, changed);
  if (hooked) add(hooked);
  // The card shows the first reason, so what is at stake is said there.
  const stake = found.find((s) => s.stake)?.stake;
  if (stake && !found[0].why.includes(stake)) found[0] = { ...found[0], why: `${found[0].why}. ${stake}`, stake };
  return found;
}

/** The paths that a remover, or a `find` that deletes, is given. */
function deleted(p: Part, written = (_: Part["args"][number]) => true): string[] {
  const plain = p.step.plain, find = p.program === "find";
  if (find ? !plain.some((a, i) => a === "-delete" || (/^-(exec|execdir|ok|okdir)$/.test(a) && REMOVERS.test(plain[i + 1] ?? ""))) : !REMOVERS.test(p.program)) return [];
  let args = p.args;
  if (find) {
    // Its paths stand before its tests; only a few options can stand before them.
    const from = args.findIndex((a) => !/^-([HLPEXdsx]+|O\d*)$/.test(a.texts[0]));
    const rest = args.slice(Math.max(from, 0)), to = rest.findIndex((a) => /^[-(!]/.test(a.texts[0]));
    args = to < 0 ? rest : rest.slice(0, to);
  }
  return args.flatMap((a) => (a.texts[0].startsWith("-") || !written(a) ? [] : spelled(a)));
}
/** `/$a`: the path begins at the root with a variable that only the shell knows. Empty, it deletes from the root. */
const atRoot = (p: Part) => deleted(p, (a) => !a.literal).filter((f) => /^\/+\$(\w+|\{\w+\})/.test(f));

const SHELL_VARIABLE = /\$(?:\w+|\{\w+\})/g;
/** A delete whose path has variables that only the shell knows, at its end or at the root: what it takes if they are empty. */
function atStake(p: Part): { path: string; words: string; root?: boolean } | undefined {
  const says = (names: string[], what: string) => `If ${names.join(" and ")} ${names.length > 1 ? "are" : "is"} empty, this deletes ${what}.`;
  const taken = (path: string, all: boolean) => (all ? `everything in ${shortPath(path)}` : `the whole folder ${shortPath(path)}`);
  for (const file of atRoot(p)) {
    const left = file.replace(SHELL_VARIABLE, "");
    if (/[$`]/.test(left)) continue;
    const at = resolve("/", left), all = at.endsWith("/*"), rest = all ? at.slice(0, -2) || "/" : at;
    return { path: resolve(file), root: true, words: says([...new Set(file.match(SHELL_VARIABLE))], all || rest === "/" ? taken(rest, all) : shortPath(rest)) };
  }
  for (const file of deleted(p)) {
    // A variable alone names nothing when it is empty.
    if (!/\/\$(\w+|\{\w+\})\/?\*?$/.test(file)) continue;
    // `outside` writes `~` out; inside the workspace it gives nothing.
    const path = p.outside(file, true) ?? resolve(p.step.base, file), m = /^(.*?)((?:\/\$(?:\w+|\{\w+\}))+)\/?(\*)?$/.exec(path);
    if (!m || /[$`]/.test(m[1])) continue;
    const names = m[2].split("/").slice(1);
    return { path, words: says(names, taken(m[1] || "/", !!m[3])) };
  }
}

/** Whether the words of a stopped call, of the package script it runs or of its command for another machine name a danger. */
function weigh(p: Part, found: Stop[], c: Inside, depth: number, whole: string): void {
  const { program } = p, plain = p.step.plain, first = found.find((s) => !s.local);
  const reaches = found.some((s) => s.id === "other-machine" || s.id === "cloud" || s.id === "deploy");
  // What a push does is told by what it sends, not by the names of branches. One that is the user's already may still have to say that it deletes there.
  if (!first || (first.user && !reaches) || program === "git") return;
  const words = operands(plain).map((w) => w.text), manager = /^(npm|pnpm|yarn|bun)$/;
  const file = manager.test(program) || RUNNERS.has(program) ? undefined : SHELLS.has(program) || RUNTIMES.has(program) ? scriptOf(plain) : p.path;
  const names = manager.test(program) || RUNNERS.has(program) ? words.filter((w) => !w.includes("=")) : [basename(file ?? program).replace(/\.\w+$/, "")];
  // A file in the workspace does not count as publishing by its name alone.
  let danger = dangerous(program, plain) || names.some((n) => dangerousName(file ? n.replace(/(?<![a-z])(publish|release)(?![a-z])/gi, "") : n));
  /** What deletes for good there, by the first program that does. */
  let erased: string | undefined;
  /** A shell script file of the workspace that the part runs: its text is sorted as a package script's is. */
  const opened = (program: string, plain: readonly string[], path: string | undefined, base: string, level: number) => {
    const source = /^(source|\.)$/.test(program), named = SHELLS.has(program) ? scriptOf(plain) : source ? plain[0] : path;
    if (!named || level >= 3) return;
    try {
      const file = resolve(base, named), stat = within(file, c.root) ? statSync(file, { throwIfNoEntry: false }) : undefined;
      if (!stat?.isFile() || stat.size > 1e6) return;
      const text = readFileSync(file, "utf8");
      if (!SHELLS.has(program) && !source && !/\.(sh|bash|zsh)$/.test(file) && !/^#!.*\b(ba|z|da|k)?sh\b/.test(text)) return;
      // Without its comments, and with its own folder written out where it asks for it.
      const code = text.replace(/^\s*#.*$/gm, "").replace(/\$\(\s*dirname\s+(--\s+)?"?\$(0|\{BASH_SOURCE(\[0\])?\})"?\s*\)/g, dirname(file));
      const args = SHELLS.has(program) || source ? plain.slice(plain.indexOf(named) + 1) : plain;
      // A call for testing does not run what the script keeps for production. Its first argument says which call it is.
      sorted(TEST_TARGET.test(args[0] ?? "") && !mentionsProduction(untitled(whole)) ? withoutProduction(code) : code, base, level + 1);
    } catch { /* the words are looked at below */ }
  };
  /** What a script's text would be the user's for, if it were typed as it stands. */
  const sorted = (script: string, base: string, level: number) => {
    try { danger ||= stopsIn(script, { ...c, cwd: base, allow: undefined, changed: undefined }, level).some((s) => s.user); } catch { /* the words are looked at below */ }
    danger ||= scriptDanger(script);
    read(script, [], 0, base, false, level);
  };
  /** The parts of a text that runs, here or elsewhere (`away`). A text that cannot be taken apart tells nothing more. */
  const read = (text: string, bodies: readonly string[], inside: number, base: string, away: boolean, level: number) => {
    try {
      follow(bodies.length && /^(sudo )?((ba|z|da)?sh( -s)?)?$/.test(text) ? bodies.join("\n") : text, { ...c, cwd: base }, (q) => {
        const at = /^((ba|z|da|k)?sh|su|runuser)$/.test(q.program) ? q.step.plain.findIndex((a) => /^(-[a-z]*c[a-z]*|--command)$/.test(a)) : -1;
        const remote = at >= 0 ? undefined : remoteCommand(q.program, q.step.plain), inner = at >= 0 ? q.step.plain[at + 1] : remote;
        const tool = (CLOUD.has(q.program) || DEPLOY.has(q.program)) && toolDanger(q.step.plain, onlyReads(operands(q.step.plain).map((w) => w.text)));
        const deletes = away ? erases(q.program, q.step.plain) : undefined;
        erased ??= deletes;
        if (tool || deletes || dangerous(q.program, q.step.plain) || (manager.test(q.program) && dangerousName(operands(q.step.plain).at(-1)?.text ?? ""))) danger = true;
        if (inner !== undefined && inside < 3) read(inner, q.bodies, inside + 1, base, away || remote !== undefined, level);
        if (!away) opened(q.program, q.step.plain, q.path, q.step.base, level);
      });
    } catch { /* the words above are all there is */ }
  };
  const script = manager.test(program) ? scriptsOf(program, p.step.base)[words[words[0] === "run" || words[0] === "run-script" ? 1 : 0] ?? ""] : undefined;
  if (typeof script === "string") sorted(script, p.step.base, depth + 1);
  opened(program, plain, p.path, p.step.base, depth);
  if (reaches) {
    const remote = remoteCommand(program, plain);
    // A here-document that ssh gets is what runs on the other machine.
    const bodies = p.bodies.length || !/^(ssh|mosh)$/.test(program) || !/^(sudo )?((ba|z|da)?sh( -s)?)?$/.test(remote ?? "") ? p.bodies : (takeHeredocs(whole)?.bodies ?? []);
    if (remote !== undefined || bodies.length) read(remote ?? "", bodies, 0, p.step.base, true, depth);
  }
  // These reach another machine by themselves: a copy that deletes there, and container tools pointed at one.
  const copies = program === "rsync" && REMOTE_HOST.test(operands(plain, PLACES.rsync).at(-1)?.text ?? "");
  const itself = copies || (first.id === "cloud" && /^(docker|docker-compose|podman)$/.test(program)) ? erases(program, plain) : undefined;
  if (itself) { erased ??= itself; danger = true; }
  // The card and the record say that it deletes, and where.
  if (erased && /^(other-machine|cloud|deploy)$/.test(first.id)) first.why = deletesThere(program, plain, erased, p.settings.find((s) => s.name === "DOCKER_HOST")?.values?.[0] ?? p.known("DOCKER_HOST")?.[0]);
  if (danger) first.user = true;
}

/** What deletes for good by its plain words on a server or in a container. */
function erases(program: string, plain: readonly string[]): string | undefined {
  if (DELETERS.test(program)) return program;
  if (program === "find" && plain.includes("-delete")) return "find -delete";
  if (program === "dd" && plain.some((a) => /^of=(?!\/dev\/null$)/.test(a))) return "dd";
  if (program === "rsync" && plain.some((a) => /^--(del|delete(-[a-z]+)*)$/.test(a)) && !plain.some((a) => /^(--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/.test(a))) return "rsync --delete";
  const down = plain.indexOf("down"), composes = /^(docker|podman)-compose$/.test(program) || (/^(docker|podman)$/.test(program) && plain.slice(0, down).includes("compose"));
  if (composes && down >= 0 && plain.slice(down).some((a) => /^(-v|--volumes)(=true)?$/.test(a))) return "docker compose down -v";
}

/** "deletes on web (rm, over ssh)": the server or container as far as the call names it. */
function deletesThere(program: string, plain: readonly string[], what: string, dockerHost?: string): string {
  const value = (flag: RegExp) => { const i = plain.findIndex((a) => flag.test(a)); return i < 0 ? undefined : plain[i].includes("=") ? plain[i].slice(plain[i].indexOf("=") + 1) : plain[i + 1]; };
  /** The first word from `from` that is no option and no option's value. */
  const operand = (from: number, takesValue: RegExp) => { let i = from; while (i < plain.length && plain[i].startsWith("-")) i += takesValue.test(plain[i]) ? 2 : 1; return plain[i]; };
  const container = /^(kubectl|oc|docker|podman)$/.test(program) && plain.includes("exec");
  const where = program === "ssh" || program === "mosh" ? operand(0, /^-[bcDEeFIiJLlmOoPpQRSWw]$/)
    : container ? operand(plain.indexOf("exec") + 1, /^(-n|-c|-e|-u|-w|--namespace|--container|--context|--env|--user|--workdir|--index)$/)
      : program === "rsync" ? operands(plain, PLACES.rsync).at(-1)?.text.split(":")[0]
        : /^(docker|docker-compose|podman)$/.test(program) ? (value(/^(-H|--host)(=|$)/) ?? dockerHost)?.replace(/^\w+:\/\//, "")
          : program === "heroku" || /^fly(ctl)?$/.test(program) ? value(/^(-a|--app)(=|$)/)
            : program === "az" ? value(/^(-n|--name)(=|$)/)
              : program === "gcloud" && plain.includes("ssh") ? operand(plain.indexOf("ssh") + 1, /^--(zone|project)$/) : undefined;
  const how = program === "ssh" ? "over ssh" : `through ${program}${container ? " exec" : ""}`;
  return `deletes ${container ? "in" : "on"} ${where ?? "another machine"} (${what}${program === "rsync" || /^(docker|docker-compose|podman)$/.test(program) && !container ? "" : `, ${how}`})`;
}

function* stop(p: Part, c: Inside, depth: number, before: Before): Generator<Stop> {
  step();
  const { program, sub } = p, plain = p.step.plain, looked = before.looked;
  const lost = p.adrift ?? (p.step.base === c.cwd ? c.lost : undefined);
  // What another program starts runs in the same folder, and behind `xargs` or `parallel` gets words from them.
  const nested = (text: string | undefined, fed = false) => (text !== undefined && depth < 5 ? stopsIn(text, { ...c, cwd: p.step.base, lost, fed: fed || c.fed || p.step.piped || program === "parallel" }, depth + 1) : []);
  const outside = (words: readonly string[]) => words.map((w) => p.outside(w, true)).find(Boolean), after = (flag: RegExp) => plain.flatMap((a, i) => (flag.test(a) ? [a.includes("=") ? a.slice(a.indexOf("=") + 1) : plain[i + 1] ?? ""] : []));
  const changes = (words: readonly string[], bytes = false) => {
    const paths = words.map((w) => resolve(p.step.base, w));
    c.changed?.push(...paths);
    // Through a link that leads out. These programs change the link itself.
    const behind = (path: string) => (/^(rm|unlink|mv|ln)$/.test(program) ? real(dirname(path)) : real(path));
    // Writing bytes into a stream changes no file. Deleting it, moving it or changing its mode changes the entry.
    const entry = bytes ? [] : paths.filter(isStream);
    return [...entry, ...words.map((w) => p.outside(w, true)).filter((x): x is string => !!x), ...paths.filter((x) => linkFile(c, x)), ...paths.filter((x) => c.apart || within(x, c.root)).map(behind).filter((x) => !within(x, c.root) && !freeTemp(c, x) && !isStream(x))];
  };
  const files = p.args.flatMap((a) => (a.texts[0].startsWith("-") ? [] : spelled(a))), words = operands(plain).map((w) => w.text), verbs = words.slice(0, 3), looks = looksOnly(program, plain) && !(program === "az" && words[0] === "rest" && !asksHelp(program, plain))
    // `kubectl options` is harmless only as it is written: not where a variable could give another word.
    && !(/^(kubectl|oc)$/.test(program) && plain.join() === "options" && !p.args.every((a) => a.literal));
  /** It takes something from a pipe, a variable or a substitution. */
  const takes = p.step.piped || p.args.some((a) => a.open);

  // Your own Paseo.
  yield* fromContainer(p, nested);
  if (program === "paseo") { const own = ownPaseo(p, plain, verbs, looks); if (own) yield stopped("paseo-own", own); return; }
  if (/^git-(push|send-pack|http-push)$/.test(program)) yield* nested(["git", program.slice(4), ...plain].map(quote).join(" "));
  const alias = program === "git" ? aliasOf(p, c.cwd, before.text) : undefined;
  if (alias === null || (alias && depth >= 4)) yield stopped("git-alias", `runs a git command that may be an alias, which cannot be read (git ${sub})`);
  else if (alias) {
    for (const s of stopsIn(alias.text, { ...c, cwd: alias.cwd, lost, fed: c.fed || p.step.piped }, depth + 1)) yield { ...stopped(s.id, `${s.why}, through the git alias ${sub}`, s.user), ...(s.byTarget ? { byTarget: true as const } : {}), ...(s.unaimed ? { unaimed: true as const } : {}) };
  }
  const aims = p.settings.find((s) => /^(M0|PASEO)_\w+$/.test(s.name) && s.values?.some((v) => PORT.test(v) || within(resolve("/", v), MAIN)));
  if (aims) yield stopped("paseo-own", `points a command at your own Paseo (${aims.name})`);
  const line = plain.join(" "), kills = /^(kill|pkill|killall|kill-port|killport|fkill|skill)$/.test(program) || (program === "fuser" && plain.some((a) => /^-[a-zA-Z]*k|^--kill$/.test(a)));
  // `-1` behind the signal is every process of the user.
  const all = program === "kill" && plain.indexOf("-1", 1) > 0, byName = /^(pkill|killall|skill|fkill)$/.test(program) && !!named(program, p.args, ownProcesses())?.length;
  if (kills && (all || byName || p.args.some((a) => !a.open && a.texts.some((t) => /paseo|(^|\D)6767(\D|$)/i.test(t))) || plain.includes(mainPid() ?? "-") || (takes && (before.hunted || !!before.lined?.length)))) yield stopped("paseo-own", "stops your own Paseo");
  if (/^(osascript|launchctl|systemctl|service|brew)$/.test(program) && /paseo/i.test(line) && /\b(quit|kill|close|stop|restart|kickstart|bootout|unload|disable|remove)\b/i.test(line)) yield stopped("paseo-own", "stops your own Paseo");

  // What cannot be undone: the scheduled jobs and services of the machine.
  if (program === "crontab" && !(plain.some((a) => /^(-[a-zA-Z]*[lh]|--(help|version))$/.test(a)) && !plain.some((a) => /^-[a-zA-Z]*[re]/.test(a)))) yield stopped("machine", "changes this machine (crontab replaces or removes your scheduled jobs)");
  if (program === "launchctl" && /^(unload|remove|bootout)$/.test(words[0] ?? "") && !looks) yield stopped("machine", `changes this machine (launchctl ${words[0]})`);
  // In a folder that only the shell knows, a relative name may be anything.
  if (lost && ((REMOVERS.test(program) && (!files.length || files.some((f) => !/^[/~]/.test(f)))) || (program === "find" && plain.includes("-delete") && !/^[/~]/.test(plain[0] ?? "")))) yield stopped("delete-unknown-folder", `deletes in a folder that only the shell knows (${program})`);

  const inputs = [...p.targets, ...p.inputs].map((t) => p.outside(t) ?? resolve(p.step.base, t)).filter(secret);
  if (inputs.length) yield secrets(inputs);
  // Secrets. A pattern to search for and a commit message are only text, and some commands only tell whether a file is there.
  const names = /^(ls|stat|test|\[|\[\[|basename|dirname|realpath)$/.test(program) || (sub !== undefined && /^(check-ignore|check-attr|ls-files|status)$/.test(sub));
  const there = inContainer(p), here = p.args.filter((a) => !there.has(a));
  if (!p.prints && !names) {
    const pattern = /^(e|f|z)?grep$|^(rg|ag|sed|awk|gawk|jq|yq)$/.test(program) && !plain.some((a) => /^-[ef]$/.test(a)) ? files[0] : sub === "grep" && !plain.some((a) => /^-[ef]$/.test(a)) ? files[files.indexOf(sub) + 1] : undefined;
    const named = p.args.flatMap((a, i) => (there.has(a) || /^(-m|--message|-name|-iname|-path|-e|--include|--exclude|--glob|-g)$/.test(plain[i - 1] ?? "") || /^--(message|include|exclude|glob)=/.test(plain[i]) || (a.data && RUN.test(program)) ? [] : spelled(a))).filter((t) => t !== pattern && !(/^(jq|yq)$/.test(program) && t.startsWith(".")));
    // Many programs read the file that is named after an `@`.
    const after = named.flatMap((t) => [t, ...t.split(/[=,]/)]).flatMap((t) => /^(?:-[a-zA-Z])?@(.+)$/s.exec(t)?.[1] ?? []);
    const full = (t: string) => p.outside(t) ?? resolve(p.step.base, t.replace(/^~(?=\/|$)/, HOME));
    const hit = [...[...named.flatMap((t) => [t, ...t.split(/[=,]/)]), ...after, ...p.targets].filter((t) => SECRET.test(t) || matchesKeys(t)).map(full), ...[...(there.size ? [] : p.refs), ...p.targets, ...[...named, ...after].flatMap((t) => p.outside(t) ?? [])].filter((t) => isAbsolute(t) && secret(t)), ...(/^(find|fd|touch|rm|openssl)$/.test(program) ? [] : [...(there.size ? [] : files), ...after].filter((t) => t !== pattern && !/\s/.test(t) && KEY_FILE.test(t)).map(full))];
    if (hit.length) yield secrets(hit);
  }
  // A search that is narrowed to files with keys reads them, without naming one as an argument.
  if (/^([ef]?grep|rg)$/.test(program) && !plain.includes("--files") && [...values(plain, program === "rg" ? "g" : "", "glob"), ...values(plain, "", "include"), ...values(plain, "", "iglob")].some(keyGlob)) yield secrets();
  const shows = p.prints || READERS.has(program), web = WEB.test(program) ? webRequest(program, plain) : undefined, away = !!web && plain.some((a) => /:\/\//.test(a) && !isLoopback(a));
  if (/^(security|op|pass|ssh-add|keychain|git-credential|doppler|infisical|secret-tool|kwallet-query|kwalletcli|kwalletcli_getpin|gopass|lpass|unshadow)$/.test(program) || (program === "getent" && /^g?shadow$/.test(words[0] ?? "")) || (program === "keyctl" && /^(print|pipe|read)$/.test(words[0] ?? "")) || (program === "systemd-creds" && /^(decrypt|cat)$/.test(words[0] ?? "")) || sub === "credential" || (/^gpg2?$/.test(program) && /--export-secret|--export-ssh-key/.test(line)) || (program === "openssl" && /^(rsa|pkey|ec|pkcs8|pkcs12)$/.test(words[0] ?? "") && !plain.includes("-pubout")) || (program === "printenv" && SECRET_NAME.test(line)) || (/^(npm|pnpm|yarn|cargo)$/.test(program) && /^(login|logout|token|adduser)$/.test(verbs[0] ?? "")) || (/^(npm|pnpm|yarn)$/.test(program) && /^config get .*(_auth|token|passw)/i.test(line))) yield secrets();
  // Printed, or sent to another machine. The Authorization header of a request that only reads is left to the check below.
  if ((p.prints || away) && p.args.some((a) => a.texts.some((t) => !(web && !web.sends && web.logins.some((h) => t.endsWith(h))) && variables(t).some((v) => SECRET_NAME.test(v) && !new RegExp(`\\b${v}=`).test(before.text))))) yield p.prints ? secrets() : stopped("password-sent", "sends a password or another secret to another machine");
  // A login that only the shell knows, in a header, to a machine that may be another one.
  if (web && !(web.urls.length && web.urls.every(hereOnAnyPort)) && values(plain, program === "curl" ? "H" : "", "header").some((h) => LOGIN_HEADER.test(h) && /\$[\w{(]|`/.test(h))) yield stopped("login-header", `sends a login from a variable to another machine (${program})`);
  if (before.dumped && /^([ef]?grep|rg|awk|sed)$/.test(program) && SECRET_WORD.test(line)) yield secrets();
  if (program === "find" && plain.some(keyName) && plain.some((a, i) => /^-exec(dir)?$/.test(a) && READERS.has(plain[i + 1] ?? "") && !/^(ls|stat|echo|wc|file)$/.test(plain[i + 1]))) yield secrets();
  if (before.sought && takes && shows && !/^(ls|find|fd|wc|basename|dirname|stat|echo|printf|realpath|sort|uniq|test|\[|file)$/.test(program)) yield secrets();
  const printed = (CLOUD.has(program) || DEPLOY.has(program) || FORGE.has(program)) && showsSecret(program, here.flatMap(writtenOut), p.step.piped || c.fed);
  // A count of tokens, such as MAX_TOKENS, is no secret: the request still waits, but not for the user because of it.
  if (printed) {
    const line = plain.join(" "), counts = SECRET_WORD.test(line) && !SECRET_WORD.test(line.replace(TOKEN_COUNT, ""));
    yield printed === true ? (counts ? { ...secrets(), user: false } : secrets()) : stopped("printed-unquoted", printed);
  }
  if ((/^([ef]?grep)$/.test(program) && plain.some((a) => /^-[a-zA-Z]*[rR]|^--recursive/.test(a))) || /^(rg|ag|tar|zip|rsync)$/.test(program) || (program === "cp" && plain.some((a) => /^-[a-zA-Z]*[rRa]/.test(a)))) if (p.places.some((r) => within(HOME, r)) || (p.strayed && within(HOME, p.strayed) && !p.places.length)) yield stopped("home-read", HOME_SEARCH);

  // Beyond this machine, unless the user has allowed it for good. In a nested command the folder is not certain.
  const grant = c.allow && !depth && !p.strayed && !(/^(kubectl|oc)$/.test(program) && /kubeconfig|kubectx|kubens/i.test(before.text)) && !p.settings.length && !p.step.piped ? narrow({ program, base: p.step.base, root: c.root, args: p.args.map((a) => ({ text: a.texts[0], open: a.open || a.texts.length > 1 })), stdin: p.inputs.length > 0 || p.bodies.length > 0 || p.input !== undefined }) : undefined;
  const granted = !!grant && c.allow!(grant), far = !granted && !!readsFar(p, c);
  if (!granted && !far) {
  if (/^(push|send-pack|http-push|send-email|imap-send)$/.test(sub ?? "") || (sub === "lfs" && verbs[1] === "push") || (sub === "subtree" && verbs[1] === "push") || (sub === "svn" && verbs[1] === "dcommit") || (sub === "p4" && verbs[1] === "submit")) {
    const { user, local, sends, production, unaimed } = pushed(p, before.text, c.root);
    // `send-pack` into the workspace that destroys nothing ran without a question, and still does.
    if (!(sub === "send-pack" && local && !user)) yield { ...stopped("push", `sends work to a remote (git ${sub})`, user || (!!production && !local)), local, sends, ...(unaimed ? { unaimed } : { byTarget: true as const }) };
  }
  if (/^(npm|pnpm|yarn|bun|cargo|poetry|uv|dotnet|mix|deno|gem|twine)$/.test(program) && /^(publish|unpublish|deprecate|owner|yank|deploy|nuget|hex\.publish|dist-tag|upload|push)$/.test(verbs[0] ?? "") && plain.filter((a) => /dry-run/.test(a)).join() !== "--dry-run") yield stopped("publish", `publishes (${program} ${verbs[0]})`);
  if (/^(npm|pnpm|yarn|bun)$/.test(program) || RUNNERS.has(program)) {
    // The script or the targets, not what is passed on to them.
    const own = operands(plain, program === "npm" ? NPM_TAKES : undefined).filter((w) => !/^\w+=/.test(w.text)), run = own.findIndex((w) => /^(run|run-script)$/.test(w.text));
    const target = (RUNNERS.has(program) ? own.filter((w, i) => w.sure || !i) : own.slice(run + 1, run + 2)).map((w) => w.text).find(risky);
    // Only npm's own publish knows --dry-run; `npm run publish --dry-run` runs the script.
    if (target && !(run < 0 && target === "publish" && plain.filter((a) => /dry-run/.test(a)).join() === "--dry-run")) yield stopped("by-name", `runs "${target}", which by its name publishes or deploys`);
  }
  const said = [...words, ...plain.filter((a) => a.startsWith("-") || /^(complete|internet|any|\*)$|\/0$/i.test(a))];
  if (CLOUD.has(program) && !looks && (LOCAL_CLOUD.test(program) ? sendsImage(p, plain, words) : plain.length)) {
    const reads = program !== "bq" && onlyReads(words);
    yield { ...stopped("cloud", `changes cloud resources (${program})`, !LOCAL_CLOUD.test(program) && toolDanger(said, reads)), ...(reads ? { reads: true as const } : {}) };
  }
  // These send a package to a registry.
  if (DEPLOY.has(program) && !looks && (!/^(lerna|changeset|gem|cap)$/.test(program) || SENDS.test(verbs.join(" ")))) yield stopped("deploy", `deploys or publishes (${program})`, /^(twine|semantic-release|release-it|goreleaser|np|changeset|lerna|gem|fastlane|gh-pages)$/.test(program) || toolDanger(said));
  if (FORGE.has(program) && !looks && plain.length && !(verbs[0] === "api" && !plain.some((a) => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(a))) && !(verbs[0] === "auth")) {
    // For a pull request or an issue only the branch it goes into can be production.
    const request = /^(pr|mr|issue|label)$/.test(words[0] ?? "");
    const into = request && values(plain, "B", "base", "target-branch").some(productionBranch);
    // Without a number the branch in hand says which request is merged, so it and its commit are compared before an allow.
    const inHand = /^(pr|mr)$/.test(words[0] ?? "") && words[1] === "merge" && operands(plain, /^(-R|--repo|-b|--body|-F|--body-file|-t|--subject|-A|--author-email|--match-head-commit)$/).length === 2;
    const sends = !inHand ? undefined : p.adrift ? NOT_ALL_READ : JSON.stringify([["symbolic-ref", "--quiet", "HEAD"], ["rev-parse", "HEAD"]].map((a) => gitIn(p.step.base, ...a)));
    yield { ...stopped("forge", `changes something on GitHub or another forge (${program} ${verbs.slice(0, 2).join(" ")})`, into || forgeDanger(plain, words)), sends, ...(request ? { byTarget: true as const } : {}) };
  }
  }
  if (/^(deploy|publish|release)$/.test(words[0] ?? "") && !NAMES_ONLY.test(program) && !READERS.has(program) && !WRITERS.has(program) && !RUNTIMES.has(program) && !SHELLS.has(program) && sub === undefined && !looks) yield stopped("deploy", `publishes or deploys (${program} ${words[0]})`);
  if ((/^(crane|pod)$/.test(program) && words.includes("push")) || (words[0] === "setup.py" && words.includes("upload"))) yield stopped("publish", `publishes (${program})`);
  // A script that says so by its name.
  const script = SHELLS.has(program) || /^(source|\.)$/.test(program) || RUNTIMES.has(program) ? (p.source === undefined ? (RUNTIMES.has(program) ? scriptOf(plain) : words[0]) : undefined) : p.path;
  if (script && SCRIPT_NAME.test(script) && !REPORTING.test(script.split("/").at(-1)!) && !TAME.test(script.replace(/\.\w+$/, "")) && !/(^|\/)(tests?|__tests__|spec)\//.test(script) && !plain.some((a) => /^--(dry-run|help|check|test)$/.test(a))) yield stopped("by-name", `runs ${script}, which by its name publishes or deploys`);
  if (DATABASE.has(program) && !/^(sqlite3|duckdb|bcp)$/.test(program)) {
    const set = ["PGHOST", "MYSQL_HOST", "DATABASE_URL", "REDIS_URL", "MONGO_URL", "MONGODB_URI"].flatMap((name) => p.settings.find((x) => x.name === name)?.values ?? p.known(name) ?? []);
    const hosts = [...values(plain, "h", "host", "uri", "url"), ...plain.flatMap((a) => (/:\/\//.test(a) ? [a] : /(?:^|\s)host(?:addr)?=(\S+)/.exec(a)?.[1] ?? [])), ...set], remote = hosts.some((h) => !!h && !isLoopback(h.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, "")) && !/^(localhost|127\.|\/|\[?::1)/.test(h));
    // Any other way to a remote psql or mysql is not a plain read, whatever the text says.
    const simple = !p.adrift && !p.args.some((a) => a.open || a.loose || a.glob || a.texts.length !== 1)
      && p.settings.every((s) => /^(PGPASSWORD|PGSSLMODE|PGHOST|PGPORT|PGUSER|PGDATABASE|PGCONNECT_TIMEOUT|MYSQL_PWD|MYSQL_HOST)$/.test(s.name))
      && !/\b(PSQLRC|PGOPTIONS|PGSYSCONFDIR|PGSERVICE\w*|MYSQL_HOME|HOME)=|\b(xargs|parallel)\b/.test(before.text)
      // Code that comes to mongosh as input.
      && !(/^mongo(sh)?$/.test(program) && (p.fed || c.fed || p.step.piped || p.inputs.length > 0 || p.bodies.length > 0 || p.input !== undefined || otherInput(before.text)))
      // An earlier part can write the file that is read after it was judged.
      && (p.earlier.every((e) => e.program === "cd") || !plain.some((a) => /^(-[a-zA-Z]*f|--file(=|$))/.test(a)));
    const database = () => stopped("database", `may change a remote database (${program})`, databaseDanger(program, before.text));
    if (!granted && remote && /^(psql|mysql)$/.test(program) && !plainRead(program, plain)) yield database();
    if (!granted && remote && /^mongo(sh)?$/.test(program) && !(simple && plainMongoRead(plain))) yield database();
    if (!granted && (remote && !/^(pg_dump|mongodump|mysqldump)$/.test(program) && (CHANGES_DATA.test(plain.join(" ")) || !/\bselect\b|\bfind\b/i.test(plain.join(" ")))) || (program === "prisma" && /^(migrate (deploy|reset)|db push)/.test(verbs.join(" ")))) yield database();
  }
  if (!granted && ((/^(ssh|sftp|mosh|telnet|lftp|ftp)$/.test(program) && files.length) || (/^(nc|ncat|netcat|socat)$/.test(program) && !plain.some((a) => /^-[a-zA-Z]*[zl]/.test(a)) && words.length > 0 && !isLoopback(words[0])))) yield stopped("other-machine", `works on another machine (${program})`);
  if (/^(mail|sendmail|ngrok|cloudflared)$/.test(program) || (!far && /^(scp|rsync)$/.test(program) && files.some((f) => REMOTE_HOST.test(f)))) yield stopped("other-machine", `sends something to another machine (${program})`);
  if (web) {
    const { sends, urls } = web;
    // What curl is given as addresses, where every option is known: a URL in what is sent is not one.
    const given = program === "curl" ? curlAddresses(plain) : undefined, to = given ?? urls;
    const env = () => c.env ?? { ...process.env, ...providerEnvs("copilot"), ...providerEnvs("claude") };
    // For curl the loopback exception needs every address known. A variable set in the command can reroute like an inherited one.
    const local = () => (program !== "curl" || (!!given?.length)) && to.every(isLoopback) && !detoured(program, plain)
      && !/\b((https?|all)_proxy|CURL_HOME|XDG_CONFIG_HOME|HOME|WGETRC)=/i.test(before.text) && !rerouted(program, plain, to, env());
    if (sends && !far && !local()) yield stopped("sends-data", `sends data to another machine (${program})`, /\bDELETE\b/.test(line) || urls.some(dangerousUrl));
    if (sends && urls.some((u) => /:6767([/?#]|$)/.test(u) || (hereOnAnyPort(u) && /:\$/.test(u) && /\b6767\b/.test(before.text)))) yield stopped("paseo-own", "sends a request to your own Paseo");
  }

  // The team's own files that are reached without being named: cleaned, found, listed to a program that removes, or unpacked over.
  const reached = [...reachedFiles(p, c), ...(p.step.piped && removes(program, plain) ? [...(before.listed ?? []), join(p.step.base, "x")] : [])];
  const own = reached.length ? teamFile(c, reached) : undefined;
  if (own) yield stopped("team-files", own);

  // Changes outside the workspace, or of all of it.
  const target = changes(p.targets, true);
  for (const x of target) yield beyond(c, x);
  if (REMOVERS.test(program)) {
    const out = changes(files);
    for (const x of out.length ? out : p.step.piped && looked ? [looked] : []) yield beyond(c, x);
    const whole = files.find((f) => { const path = resolve(p.step.base, f.replace(/(^|\/)\*$/, "$1.")); return within(c.root, path) || ((/\/\.(git|team)$/i.test(path)) && dirname(path) === c.root); });
    if (whole) yield stopped("workspace-deleted", `deletes the whole workspace or its git or team records (${whole})`);
  }
  const last = operands(plain, PLACES[program] ?? /^$/), inPlace = /^(sed|perl|yq)$/.test(program) && plain.some((a) => /^(-[a-zA-Z]*i|--in-?place)/.test(a));
  const list = /^(cp|ln|link|install|ditto|rsync)$/.test(program) ? [...(program === "rsync" ? [] : values(plain, "t", "target-directory")), ...(last.length > 1 ? spelled(p.args[last.at(-1)!.at]) : [])]
    // A script given with -e is text to run, also where it begins with a slash.
    : inPlace ? files.filter((f) => f && !values(plain, "e", "expression").includes(f)).slice(program !== "yq" && values(plain, "e", "expression").length ? 0 : 1)
    : /^[gmn]?awk$/.test(program) ? p.args.flatMap((a) => [...a.texts[0].matchAll(/print[^;}]{0,500}>\s*"([^"]+)"/g)].map((m) => m[1]))
    : program === "patch" ? values(plain, "d", "directory") : /^(chmod|chown|chgrp|chflags)$/.test(program) ? files.slice(1) : program === "dd" ? after(/^of=/) : /^(sqlite3|duckdb)$/.test(program) && CHANGES_DATA.test(line) ? files.slice(0, 1) : WRITERS.has(program) || (!READERS.has(program) && plain.some((a) => /^--(write|fix|in-place)$/.test(a))) ? files : [];
  // `sort` and `tree` are the readers that can write. For most tools -o is a file; for cloud tools it is a format.
  const outputs = READERS.has(program) && !/^(sort|tree)$/.test(program) ? [] : [...(CLOUD.has(program) || FORGE.has(program) || sub !== undefined ? [] : values(plain, "o", "output")), ...after(/^(--output-\w+|--out-?[dD]ir|--outfile|--out-file|--outDir)(=|$)/), ...(program === "wget" ? values(plain, "O", "output-document").concat(values(plain, "P", "directory-prefix")) : []),
    ...(sub === undefined ? [] : after(/^(-o|--output|--output-directory)(=|$)/))].filter((f) => !/^(-|json|yaml|table|wide|text)/.test(f));
  // `sed -i`, `mkdir` and `touch` on a stream are an empty step that agents write; they delete and move nothing.
  for (const x of [...changes(list, /^(tee|cp|dd|sed|mkdir|touch)$/.test(program)), ...changes(outputs, true)]) yield beyond(c, x);
  // Into a folder, what arrives has the source's name. What is inside a copied folder is not named at all, so it may be any of the team's files.
  if (/^(cp|mv|ln|link|install|ditto|rsync)$/.test(program)) {
    const flag = program === "rsync" ? [] : values(plain, "t", "target-directory"), given = last.flatMap((w) => spelled(p.args[w.at]));
    const from = flag.length ? given.filter((f) => !flag.includes(f)) : given.slice(0, -1), into = flag.length ? flag : given.slice(-1);
    const recursive = program === "rsync" || (program === "cp" && plain.some((a) => /^-[a-zA-Z]*[rRa]|^--(recursive|archive)$/.test(a)));
    // Case does not tell names apart on every disk.
    const held = Object.keys(HELD), named = (f: string) => basename(f).toLowerCase();
    const names = program === "ditto" || (recursive && from.some((f) => /(^|\/)\.{0,2}$/.test(f))) ? held : held.filter((n) => from.some((f) => standsFor(named(f), n)));
    if (from.some((f) => named(f) === ".team")) names.push(...held.map((n) => `.team/${n}`));
    if (from.some((f) => named(f) === "run")) names.push("run");
    // A moved folder takes the files in it along, and through a hard link one of the files is changed.
    const hard = program === "link" || (program === "ln" && !plain.some((a) => /^-[a-zA-Z]*s|^--symbolic/.test(a))) || (program === "cp" && plain.some((a) => /^-[a-zA-Z]*l|^--link$/.test(a)));
    // `ln a` alone links into the current folder.
    const sources = program === "mv" || hard ? (given.length === 1 ? given : from).map((f) => resolve(p.step.base, f)) : [];
    const replaced = teamFile(c, [...(hard ? sources : []), ...sources.map((f) => join(f, "team.local.json")), ...into.flatMap((d) => names.map((n) => resolve(p.step.base, d, n)))]);
    if (replaced) yield stopped("team-files", replaced);
  }
  // Through a link into Paseo's folder its settings can be written later by a path that looks like the workspace's.
  if (program === "link" || program === "ln" || (program === "cp" && plain.some((a) => /^-[a-zA-Z]*s|^--symbolic-link$/.test(a)))) {
    const to = files.at(-1) ?? "";
    const into = files.some((f) => /\$\{?PASEO_HOME\b/.test(f) || [p.step.base, dirname(resolve(p.step.base, to))].some((base) => {
      const at = resolve(base, f.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, HOME));
      return paseos(at) || within(HOME, at);
    }));
    if (into) yield stopped("paseo-own", "makes a link into your own Paseo");
  }
  if (program === "find" && plain.includes("-delete")) for (const x of changes(files.slice(0, 1)).filter(isStream)) yield beyond(c, x);
  const searched = program === "find" ? p.refs[0] ?? p.outside(files[0] ?? "", true) ?? p.strayed : undefined;
  if (program === "find" && plain.some((a) => /^-(delete|fprint\w*|fls)$/.test(a)) && searched) yield beyond(c, searched);
  const run = program === "find" ? plain.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a)) + 1 : 0;
  if (run && (searched && (WRITERS.has(plain[run]) || /^(rm|rmdir|unlink|shred|trash)$/.test(plain[run]) || (/^(sed|perl)$/.test(plain[run]) && plain.slice(run).some((a) => /^-[a-zA-Z]*i/.test(a)))))) yield beyond(c, searched);
  // `{} +` gets many file names at once, as behind `xargs`.
  if (run) yield* nested(plain.slice(run).filter((a) => !/^(\\?;|\+)$/.test(a)).map(quote).join(" "), plain.some((a, i) => a === "+" && plain[i - 1] === "{}"));
  if (p.step.piped && looked && (WRITERS.has(program) || inPlace)) yield beyond(c, looked);
  if (/^(tar|unzip)$/.test(program) && (program === "unzip" || plain.some((a) => /^-?[a-zA-Z]*x|^--extract/.test(a)))) { const into = changes(program === "tar" ? values(plain, "C", "directory") : values(plain, "d")); for (const x of into.length ? into : p.strayed ? [p.strayed] : []) yield beyond(c, x); }
  if (sub !== undefined) {
    if (/^(rm|mv|restore|checkout)$/.test(sub) && !plain.some((a) => /^(--cached|--staged|-S)$/.test(a))) changes(plain.includes("--") ? plain.slice(plain.indexOf("--") + 1) : sub === "checkout" ? [] : files.slice(files.indexOf(sub) + 1));
    const elsewhere = sub === "worktree" && /^(remove|move)$/.test(words[words.indexOf(sub) + 1] ?? "") ? outside(words.slice(words.indexOf(sub) + 2)) : undefined;
    if (elsewhere) yield beyond(c, elsewhere);
    const line = plain.slice(plain.indexOf(sub)).join(" "), repo = outside(after(/^(-C|--git-dir|--work-tree)(=|$)/)) ?? p.strayed;
    if (repo && !/^(status|diff|log|show|ls-files|ls-tree|ls-remote|rev-parse|rev-list|blame|grep|describe|shortlog|cat-file|merge-base|name-rev|for-each-ref|show-ref|diff-tree|diff-index|check-ignore|count-objects|fsck|version|help)\b/.test(line) && !GIT_LIST.test(line) && line) yield beyond(c, repo);
    if (sub === "config" && plain.some((a) => /^--(global|system)$/.test(a)) && !/ (--get|--list|-l|get|list)\b/.test(line)) yield stopped("git-settings", "changes your own git settings");
    const hooks = sub === "config" ? plain.findIndex((a) => /^core\.hookspath$/i.test(a)) : -1;
    if (hooks >= 0 && plain[hooks + 1] !== undefined && !/^(-|\/dev\/null$)/.test(plain[hooks + 1]) && !/ (--get\S*|--unset\S*|get|unset)\b/.test(line)) yield stopped("git-hook", "points git at other hooks, which run later without asking (core.hooksPath)");
  }
  /** It runs here, and not only as part of what another machine is sent. */
  const local = !before.head || new RegExp(`\\b${program}\\b`).test(before.head);
  if ((/^(mkfs(\..+)?|diskutil|shutdown|reboot|halt)$/.test(program) && !looks) || (local && administers(program, plain))) yield stopped("machine", `changes this machine (${program})`);

  if (c.apart && [...p.targets, ...list, ...outputs, ...(/^(rm|rmdir|unlink|shred|trash)$/.test(program) ? files : [])].some((f) => /[$`]/.test(f))) yield stopped("place-unknown", `changes a place that only the shell knows (${program})`, REMOVERS.test(program));
  const apart = apartStop(p, c);
  if (apart) yield stopped("clone", apart, deletes(p));

  // What starts something else.
  if (p.source !== undefined) {
    for (const code of p.source === null ? [...p.bodies, ...(p.input ? [p.input] : [])] : [p.source]) yield* inCode(c, code, program.startsWith("python"), p, nested);
    return;
  }
  if (SHELLS.has(program)) {
    const at = plain.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    yield* nested(at >= 0 ? plain[at + 1] ?? "" : p.input ?? (words.length ? undefined : before.said));
    return;
  }
  if (program === "eval" || program === "watch") { yield* nested(plain.filter((a) => program === "eval" || !/^(-\w+|[\d.]+)$/.test(a)).join(" ")); return; }
  if (/^(concurrently|run-p|run-s|npm-run-all)$/.test(program)) {
    for (const a of p.args) {
      if (a.data) yield* nested(a.texts[0]);
      else if (program !== "concurrently" && risky(a.texts[0])) yield stopped("by-name", `runs "${a.texts[0]}", which by its name publishes or deploys`);
    }
    return;
  }
  // The program that Paseo is, called by its file.
  const app = plain.findIndex((a) => /Paseo\.app\/|@getpaseo\/(cli|server)\//.test(a)), told = p.path && /Paseo\.app\//.test(p.path) ? 0 : app >= 0 && RUNTIMES.has(program) ? app + 1 : -1;
  if (told >= 0 && PASEO_COMMAND.test(plain[told] ?? "")) { yield* nested(["paseo", ...plain.slice(told)].map(quote).join(" ")); return; }
  if (p.prints) return;
  const started = nested(launched(program, plain, p.args.map((a) => a.data)));
  yield* started;
  if (/^(sudo|doas|pkexec|run0|su)$/.test(program) && local && !runsDecoded(before.text) && !started.some((s) => s.user) && !(program !== "su" && onlyLooks(plain, p.args.some((a) => a.open || a.glob || a.texts.length !== 1), { cwd: p.step.base, root: p.root }, c.env ?? process.env))) yield stopped("machine", `runs as administrator what Capsule does not know to only read (${program})`);
}
/** A Paseo command that runs in a container but is aimed at this machine's own Paseo waits like one typed here. */
function* fromContainer(p: Part, nested: (text: string) => Stop[]): Generator<Stop> {
  const plain = p.step.plain, aim = /host\.(docker|containers)\.internal:6767/;
  if (!/^(docker|docker-compose|podman|podman-compose|nerdctl)$/.test(p.program) || !plain.some((a) => aim.test(a))) return;
  const told = plain.flatMap((a) => /^(?:--env=)?((?:PASEO|M0)_\w+)=(.*)$/s.exec(a)?.slice(1, 3).join("=") ?? []).map((s) => `${s.slice(0, s.indexOf("="))}=${quote(s.slice(s.indexOf("=") + 1))} `).join("");
  for (let i = 0; i < plain.length; i++) {
    const text = plain[i].split("/").pop() === "paseo" ? ["paseo", ...plain.slice(i + 1)].map(quote).join(" ") : /^-[a-z]*c$/.test(plain[i]) && /(^|\/)(ba|z|da|k)?sh$/.test(plain[i - 1] ?? "") ? plain[i + 1] : undefined;
    if (text !== undefined) yield* nested(told + text).filter((s) => s.id === "paseo-own");
  }
}
/** Whether what a copy runs can delete. */
function deletes(p: Part): boolean {
  return REMOVERS.test(p.program) || (p.sub !== undefined && (/^(clean|rm|reset|gc|prune)$/.test(p.sub) || p.step.plain.some((a) => /^(-[a-zA-Z]*[dDf][a-zA-Z]*|--(delete|force|hard)|delete|remove|prune|drop|clear|expire)(=|$)/.test(a))));
}
/** Options with a value of programs whose last argument is the place they write to. */
const PLACES: Record<string, RegExp> = { install: /^(-[mogSB]|--(mode|owner|group|suffix))$/, rsync: /^(-[efBTM]|--(rsh|exclude|include|filter|exclude-from|include-from|files-from|log-file|bwlimit|timeout|chmod|chown|max-size|min-size|backup-dir|partial-dir|link-dest|compare-dest|copy-dest|port|password-file))$/, cp: /^(-S|--suffix)$/, ln: /^(-S|--suffix)$/ };

/**
 * The words of a plain `docker exec` that are the container's: its name, the values of -w and -e, and the command that runs in it.
 * None where the call reaches another docker host, has an option that is not known, or names this Mac. What the shell fills in is this Mac's.
 */
function inContainer(p: Part): ReadonlySet<Part["args"][number]> {
  const none = new Set<Part["args"][number]>(), plain = p.step.plain;
  if (!/^(docker|podman)$/.test(p.program) || plain[0] !== "exec" || ["DOCKER_HOST", "DOCKER_CONTEXT", "CONTAINER_HOST"].some((n) => p.settings.some((s) => s.name === n) || p.known(n))) return none;
  // The folder, user and variables that are set are the container's, also where they look like this machine's home, as /root does.
  const set = new Set<number>();
  let i = 1;
  for (; i < plain.length && plain[i].startsWith("-"); i++) {
    // A variable without a value is this Mac's, handed over.
    if (/^(-e|--env)$/.test(plain[i])) { if (!/^\w+=/.test(plain[++i] ?? "")) return none; set.add(i); }
    else if (/^(-u|-w|--user|--workdir)$/.test(plain[i])) set.add(++i);
    else if (/^(--env=\w+=|--(user|workdir)=).*$/s.test(plain[i])) set.add(i);
    else if (!/^(-[itd]+|--(interactive|tty|detach))$/.test(plain[i])) return none;
  }
  // Up to the container's name, the shell must not be able to make more words, which could be options.
  if (p.args.slice(1, i + 1).some((a) => a.braced || a.loose || a.glob)) return none;
  if (p.args.some((a, i) => a.texts.some((t) => (!set.has(i) && t.includes(HOME)) || t.startsWith("~") || t.includes("host.docker.internal")))) return none;
  return new Set(p.args.slice(1).filter((a) => !a.open));
}

/** Container tools work on this machine, unless they send an image away or are pointed at another one. */
function sendsImage(p: Part, plain: readonly string[], words: readonly string[]): boolean {
  const places = [...values(plain, "H", "host"), ...(p.settings.find((s) => s.name === "DOCKER_HOST")?.values ?? p.known("DOCKER_HOST") ?? [])];
  return words.slice(0, 3).some((v) => /^(push|login)$/.test(v)) || plain.some((a) => /^--push(=true)?$|(^|,)(type=registry|push=true)/.test(a)) || (p.program === "skopeo" && words.at(-1)?.startsWith("docker://") === true)
    || places.some((h) => /^(ssh|tcp|https?):\/\//.test(h) && !isLoopback(h.replace(/^\w+:\/\//, ""))) || (p.program === "docker" && /^(stack|service|swarm)$/.test(words[0] ?? ""));
}
const RUN = /^(git|node|bun|deno|python3?|ruby|perl|php|tsx|ts-node|sh|bash|zsh|eval|watch)$/;

const pidIn = (home: string): number | undefined => {
  try { return (JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as { pid?: number }).pid; } catch { return; }
};
const mainPid = () => pidIn(MAIN)?.toString();
/** The running Paseo and Capsule: the user's, and the one that runs this plugin. */
const ownProcesses = () => paseoProcesses([MAIN, paseoHome()].flatMap((home) => pidIn(home) ?? []));
/** The user's Paseo is the one a command reaches unless it names another. */
function ownPaseo(p: Part, plain: readonly string[], verbs: readonly string[], looks: boolean): string | undefined {
  if (looks || !verbs.length) return;
  const flag = (name: string) => { const i = plain.findIndex((a) => a === name || a.startsWith(`${name}=`)); return i < 0 ? undefined : plain[i].includes("=") ? plain[i].slice(name.length + 1) : plain[i + 1]; };
  const setting = (name: string) => p.settings.find((s) => s.name === name)?.values?.[0] ?? p.known(name)?.[0];
  const home = flag("--home") ?? setting("PASEO_HOME"), host = flag("--host") ?? setting("PASEO_HOST");
  const other = host !== undefined ? isLoopback(host) && !PORT.test(host) : home !== undefined && isAbsolute(resolve(p.step.base, home)) && !p.outside(home) && !home.includes("$");
  return other ? undefined : `changes your own Paseo (paseo ${verbs.slice(0, 2).join(" ")})`;
}

// ---------- inline code ----------
/** Whether a variable is set, or how long it is, is no secret. */
const VARIABLE = String.raw`(?:os\.)?(?:environ(?:\.get)?|getenv|process\.env|Bun\.env)[^\w\s]{1,3}\w+['"]?[\])]?`, ONLY_ASKS = new RegExp(String.raw`(?:!|\b(?:Boolean|bool|len)\()\s*${VARIABLE}|${VARIABLE}(?=\s*(?:\?(?![?.])|\.length\b|is (?:not )?None|[!=]==?))|(?<=\bif (?:not )?)${VARIABLE}`, "g");
/** What stands before a Python text that is a pattern of `re` or `rb'…'`, or one of the two texts of `.replace` (not `os.replace`, which renames). */
const PATTERN_HERE = /(?:\bre\.(?:compile|search|match|fullmatch|findall|finditer|split|subn?)\(\s*[rb]{0,2}|(?<!\bos)\.replace\(\s*(?:[rb]{0,2}(['"])(?:\\.|(?!\1)[^\\\n])*\1\s*,\s*)?[rb]{0,2}|(?<!(?:\bopen|Path|[fF]ile\w*|\bjoin)\(\s*)\b(?:rb|br))$/;
function* inCode(c: Context, code: string, python: boolean, p: Part, nested: (text: string) => Stop[]): Generator<Stop> {
  const quoted = [...code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)], texts = quoted.map((m) => m[2]), root = p.root;
  // `item.key` is a file only where it is used as one.
  const isFile = (s: string) => !/^[\w-]+\.key$/.test(s) || existsSync(resolve(p.step.base, s)) || [...code.matchAll(new RegExp(`(.{0,60})['"\`]${s.replace(".", "\\.")}['"\`]`, "g"))].some((m) => /(\bopen|Path|[fF]ile\w*|\bread\w*|(?<!['"]\.)\bjoin|\bresolve)\s*\([^()]*$|\/\s*$/.test(m[1]));
  // A file name may hold `|`, a backslash or a quote. In Python such a text is no file name only where it is plainly a pattern or text to replace.
  const unnamed = (s: string, before: string) => /\s/.test(s) || (python && /[|\\"'`]/.test(s) && !/^[~/.]/.test(s) && PATTERN_HERE.test(before));
  // A name given in parts, as `join(home, '.copilot', 'config.json')`, is put together two at a time, on a line that asks for the home folder or uses what one such line set.
  const homes = code.split("\n").flatMap((l) => (findsHome(l, python) ? [...l.matchAll(/(?:^|[;{]|\b(?:const|let|var)\s)\s*([A-Za-z_]\w*)\s*=(?!=)/g)].map((m) => m[1]) : []));
  const atHome = (l: string) => findsHome(l, python) || homes.some((name) => new RegExp(`(?<![\\w.'"])${name}(?![\\w'"])`).test(l));
  const found = [
    ...quoted.filter(({ 2: s, index }) => !unnamed(s, code.slice(0, index)) && (SECRET.test(s) || (KEY_FILE.test(s) && isFile(s)) || (/^[~/]/.test(s) && secret(s.replace(/^~/, HOME))))).map((m) => resolve(p.step.base, m[2].replace(/^~(?=\/|$)/, HOME))),
    ...code.split("\n").filter(atHome).flatMap((l) => [...l.matchAll(/['"`]\/?([^'"`\n]+)['"`]/g)].map((x) => x[1]).flatMap((x, i, all) => [join(HOME, x), ...(i ? [join(HOME, all[i - 1], x)] : [])]).filter(secret)),
    // A text that ends in one of these files is enough, however the script spells the folder before it (`f'{Path.home()}/…'`).
    ...[...code.matchAll(/[/}'"`]\.(copilot|docker)\/config\.json(?=['"`])/g)].map((m) => join(HOME, `.${m[1]}/config.json`)),
  ];
  // A file in the home folder, or one that the code opens, is a secret that is read; a name alone may only be looked for.
  if (found.length) {
    // A name alone may only be looked for; a file in a folder of logins, or one that the code opens, is read.
    const read = found.some((f) => (within(f, HOME) && PRIVATE.test(relative(HOME, f))) || quoted.some((m) => resolve(p.step.base, m[2].replace(/^~(?=\/|$)/, HOME)) === f && opens(code, m[2])));
    const stop = secrets(found, "secrets-in-code", NAMES_SECRETS);
    yield { ...stop, user: stop.user && read };
  }
  const shown = !python && p.step.plain.some((a) => /^(-\w*p|--print)$/.test(a)) ? `print(${code})` : code;
  for (const m of shown.matchAll(/\b(?:print|console\.\w+|(?:std(?:out|err))\.write)\s*\(/g)) if (argsAt(shown, m.index + m[0].length).parts.some((a) => [...a.replace(ONLY_ASKS, "").matchAll(/(?:environ(?:\.get)?|getenv|process\.env|Bun\.env)\W{1,4}(\w+)/g)].some((x) => SECRET_NAME.test(x[1])))) yield secrets();
  for (const { text, open } of written(code, python)) {
    // With an unknown end it is somewhere below its last whole folder.
    const path = open ? text.slice(0, text.lastIndexOf("/") + 1) : text;
    p.changed?.push(resolve(p.step.base, path));
    // In code, one folder name after a slash is more often a route or a piece of text than a place.
    const out = path && (p.outside(path, /^(\/[\w.@-]+){2,}\/?$/.test(path)) ?? (isAbsolute(path) && within(path, HOME) && !within(path, root) ? path : undefined));
    if (out && !(open && within(root, resolve(out)))) yield open ? { ...beyond(c, out), user: true } : beyond(c, out);
  }
  // Ruby, Perl and PHP are only searched for places outside next to a word that changes something.
  if (/^(ruby|perl|php)$/.test(p.program) && /unlink|\brm|rmdir|remove|write|delete|rename|\bmv\b|\bcp\b|open\b.*['"](>|[wa]\b)/.test(code)) {
    for (const x of texts) {
      const word = x.replace(/^(\$ENV\{['"]?HOME['"]?\}|#\{(ENV\[['"]HOME['"]\]|Dir\.home)\})/, "~").replace(/^>+\s*/, "");
      const out = p.outside(word, /^(\/[\w.@-]+){2,}$/.test(word));
      if (out) yield beyond(c, out);
    }
  }
  for (const what of started(code, python)) yield* nested(typeof what === "string" ? what : what.map((w) => (w.includes("$UNKNOWN") ? `"${w.replace(/["\\`]/g, "")}"` : quote(w))).join(" "));
  if (/\b(kill|killpg|terminate)\s*\(/.test(code) && /6767\b|~?\/\.paseo\//.test(code)) yield stopped("paseo-own", "stops your own Paseo");
  if (/:6767\b/.test(code) && /fetch|connect|WebSocket|HostClient|request|urlopen/i.test(code)) yield stopped("paseo-own", "connects to your own Paseo from inline code");
  if (/method\s*[:=]\s*['"](POST|PUT|PATCH|DELETE)|requests\.(post|put|patch|delete)\(/i.test(code) && texts.some((s) => /^https?:\/\//.test(s) && !isLoopback(s))) yield stopped("sends-data", "sends data to another machine from inline code", /DELETE|requests\.delete/.test(code) || texts.some(dangerousUrl));
}
