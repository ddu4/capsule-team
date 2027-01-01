// Team skills: the files in .team/skills, who has which, the folder a Copilot member loads them from, and how a message names one.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parse } from "yaml";
import { BUILT_INS } from "../shared/team.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { providerEnv } from "./paseo-config.ts";
import { skillFile, SKILLS } from "./skill-texts.ts";

/** The moments a team can give a skill for. Each but those in SKILLS is empty until a skill is written or chosen. */
export const JOBS = ["review", "decide-after-review", "split-work", "unblock", "report-to-user", "research", "explore", "safe-change", "staff-team", "clone-member", "agree-on-goal", "check-finished"] as const;
/** A kind of review can have a skill of its own; what a team sets for it counts. */
export const REVIEW_KINDS = ["review-code", "review-document"] as const;
export const isJob = (name: string) => [...JOBS, ...REVIEW_KINDS].includes(name as (typeof JOBS)[number]);
/** Skills that Capsule does not ship, which a team's folder may hold unchanged as Capsule wrote them. */
const RETIRED = ["split-work", "unblock", "report-to-user", "review-code", "review-document", "safe-change", "research", "explore", "use-copies"];
const SUPERVISOR_JOBS = ["split-work", "unblock", "decide-after-review", "report-to-user", "staff-team", "clone-member", "agree-on-goal", "check-finished"];
/** The kinds of member that have skills of their own. */
const KIND_SKILLS: Readonly<Record<string, readonly string[]>> = { operator: ["operate-live"], product: ["plan-with-user", "talk-with-customers"] };
/** Other names of jobs and built-ins: what a team set or wrote under one still counts. */
export const WAS: Readonly<Record<string, string>> = { "clone-member": "use-copies" };
/** The jobs only the supervisor can name, in an assignment. */
export const NAMED_JOBS = { research: "to find something out", explore: "when it is not clear yet what will work", "safe-change": "for a change that is hard to undo or that others see at once" };

/** .team/run/skills.json. `wrote`: by skill, a fingerprint of what Capsule put there. `retired`: when such files were last removed. `told`: the problems the supervisor has heard of. `launch`: by member, the skill folders its environment had when it started. `listed`: where Copilot last said each skill of the user is. */
type State = { wrote?: Record<string, string>; retired?: string; told?: string; launch?: Record<string, { dirs?: string; home?: string }>; listed?: Record<string, string>; about?: Record<string, string> };
const stateFile = (board: Board) => join(board.team, "run", "skills.json");
export const retiredAt = (board: Board) => readJson<State>(stateFile(board), {}).retired;
export const written = (board: Board) => readJson<State>(stateFile(board), {}).wrote ?? {};
export const print = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const save = (board: Board, state: State) => { mkdirSync(join(board.team, "run"), { recursive: true }); writeTextAtomic(stateFile(board), JSON.stringify(state, null, 1)); };
export const SAFE = /^[\w-][\w.-]*$/;

/**
 * Writes the shipped skills that are missing and renews those that nobody changed.
 * Removes those no longer shipped that nobody changed: a changed one, or one with other files beside it, is the team's own from now on.
 */
export function installSkills(board: Board) {
  try {
    const state = readJson<State>(stateFile(board), {}), wrote = { ...state.wrote };
    let removed = false;
    for (const name of Object.keys(SKILLS)) {
      for (const [beside, text] of [["SKILL.md", skillFile(name)], ...Object.entries(SKILLS[name].files ?? {})]) {
        const dir = join(board.team, "skills", name), file = join(dir, beside), key = beside === "SKILL.md" ? name : `${name}/${beside}`;
        try {
          const now = existsSync(file) ? readFileSync(file, "utf8") : undefined;
          if (now !== undefined && now !== text && wrote[key] !== print(now)) continue;
          if (now !== text) { mkdirSync(dir, { recursive: true }); writeTextAtomic(file, text); }
          wrote[key] = print(text);
        } catch (e) { console.error(`[capsule] could not write the skill ${key}:`, e); }
      }
    }
    for (const name of RETIRED) {
      const dir = join(board.team, "skills", name), file = join(dir, "SKILL.md");
      try {
        if (!wrote[name] || !existsSync(file) || lstatSync(dir).isSymbolicLink() || readdirSync(dir).some((f) => f !== "SKILL.md" && f !== ".DS_Store")) continue;
        if (wrote[name] !== print(readFileSync(file, "utf8"))) continue;
        rmSync(dir, { recursive: true });
        delete wrote[name];
        removed = true;
      } catch (e) { console.error(`[capsule] could not remove the old skill ${name}:`, e); }
    }
    if (removed || JSON.stringify(wrote) !== JSON.stringify(state.wrote)) save(board, { ...state, wrote, ...(removed ? { retired: new Date().toISOString() } : {}) });
  } catch (e) { console.error("[capsule] could not write the team's skills:", e); }
}

type Config = { skills?: Record<string, unknown>; supervisor?: { skills?: unknown } };
export const config = (board: Board) => { try { return board.config() as ReturnType<Board["config"]> & Config; } catch { return undefined; } };
const names = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is string => typeof n === "string" && SAFE.test(n)) : undefined);
export const teamHas = (board: Board, name: string) => existsSync(join(board.team, "skills", name, "SKILL.md"));
/** One of the old names whose file is gone: nothing is given or named for it. */
const gone = (board: Board, name: string) => RETIRED.includes(name) && !find(board, name);
/** The skill that does a job: the one [skills] in team.toml names ("" for none), else a team skill of the job's name, else the built-in one. */
export function chosen(board: Board, job: string): string | undefined {
  const set = config(board)?.skills, v = set?.[job] ?? set?.[WAS[job]];
  if (v === "") return;
  // A name of an old built-in that is gone counts as not set.
  if (typeof v === "string" && SAFE.test(v) && !gone(board, v)) return v;
  return byDefault(board, job);
}
/** What does a job while [skills] says nothing about it. */
// A file under the old name is there only if the team wrote or changed it: Capsule's own has been removed.
export const byDefault = (board: Board, job: string) => [WAS[job], job, BUILT_INS[job]].find((n) => n && teamHas(board, n));

/** Where the team's members find the user's own skills: by each member's provider settings, else Paseo's environment, and what a started member had. Plugins' skills are not in these folders; `listCopilotSkills` asks for those. */
export function userSkillDirs(board: Board) {
  const root = resolve(board.team, ".."), c = config(board);
  const providers = [...new Set([c?.models?.supervisor, ...(c?.seat ?? []).map((s) => s.model)].flatMap((m) => (typeof m === "string" ? [m.split("/")[0]] : [])))];
  const launched = Object.values(readJson<State>(stateFile(board), {}).launch ?? {});
  const set = (name: string) => (providers.length ? providers.map((p) => providerEnv(p, name) ?? process.env[name]) : [process.env[name]]);
  const extra = [...set("COPILOT_SKILLS_DIRS"), ...launched.map((l) => l.dirs)].flatMap((v) => v?.split(",") ?? []).map((d) => d.trim()).filter(Boolean);
  const homes = [...set("COPILOT_HOME").map((h) => h || join(homedir(), ".copilot")), ...launched.flatMap((l) => (l.home ? [l.home] : []))];
  const all = [...extra.map((d) => resolve(root, d)), ...homes.map((h) => join(h, "skills")), join(homedir(), ".agents", "skills"), ...[".github", ".claude", ".agents"].map((d) => join(root, d, "skills"))];
  // The folders made for members hold the team's own skills.
  return [...new Set(all)].filter((d) => !d.startsWith(resolve(board.team) + sep));
}

/** The user's own skills, which can be given to a member. Also for a folder without a team. */
export function installedSkills(board: Board): string[] {
  const names = userSkillDirs(board).flatMap((dir) => {
    try { return readdirSync(dir).filter((n) => SAFE.test(n) && existsSync(join(dir, n, "SKILL.md"))); } catch { return []; }
  });
  return [...new Set(names)].sort();
}

function noteLaunch(board: Board, seat: string, env: Record<string, string>) {
  try {
    const state = readJson<State>(stateFile(board), {}), launch = { ...state.launch };
    const had = JSON.stringify(launch[seat]);
    if (env.COPILOT_SKILLS_DIRS || env.COPILOT_HOME) launch[seat] = { dirs: env.COPILOT_SKILLS_DIRS, home: env.COPILOT_HOME };
    else delete launch[seat];
    if (JSON.stringify(launch[seat]) !== had) save(board, { ...state, launch });
  } catch (e) { console.error(`[capsule] could not record the skill folders of ${seat}:`, e); }
}
/** The SKILL.md of a skill, as a message names it, or undefined if Capsule finds none. */
export function find(board: Board, name: string): string | undefined {
  if (existsSync(join(board.team, "skills", name, "SKILL.md"))) return `.team/skills/${name}/SKILL.md`;
  const listed = listedSkills(board)[name];
  return [...userSkillDirs(board).map((d) => join(d, name, "SKILL.md")), ...(typeof listed === "string" ? [listed] : [])].find((f) => existsSync(f));
}

/** By name, the SKILL.md of each skill Copilot listed the last time it was asked. */
export const listedSkills = (board: Board) => readJson<State>(stateFile(board), {}).listed ?? {};
export const listedAbout = (board: Board) => readJson<State>(stateFile(board), {}).about ?? {};
const asked = new Map<string, number>();
/** Asks Copilot for the user's skills, which also finds those of its plugins. If it cannot be asked, the folders are still read. */
export async function listCopilotSkills(board: Board) {
  const root = resolve(board.team, ".."), model = config(board)?.models?.supervisor;
  if (typeof model !== "string" || !model.startsWith("copilot/") || Date.now() - (asked.get(root) ?? 0) < 30_000) return;
  asked.set(root, Date.now());
  const env = { ...process.env };
  for (const name of ["COPILOT_HOME", "COPILOT_SKILLS_DIRS"]) env[name] = providerEnv("copilot", name) ?? env[name];
  try {
    const out = await new Promise<string>((done, fail) => execFile("copilot", ["skill", "list", "--json"], { cwd: root, env, timeout: 5_000, maxBuffer: 10_000_000 }, (error, stdout) => (error ? fail(error) : done(stdout))));
    const listed: Record<string, string> = {}, about: Record<string, string> = {};
    for (const s of JSON.parse(out) as { name: string; description?: unknown; path: string; source: string; enabled: boolean }[]) {
      // The team's own folders, and what Copilot brings itself, are not the user's.
      if (!s.enabled || s.source === "builtin" || !SAFE.test(s.name) || resolve(s.path).startsWith(resolve(board.team) + sep) || listed[s.name]) continue;
      listed[s.name] = basename(s.path) === "SKILL.md" ? s.path : join(s.path, "SKILL.md");
      if (typeof s.description === "string") about[s.name] = s.description;
    }
    const state = readJson<State>(stateFile(board), {});
    if (JSON.stringify([state.listed, state.about]) !== JSON.stringify([listed, about])) save(board, { ...state, listed, about });
  } catch (e) { console.error("[capsule] could not ask Copilot for the skills:", (e as Error).message); }
}

/** "read <file>" for the skill that does `job`, which may also be any skill's name, or undefined for an empty job. `found`: Capsule knows where that skill is. */
export function readSkill(board: Board, job: string): { name: string; how: string; found: boolean } | undefined {
  // A name that could not be a folder's is not passed on as one.
  if (!SAFE.test(job)) return { name: job, how: `use your skill ${JSON.stringify(job)}, if you have it,`, found: false };
  const name = isJob(job) ? chosen(board, job) : job;
  if (!name) return;
  const builtIn = BUILT_INS[job], shipped = builtIn ? `read .team/skills/${builtIn}/SKILL.md` : undefined;
  if (shipped && name === builtIn) return { name, how: shipped, found: true };
  const file = find(board, name);
  if (file && !(isJob(job) && faultAt(board, file))) return { name, how: `read ${file}`, found: true };
  // A replacement that cannot be loaded gives way to the shipped skill.
  if (shipped) return file ? { name: builtIn, how: shipped, found: true } : { name, how: `use your skill ${name}, or if you do not have it ${shipped},`, found: false };
  return file || (isJob(job) && name === job) ? undefined : { name, how: `use your skill ${name}, if you have it,`, found: false };
}
/** Why the SKILL.md a message would name cannot be loaded, or undefined. */
function faultAt(board: Board, file: string) {
  try { return loadFault(readFileSync(resolve(board.team, "..", file), "utf8"), /^\.team\/skills\/([^/]+)\//.exec(file)?.[1]); } catch { return "it cannot be read"; }
}

const pendingFile = (board: Board) => join(board.team, "run", "skill-news.json");
const pending = (board: Board) => readJson<Record<string, string[]>>(pendingFile(board), {});
const savePending = (board: Board, all: Record<string, string[]>) => { mkdirSync(join(board.team, "run"), { recursive: true }); writeTextAtomic(pendingFile(board), JSON.stringify(all, null, 1)); };

/** These members have a new or changed skill: a running one hears of it with its next message. */
export function noteSkill(board: Board, who: readonly string[], name: string) {
  // It follows a change that is already saved, so it must not look like the change was refused.
  try {
    const all = pending(board);
    for (const seat of who) all[seat] = [...new Set([...(all[seat] ?? []), name])];
    if (who.length) savePending(board, all);
  } catch (e) { console.error(`[capsule] could not record the news of the skill ${name}:`, e); }
}
const owedFile = (board: Board) => join(board.team, "run", "skill-owed.json");
/** News that was taken back unread: it goes with whatever the member gets next, not only with its next assignment. */
export function oweSkills(board: Board, seat: string, names: readonly string[]) {
  if (!names.length) return;
  for (const name of names) noteSkill(board, [seat], name);
  try {
    const all = readJson<Record<string, string[]>>(owedFile(board), {});
    writeTextAtomic(owedFile(board), JSON.stringify({ ...all, [seat]: [...new Set([...(all[seat] ?? []), ...names])] }, null, 1));
  } catch (e) { console.error("[capsule] could not record the skill news that is owed:", e); }
}
/** The skill news to send now because it is owed, if any. */
export function owedSkills(board: Board, seat: string) {
  const owed = readJson<Record<string, string[]>>(owedFile(board), {})[seat] ?? [];
  if (!pending(board)[seat]?.some((n) => owed.includes(n))) return;
  const update = skillUpdate(board, seat);
  return update.text ? update : undefined;
}

/** What a member has not heard of its skills yet. Call `sent` once it went out. */
export function skillUpdate(board: Board, seat: string): { text: string; sent: () => void } {
  const names = pending(board)[seat] ?? [];
  // One taken away since is not announced.
  const has = names.length ? skillsOf(board, seat === "supervisor" ? "supervisor" : "seat", seat) : [];
  const lines = names.filter((n) => has.includes(n)).flatMap((name) => {
    const file = SAFE.test(name) ? find(board, name) : undefined;
    return file && !faultAt(board, file) ? [`- ${name}: read ${file} before you use it`] : [];
  });
  return { text: lines.length ? `Your team skills changed:\n${lines.join("\n")}` : "", sent: () => {
    if (!names.length) return;
    try {
      const all = pending(board);
      all[seat] = (all[seat] ?? []).filter((n) => !names.includes(n));
      if (!all[seat].length) delete all[seat];
      savePending(board, all);
      const owed = readJson<Record<string, string[]>>(owedFile(board), {});
      if (owed[seat]) writeTextAtomic(owedFile(board), JSON.stringify({ ...owed, [seat]: owed[seat].filter((n) => !names.includes(n)) }, null, 1));
    } catch (e) { console.error("[capsule] could not record the skill news:", e); }
  } };
}

/** The line that names a job's skill, or "" for an empty job. */
export const skillLine = (board: Board, job: string) => { const s = readSkill(board, job); return s ? `Skill ${s.name}: ${s.how} and follow it.` : ""; };

export function skillsOf(board: Board, role: "supervisor" | "seat", seat: string): string[] {
  const c = config(board);
  const member = role === "seat" ? c?.seat?.find((s) => s.name === (board.copies()[seat]?.of ?? seat)) : undefined;
  const own = names(role === "supervisor" ? c?.supervisor?.skills : (member as { skills?: unknown } | undefined)?.skills);
  // A list that names a skill by its old name gets the one that does the job now.
  const now = (n: string) => Object.keys(WAS).find((job) => WAS[job] === n);
  if (own) return [...new Set(own.flatMap((n) => (gone(board, n) ? (now(n) && chosen(board, now(n)!)) || [] : n)))];
  const jobs = [...JOBS, ...REVIEW_KINDS].filter((j) => SUPERVISOR_JOBS.includes(j) === (role === "supervisor"));
  const theirs = member?.kind && Object.hasOwn(KIND_SKILLS, member.kind) ? KIND_SKILLS[member.kind] : [];
  const kind = theirs.filter((skill) => teamHas(board, skill));
  return [...new Set([...jobs.flatMap((j) => chosen(board, j) ?? []), ...kind])];
}

/** Makes the folder with just this member's team skills, which Copilot is told to load. */
export function memberSkills(board: Board, role: "supervisor" | "seat", seat: string): string {
  const dir = join(board.team, "run", "skills", seat);
  skillUpdate(board, seat).sent(); // it starts with what it has now
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const name of skillsOf(board, role, seat)) {
    const from = join(board.team, "skills", name);
    try { if (existsSync(from)) cpSync(from, join(dir, name), { recursive: true, dereference: true }); } catch (e) { console.error(`[capsule] could not give ${seat} the skill ${name}:`, e); }
  }
  return dir;
}

const DESCRIPTION_MAX = 1024;
/** Why Copilot would drop this SKILL.md without a word, or undefined. */
export function headerFault(text: string): string | undefined {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  if (header === undefined) return "it has no header between two --- lines";
  let values: unknown;
  try { values = parse(header, { logLevel: "error" }); } catch (e) {
    return `its header is not valid YAML (${(e as Error).message.split("\n")[0].replace(/:$/, "")}); a value with a colon needs quotes`;
  }
  const { name, description } = (values ?? {}) as { name?: unknown; description?: unknown };
  if (name !== undefined && typeof name !== "string") return 'the "name" in its header is not text';
  if (typeof description !== "string" || !description.trim()) return "its header has no description";
  return description.length > DESCRIPTION_MAX ? `its description is longer than ${DESCRIPTION_MAX} characters` : undefined;
}
/** What is wrong with the SKILL.md of the team skill `name`; without a name, of a skill that is not the team's. */
export function loadFault(text: string, name?: string): string | undefined {
  const fault = headerFault(text);
  if (fault || name === undefined) return fault;
  const given = (parse(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)![1], { logLevel: "error" }) as { name?: string }).name;
  return given !== undefined && given !== name ? `its header names it ${JSON.stringify(given)}, not ${name}` : undefined;
}

/** Skills that would not load, and skills that team.toml names and Capsule cannot find. */
export function skillProblems(board: Board): string[] {
  const found: string[] = [], dir = join(board.team, "skills");
  try {
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      if (name.startsWith(".") || !statSync(join(dir, name), { throwIfNoEntry: false })?.isDirectory()) continue;
      const file = join(dir, name, "SKILL.md");
      let why: string | undefined;
      try { why = existsSync(file) ? loadFault(readFileSync(file, "utf8"), name) : "it has no SKILL.md"; } catch { why = "its SKILL.md cannot be read"; }
      if (why) found.push(`The skill ${name} would not load: ${why} (.team/skills/${name}/SKILL.md).`);
    }
    const c = config(board);
    const lists: [string, unknown][] = [["[supervisor]", c?.supervisor?.skills], ...(c?.seat ?? []).map((s): [string, unknown] => [s.name, (s as { skills?: unknown }).skills])];
    for (const [who, list] of lists) {
      if (list === undefined) continue;
      if (names(list)?.length !== (list as unknown[]).length) found.push(`team.toml: skills of ${who} must be a list of skill names.`);
      for (const name of names(list) ?? []) if (!find(board, name) && !RETIRED.includes(name)) found.push(`team.toml gives ${who} the skill ${name}, and Capsule finds no such skill.`);
    }
    for (const [job, name] of Object.entries(c?.skills ?? {})) {
      if (name === "") continue;
      if (typeof name !== "string" || !SAFE.test(name)) found.push(`team.toml: [skills] ${job} must be a skill name.`);
      else if (!gone(board, name)) {
        const file = find(board, name), why = file && name !== job ? faultAt(board, file) : undefined;
        if (!file) found.push(`team.toml names the skill ${name} for ${job}, and Capsule finds no such skill.`);
        else if (why) found.push(`team.toml names the skill ${name} for ${job}, and it would not load: ${why} (${file}). ${BUILT_INS[job] ? `${BUILT_INS[job]} is used instead.` : "No skill is named for it."}`);
      }
    }
  } catch (e) { console.error("[capsule] could not check the team's skills:", e); }
  return found;
}

/** The problems the supervisor has not heard of, to add to what it gets anyway. Call `sent` once it went out. */
export function skillNews(board: Board): { text: string; sent: () => void } {
  const problems = skillProblems(board), key = problems.length ? print(problems.join("\n")) : undefined;
  const state = readJson<State>(stateFile(board), {});
  const text = key && state.told !== key ? `Skill problems (tell the user):\n${problems.slice(0, 6).map((p) => `- ${p}`).join("\n")}` : "";
  return { text, sent: () => {
    if (state.told === key) return;
    try { save(board, { ...readJson<State>(stateFile(board), {}), told: key }); } catch (e) { console.error("[capsule] could not record the skill problems:", e); }
  } };
}

/** COPILOT_SKILLS_DIRS for a member: what was set before, then its team skills. The user's own skills stay as they are. */
export function skillDirs(folder: string, ...before: (string | undefined)[]) {
  return [...new Set([...before.flatMap((v) => v?.split(",") ?? []), folder].map((d) => d.trim()).filter(Boolean))].join(",");
}

/**
 * Copilot gives the descriptions of all skills 15,000 characters together and fills its list from the top: a member's team skills come last,
 * and past the limit only their names are left. A Copilot member gets more room, unless the user set a value, in the start, in Paseo's settings or in its environment.
 */
export function skillBudget(request: { provider: string; env: Record<string, string> }): Record<string, string> {
  const set = [request.env.SKILL_CHAR_BUDGET, providerEnv(request.provider, "SKILL_CHAR_BUDGET"), process.env.SKILL_CHAR_BUDGET];
  return request.provider === "copilot" && set.every((v) => v === undefined) ? { SKILL_CHAR_BUDGET: "30000" } : {};
}

/** What a member's environment gets when it starts. `provider`: the value in Paseo's provider settings. Loading only its history changes no files. */
export function skillsEnv(board: Board, me: { role: "supervisor" | "seat"; seat: string }, request: { purpose?: string; env: Record<string, string> }, provider?: string): Record<string, string> {
  const history = request.purpose === "history";
  if (!history) installSkills(board);
  const folder = history ? join(board.team, "run", "skills", me.seat) : memberSkills(board, me.role, me.seat);
  if (!history) noteLaunch(board, me.seat, request.env);
  return { COPILOT_SKILLS_DIRS: skillDirs(folder, provider ?? process.env.COPILOT_SKILLS_DIRS, request.env.COPILOT_SKILLS_DIRS) };
}
