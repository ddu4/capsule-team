// Changes to team skills, by the supervisor's tool or by the user in the Team view: checked first, with the version before each change kept.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parse } from "yaml";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { leaks } from "./knowledge.ts";
import { BUILT_INS, renamed } from "../shared/team.ts";
import { skillFile, SKILLS } from "./skill-texts.ts";
import { withValue } from "./skill-toml.ts";
import { chosen, byDefault, config, find, headerFault, installSkills, isJob, JOBS, listedAbout, listedSkills, loadFault, noteSkill, print, REVIEW_KINDS, SAFE, skillProblems, skillsOf, teamHas, userSkillDirs, WAS, written } from "./skills.ts";

export type By = "supervisor" | "user";
export type Version = { at: string; by: By; text: string };
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TEXT_MAX = 20_000, KEPT = 10, LOGGED = 20;

const run = (board: Board, ...path: string[]) => join(board.team, "run", ...path);
const fileOf = (board: Board, name: string) => join(board.team, "skills", name, "SKILL.md");
const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
/** What the Team view hands back when it saves: "" for a skill that is not there. */
const version = (text: string | undefined) => (text === undefined ? "" : print(text));
const history = (board: Board, name: string) => readJson<Version[]>(run(board, "skill-history", `${name}.json`), []);
const writeJson = (board: Board, path: string[], value: unknown) => {
  mkdirSync(run(board, ...path.slice(0, -1)), { recursive: true });
  writeTextAtomic(run(board, ...path), JSON.stringify(value, null, 1));
};
const header = (text: string) => (parse(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)![1], { logLevel: "error" }) ?? {}) as Record<string, unknown>;

function checkName(board: Board, name: string) {
  if (!SAFE.test(name) || (!existsSync(join(board.team, "skills", name)) && !NAME.test(name))) throw new Error(`Not saved: a skill's name is small letters, digits and hyphens, not ${JSON.stringify(name.slice(0, 80))}.`);
}

/** Why this text is not saved as the skill `name`, or undefined. */
function refused(name: string, text: string, by: By): string | undefined {
  if (text.length > TEXT_MAX) return `it is longer than ${TEXT_MAX} characters`;
  const fault = headerFault(text);
  if (fault) return `Copilot would drop it: ${fault}`;
  const values = header(text);
  if (values.name !== undefined && values.name !== name) return `its header names it ${JSON.stringify(values.name)}, not ${name}`;
  // Copilot runs the tools a skill lists there without asking.
  if (by === "supervisor" && Object.keys(values).some((k) => /^allowed.?tools$/i.test(k))) return "allowed-tools in its header would let tools run without approval; only the user can add it";
  const leak = leaks(text)[0];
  return leak ? `it looks like it contains a secret (${leak[0]})` : undefined;
}

/** Writes the skill and keeps what was there. `seen`: the version the caller read. Answers what happened, or undefined if nothing changed. */
export function writeSkill(board: Board, name: string, text: string, by: By, seen?: string): "wrote the new" | "changed the" | undefined {
  checkName(board, name);
  installSkills(board);
  const dir = join(board.team, "skills", name), file = fileOf(board, name);
  if (existsSync(dir) && !realpathSync(dir).startsWith(realpathSync(board.team) + sep)) throw new Error(`Not saved: .team/skills/${name} is a link to somewhere else; change the skill there.`);
  const now = readText(file);
  if (seen !== undefined && seen !== version(now)) throw new Error(`Not saved: the skill ${name} changed since you read it. Read it again.`);
  const whole = text.endsWith("\n") ? text : `${text}\n`;
  if (now === text || now === whole) return;
  const why = refused(name, whole, by);
  if (why) throw new Error(`Not saved: ${why}.`);
  if (now !== undefined) {
    const kept = history(board, name);
    // Saved by the user before their text was kept aside.
    if (by !== "user" && kept.at(-1)?.by === "user" && !existsSync(userFile(board, name))) keepTheirs(board, name, now);
    writeJson(board, ["skill-history", `${name}.json`], [...kept, { at: new Date().toISOString(), by, text: now }].slice(-KEPT));
  }
  mkdirSync(dir, { recursive: true });
  writeTextAtomic(file, whole);
  noteSkill(board, holders(board, name).filter((who) => by === "user" || who !== "supervisor"), name);
  return now === undefined ? "wrote the new" : "changed the";
}

/** Installed by the user: Copilot loads theirs and not a team skill of the same name. */
const installedAt = (board: Board, name: string) => {
  const listed = listedSkills(board)[name];
  return [...userSkillDirs(board).map((d) => join(d, name)), ...(typeof listed === "string" ? [dirname(listed)] : [])].filter((d) => existsSync(join(d, "SKILL.md")));
};
const installed = (board: Board, name: string) => installedAt(board, name).length > 0;

const FILES_MAX = 500, BYTES_MAX = 10_000_000;
type Entry = { path: string; data?: Buffer; executable?: boolean };

/** Everything in an installed skill's folder but its SKILL.md, or an error that says why it cannot be copied whole. */
function folderContents(from: string): Entry[] {
  const found: Entry[] = [];
  let bytes = 0;
  const no = (why: string) => new Error(`Not saved: the skill's folder cannot be copied whole: ${why}.`);
  try {
    const root = realpathSync(from);
    const walk = (dir: string, rel: string, above: string[]) => {
      for (const name of readdirSync(dir).sort()) {
        if (name === ".git" || name === ".DS_Store" || (!rel && name.toLowerCase() === "skill.md")) continue;
        const path = rel ? `${rel}/${name}` : name, full = join(dir, name);
        let real = full;
        if (lstatSync(full).isSymbolicLink()) {
          try { real = realpathSync(full); } catch { throw no(`${path} is a link that leads nowhere`); }
          if (!real.startsWith(root + sep)) throw no(`${path} is a link to somewhere outside the folder`);
        }
        const stat = statSync(real);
        if (found.length >= FILES_MAX || (stat.isFile() && (bytes += stat.size) > BYTES_MAX)) throw no(`it has more than ${FILES_MAX} files and folders, or ${BYTES_MAX / 1_000_000} MB`);
        if (stat.isDirectory()) {
          if (above.includes(real)) throw no(`${path} is a link that goes in a circle`);
          found.push({ path });
          walk(real, path, [...above, real]);
        } else if (stat.isFile()) {
          const data = readFileSync(real), leak = leaks(data.toString("utf8"))[0];
          if (leak) throw no(`${path} looks like it contains a secret (${leak[0]})`);
          found.push({ path, data, executable: !!(stat.mode & 0o111) });
        } else throw no(`${path} is not a file or a folder`);
      }
    };
    walk(root, "", [root]);
  } catch (e) {
    throw (e as Error).message.startsWith("Not saved:") ? e : no((e as Error).message);
  }
  return found;
}

/** Makes the folder of a new skill aside and moves it in, so that it is there whole or not at all. Answers how to take it away again. */
function addFolder(board: Board, name: string, text: string, files: Entry[]): () => void {
  const dir = join(board.team, "skills", name);
  mkdirSync(run(board), { recursive: true });
  const made = mkdtempSync(run(board, "skill-copy-"));
  try {
    for (const { path, data, executable } of files) {
      const to = join(made, path);
      if (!data) { mkdirSync(to, { recursive: true }); continue; }
      writeFileSync(to, data);
      chmodSync(to, executable ? 0o755 : 0o644);
    }
    writeFileSync(join(made, "SKILL.md"), text);
    chmodSync(made, 0o755);
    renameSync(made, dir);
  } catch (e) {
    rmSync(made, { recursive: true, force: true });
    throw e;
  }
  return () => rmSync(dir, { recursive: true, force: true });
}

/** Under which name the team keeps its own text of a skill the user installed, or undefined if `name` is not one. */
function copyName(board: Board, name: string) {
  if (!installed(board, name)) return;
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 55) || "skill";
  let copy = `${base}-team`;
  for (let i = 2; installed(board, copy); i++) copy = `${base}-team-${i}`;
  return copy;
}

/** The files of the installed skill to copy. Different skills of this name in several folders cannot be told apart, so none is taken. */
function sourceFiles(board: Board, name: string): Entry[] {
  const folders = [...new Set(installedAt(board, name).map((d) => realpathSync(d)))];
  const [first, ...others] = folders.map((d) => ({ text: readFileSync(join(d, "SKILL.md"), "utf8"), files: folderContents(d) }));
  if (others.some((o) => JSON.stringify(o) !== JSON.stringify(first))) throw new Error(`Not saved: there are different installed skills called ${name} (${folders.join(", ")}), and Capsule cannot tell which one the members load. Keep one of them, or add your text as a skill with a new name.`);
  return first.files;
}

const userFile = (board: Board, name: string) => run(board, "skill-history", `${name}.user.md`);
/** The user's own text is kept aside too: the history holds only the last few versions, and others change the skill. */
const keepTheirs = (board: Board, name: string, text: string) => {
  try {
    mkdirSync(run(board, "skill-history"), { recursive: true });
    writeTextAtomic(userFile(board, name), text);
  } catch (e) {
    // The skill is saved; this must not make it look refused.
    console.error("[capsule] could not keep the user's text of a skill:", e);
    logChange(board, `no separate copy of the user's text of ${name} could be kept in .team/run/skill-history`);
  }
};

/**
 * `writeSkill` for a new text. For an installed skill's name it writes the team's copy under another name, which takes its jobs and its place in the members' lists.
 * A copy is given to the members in `give` in the same change; `gave` then says who got it.
 */
export function editSkill(board: Board, name: string, text: string, by: By, seen?: string, give: readonly string[] = []): { name: string; how: ReturnType<typeof writeSkill>; gave?: string[] } {
  const copy = SAFE.test(name) ? copyName(board, name) : undefined;
  if (!copy) {
    const how = writeSkill(board, name, text, by, seen);
    if (how && by === "user") keepTheirs(board, name, text);
    return { name, how };
  }
  installSkills(board);
  if (seen !== undefined && seen !== version(readText(fileOf(board, name)))) throw new Error(`Not saved: the skill ${name} changed since you read it. Read it again.`);
  const file = find(board, name), now = file && readText(resolve(board.team, "..", file));
  if (now === text || now === `${text}\n`) return { name, how: undefined };
  if (existsSync(join(board.team, "skills", copy))) throw new Error(`Not saved: the team already has its own copy of ${name}, called ${copy}. Open ${copy} and make your change there.`);
  const before = readFileSync(toml(board), "utf8");
  let next = before;
  for (const job of [...JOBS, ...REVIEW_KINDS]) if (chosen(board, job) === name) next = withValue(next, "skills", job, copy);
  const c = config(board);
  const asCopy = (list: readonly string[]) => list.map((n) => (n === name ? copy : n));
  const gave = [...new Set(give)].filter((w) => !asCopy(skillsFor(board, w)).includes(copy));
  for (const who of members(board)) {
    const list = who === "supervisor" ? c?.supervisor?.skills : (c?.seat?.find((s) => s.name === who) as { skills?: unknown } | undefined)?.skills;
    const listed = Array.isArray(list) && list.includes(name);
    if (!gave.includes(who) && !listed) continue;
    next = withValue(next, who === "supervisor" ? "supervisor" : { seat: who }, "skills", gave.includes(who) ? [...asCopy(skillsFor(board, who)), copy] : asCopy(list as string[]));
  }
  checkName(board, copy);
  const whole = renamed(text.endsWith("\n") ? text : `${text}\n`, copy), why = refused(copy, whole, by);
  if (why) throw new Error(`Not saved: ${why}.`);
  const takeAway = addFolder(board, copy, whole, sourceFiles(board, name));
  if (next !== before) {
    try { writeTextAtomic(toml(board), next); } catch (e) { takeAway(); throw e; }
  }
  noteSkill(board, [...new Set([...holders(board, copy).filter((who) => by === "user" || who !== "supervisor"), ...gave])], copy);
  if (by === "user") keepTheirs(board, copy, whole);
  return { name: copy, how: "wrote the new", gave };
}

/** Brings back the version before the last change, or the built-in one. What is replaced is kept, so this can be taken back. */
export function restoreSkill(board: Board, name: string, by: By, to: "previous" | "built-in" = "previous", seen?: string): boolean {
  checkName(board, name);
  if (to === "built-in" && !SKILLS[name]) throw new Error(`Not restored: ${name} is not a built-in skill.`);
  const text = to === "built-in" ? skillFile(name) : history(board, name).at(-1)?.text;
  if (text === undefined) throw new Error(`Not restored: no earlier version of ${name} is kept.`);
  return !!writeSkill(board, name, text, by, seen);
}

const members = (board: Board) => ["supervisor", ...board.members().map((s) => s.name)];
const skillsFor = (board: Board, who: string) => skillsOf(board, who === "supervisor" ? "supervisor" : "seat", who);
const holders = (board: Board, name: string) => members(board).filter((who) => skillsFor(board, who).includes(name));
const toml = (board: Board) => join(board.team, "team.toml");

/** Works out the new team.toml first, so that a file Capsule cannot edit stops the change before anything is written. */
export function planGive(board: Board, name: string, who: readonly string[], has: boolean): { changed: string[]; save: () => void } {
  const all = members(board);
  const unknown = who.filter((w) => !all.includes(w));
  if (unknown.length) throw new Error(`Not given: there is no member ${unknown.join(", ")}. Members: ${all.join(", ")}.`);
  const before = readFileSync(toml(board), "utf8");
  let text = before;
  const changed = [...new Set(who)].filter((w) => skillsFor(board, w).includes(name) !== has);
  for (const w of changed) {
    const list = skillsFor(board, w);
    text = withValue(text, w === "supervisor" ? "supervisor" : { seat: w }, "skills", has ? [...list, name] : list.filter((n) => n !== name));
  }
  return { changed, save: () => {
    if (text === before) return;
    writeTextAtomic(toml(board), text);
    if (has) noteSkill(board, changed, name);
  } };
}

/** Whether there is such a skill to give: a team's own, a built-in one, or one the user installed. */
export function checkGiven(board: Board, name: string) {
  if (!SAFE.test(name)) throw new Error(`Not given: ${JSON.stringify(name.slice(0, 80))} is not a skill's name.`);
  installSkills(board);
  const file = find(board, name);
  if (!file) throw new Error(`Not given: there is no skill ${name}. Write it with text.`);
  const why = loadFault(readFileSync(resolve(board.team, "..", file), "utf8"), file.startsWith(".team/") ? name : undefined);
  if (why) throw new Error(`Not given: the skill ${name} would not load: ${why}.`);
}

/** Names the skill that does a job, "" for none. */
export function chooseJob(board: Board, job: string, name: string) {
  if (!isJob(job)) throw new Error(`There is no job ${job}. Jobs: ${JOBS.join(", ")}.`);
  if (name && !SAFE.test(name)) throw new Error(`${JSON.stringify(name.slice(0, 80))} is not a skill's name.`);
  const before = readFileSync(toml(board), "utf8");
  // No line for what does the job anyway; "" says that nothing should.
  const value = name === (byDefault(board, job) ?? "") ? undefined : name;
  let text = withValue(before, "skills", job, value);
  // The line under the job's old name would come back once the new one is gone.
  if (WAS[job] && config(board)?.skills?.[WAS[job]] !== undefined) text = withValue(text, "skills", WAS[job], undefined);
  // What a team set for one kind of review gives way once the user sets the job.
  if (job === "review") for (const kind of REVIEW_KINDS) if (chosen(board, kind)) text = withValue(text, "skills", kind, teamHas(board, kind) ? "" : undefined);
  if (text !== before) writeTextAtomic(toml(board), text);
  // A supervisor with its own list of skills does not take the job's by itself.
  const given = name && name === BUILT_INS[job] ? planGive(board, name, ["supervisor"], true) : undefined;
  if (given?.changed.length) given.save();
  else if (text === before) return;
  if (name) noteSkill(board, members(board).filter((who) => skillsFor(board, who).includes(name)), name);
}

const folders = (dir: string) => { try { return readdirSync(dir).filter((n) => SAFE.test(n) && !n.startsWith(".") && statSync(join(dir, n), { throwIfNoEntry: false })?.isDirectory()); } catch { return []; } };

export function listSkills(board: Board) {
  installSkills(board);
  const wrote = written(board), all = members(board), c = config(board);
  const listed = [c?.supervisor?.skills, ...(c?.seat ?? []).map((s) => (s as { skills?: unknown }).skills)].flatMap((l) => (Array.isArray(l) ? l.filter((n): n is string => typeof n === "string" && SAFE.test(n)) : []));
  // An old kind of review is shown only while the team has a skill for it.
  const jobs = [...JOBS, ...REVIEW_KINDS.filter((j) => chosen(board, j))].map((job) => ({ job, skill: chosen(board, job) ?? "" }));
  const held = all.flatMap((who) => skillsFor(board, who));
  const names = [...new Set([...folders(join(board.team, "skills")), ...listed.filter((n) => held.includes(n)), ...jobs.flatMap((j) => j.skill || [])])].sort();
  const skills = names.map((name) => {
    const own = existsSync(join(board.team, "skills", name)), file = own ? `.team/skills/${name}/SKILL.md` : find(board, name);
    let text: string | undefined, problem: string | undefined;
    try { text = file ? readText(resolve(board.team, "..", file)) : undefined; } catch { problem = "its SKILL.md cannot be read"; }
    problem ??= text !== undefined ? loadFault(text, own ? name : undefined) : own ? "it has no SKILL.md" : "Capsule finds no such skill";
    const description = text === undefined ? "" : describe(text);
    const kind = !own ? (file ? "installed" as const : "missing" as const) : !SKILLS[name] ? "own" as const : text === skillFile(name) ? "built-in" as const : "changed" as const;
    return {
      name, description, kind, file: file ?? "", members: holders(board, name), jobs: jobs.filter((j) => j.skill === name).map((j) => j.job), problem: problem ?? "",
      newer: kind === "changed" && wrote[name] !== undefined && wrote[name] !== print(skillFile(name)),
      versions: history(board, name).length,
    };
  });
  const found = userSkillDirs(board).flatMap((d) => folders(d).filter((n) => existsSync(join(d, n, "SKILL.md"))));
  const asked = Object.entries(listedSkills(board)).flatMap(([n, file]) => (existsSync(file) ? [n] : []));
  const installed = [...new Set([...found, ...asked])].filter((n) => !names.includes(n)).sort();
  // Only from Copilot's listing: no file is read for a skill the team does not use.
  const about = listedAbout(board);
  return { skills, jobs, members: all, installed, about, changes: changes(board), settings: skillProblems(board).filter((p) => p.startsWith("team.toml")) };
}

/** The description in a skill's header, or "" if Copilot would drop the header. */
const describe = (text: string) => { try { return headerFault(text) ? "" : String(header(text).description); } catch { return ""; } };

export function openSkill(board: Board, name: string) {
  if (!SAFE.test(name)) throw new Error(`${JSON.stringify(name.slice(0, 80))} is not a skill's name.`);
  installSkills(board);
  const file = find(board, name);
  const text = file ? readText(resolve(board.team, "..", file)) : undefined;
  // An installed skill is shown, not edited: saving makes the team's own, under another name.
  const own = existsSync(fileOf(board, name)), copy = copyName(board, name);
  return {
    text: text ?? "", version: own ? version(text) : "", own, history: history(board, name).reverse(), ...(SKILLS[name] ? { builtin: skillFile(name) } : {}),
    ...(copy ? { copy: { name: copy, there: existsSync(join(board.team, "skills", copy)) } } : {}),
  };
}

const changes = (board: Board) => readJson<{ at: string; line: string }[]>(run(board, "skill-changes.json"), []);
/** Keeps the line the user was told, for the Team view. */
export function logChange(board: Board, line: string) {
  try { writeJson(board, ["skill-changes.json"], [...changes(board), { at: new Date().toISOString(), line }].slice(-LOGGED)); } catch (e) { console.error("[capsule] could not record the skill change:", e); }
}
export const changeLines = (board: Board) => changes(board).slice(-5).reverse().map((c) => `${c.at.slice(0, 10)}: ${c.line}`);
