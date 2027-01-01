// The stored settings and events of a team, outside its workspace, so that no edit tool of a member reaches them unasked.
// The screens and tools work through the plain functions here. A file that cannot be read is never started over.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { fingerprint, needsApproval, run, RUN } from "./event-run.ts";
import { emptyStore, isOpen, line, nameLine, parse, RULES, startOne, take, toTell, type Event, type Item, type Numbers, type Store, type Trigger, type Who } from "./events.ts";
import { eventsDir, paseoHome } from "./paseo-config.ts";

export { eventsDir };

/** What the user is asked to say yes to. */
export type Ask = { id: string; at: number; action: "add" | "change" | "on" | "test"; spec: NewTrigger; /** What the card was made from. */ base: string; /** Why it is asked, from Capsule's rules. */ why: string; /** What the test found. */ found: string; /** The member Allow also lets bring in work. */ grant?: string };
export type Settings = Numbers & { v: 1; triggers: Trigger[]; /** The user's switch for all of them: nothing is checked and nothing is sent. */ off?: boolean; asks?: Ask[]; /** Switched off by the user and then removed, or removed by them: these come back only with their yes. */ removed?: { name: string; command: string }[] };

const settingsFile = (root: string) => join(eventsDir(root), "settings.json");
const storeFile = (root: string) => join(eventsDir(root), "events.json");

/** undefined: there is no file. Throws for one that is damaged or written by a newer Capsule. */
function load(path: string, ok: (value: any) => boolean): any {
  if (!existsSync(path)) return;
  let value: any;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch { /* damaged */ }
  if (value?.v !== 1 || !ok(value)) throw new Error(`${path} cannot be read.`);
  return value;
}

function save(root: string, path: string, value: unknown) {
  mkdirSync(eventsDir(root), { recursive: true, mode: 0o700 });
  writeTextAtomic(path, `${JSON.stringify(value, null, 1)}\n`);
}

/** undefined: the team never had a trigger, so nothing about events runs. */
export function readSettings(root: string): Settings | undefined {
  const s = load(settingsFile(root), (v) => Array.isArray(v.triggers) && v.triggers.every((t: any) => typeof t?.name === "string" && !reserved(t.name) && typeof t.command === "string" && t.every > 0));
  return s && { gather: 10, limit: 24, ...s, triggers: s.triggers.map((t: Partial<Trigger>) => ({ watches: "", do: "", urgent: [], complete: false, sendFirst: false, on: true, by: "user", approved: false, ...t })) };
}
export const readStore = (root: string): Store => load(storeFile(root), (v) => Array.isArray(v.events) && Array.isArray(v.sends) && !!v.seen && !!v.state && !!v.noticed) ?? emptyStore();
export const writeStore = (root: string, store: Store) => save(root, storeFile(root), store);
export const hasStore = (root: string) => existsSync(storeFile(root));
export const writeSettings = (root: string, settings: Settings) => save(root, settingsFile(root), settings);
const settingsOf = (root: string): Settings => readSettings(root) ?? { v: 1, triggers: [], gather: 10, limit: 24 };

// ---------- triggers ----------
export type NewTrigger = Pick<Trigger, "name" | "command" | "every" | "by"> & Partial<Pick<Trigger, "watches" | "do" | "urgent" | "complete" | "sendFirst" | "approved" | "alert" | "to">>;
/** A name that every object already has, such as `constructor`, would read as state that was never written. */
const reserved = (name: string) => name in {};
const blank = { watches: "", do: "", urgent: [] as string[], complete: false, sendFirst: false, approved: false };

/** Why no trigger can be added. A team that has more keeps them all. */
export const noRoom = (settings: Pick<Settings, "triggers"> | undefined) => ((settings?.triggers.length ?? 0) >= RULES.triggers
  ? `This team has ${settings!.triggers.length} triggers; it takes at most ${RULES.triggers}. Remove one that is no longer needed (trigger remove), or let the command of one list this too (trigger change).` : undefined);

export function checked(root: string, t: Trigger): Trigger {
  const name = nameLine(t.name), command = t.command.trim();
  if (!name) throw new Error("Give it a name.");
  if (reserved(name)) throw new Error("That name cannot be used. Choose another.");
  if (!command) throw new Error("Give it a command.");
  if (!Number.isInteger(t.every) || t.every < 1 || t.every > 1440) throw new Error("Minutes: 1 to 1440.");
  const { percent, checks } = t.alert ?? { percent: 50, checks: 2 };
  if (![percent, checks].every(Number.isInteger) || percent < 1 || percent > 100 || checks < 2 || checks > 100) throw new Error("alert: percent 1 to 100, checks 2 to 100.");
  return { ...t, name, command, watches: line(t.watches, 200), do: line(t.do, 500), urgent: t.urgent.map((u) => line(u, 40)).filter(Boolean), scripts: fingerprint(command, root) };
}
export const draft = (root: string, t: NewTrigger) => checked(root, { ...blank, ...t, on: true });

export function addTrigger(root: string, t: NewTrigger): Trigger {
  const settings = settingsOf(root);
  const made = draft(root, t);
  if (settings.triggers.some((x) => x.name === made.name)) throw new Error(`There is already a trigger called ${made.name}.`);
  const full = noRoom(settings);
  if (full) throw new Error(full);
  readStore(root); // an unreadable store takes no new trigger
  settings.triggers.push(made);
  writeSettings(root, settings);
  return made;
}

/** A trigger keeps its name. A new command has not been approved, unless the change says so. It takes back a pause. */
export function changeTrigger(root: string, name: string, patch: Partial<Omit<Trigger, "name" | "on" | "by" | "offBy" | "scripts">>): Trigger {
  const settings = settingsOf(root), at = settings.triggers.findIndex((t) => t.name === name), old = settings.triggers[at];
  if (!old) throw new Error(`There is no trigger called ${name}.`);
  const made = checked(root, { ...old, ...patch, approved: patch.approved ?? (patch.command === undefined || patch.command.trim() === old.command ? old.approved : false) });
  settings.triggers[at] = made;
  writeSettings(root, settings);
  resume(root, name);
  return made;
}

/** Takes back a pause and the count of failures. */
function resume(root: string, name: string) {
  const store = readStore(root), state = store.state[name];
  if (!state) return;
  delete state.paused; delete state.fails; delete state.error; delete state.since; delete state.told; delete state.ran; delete state.checked; delete state.window;
  // A warning that the list is full has not been heard yet, and the list is as full as before.
  if (state.notices) state.notices = state.notices.full && { full: state.notices.full };
  for (const id of ["paused", "failing"]) {
    const key = `${name}\r${id}`, seen = store.seen[key], e = store.events.find((x) => x.n === seen?.event);
    if (!seen) continue;
    seen.gone = true;
    if (e) { e.gone = true; e.rev++; if (e.sent === undefined) { e.status = "dropped"; e.why = "gone before it was sent"; delete e.tell; } }
  }
  writeStore(root, store);
}

/** On also takes back a pause, with the workspace scripts as they are now. */
export function switchTrigger(root: string, name: string, on: boolean, by: Who) {
  const settings = settingsOf(root), t = settings.triggers.find((x) => x.name === name);
  if (!t) throw new Error(`There is no trigger called ${name}.`);
  t.on = on;
  if (on) { delete t.offBy; t.scripts = fingerprint(t.command, root); } else if (t.offBy !== "user") t.offBy = by;
  writeSettings(root, settings);
  if (on) resume(root, name);
}

/** Its open events stay on the list. */
export function removeTrigger(root: string, name: string, by: Who) {
  const settings = settingsOf(root), gone = settings.triggers.find((t) => t.name === name);
  if (!gone) throw new Error(`There is no trigger called ${name}.`);
  if (by === "user" || gone.offBy === "user") settings.removed = [...(settings.removed ?? []), { name, command: gone.command }].slice(-20);
  writeSettings(root, { ...settings, triggers: settings.triggers.filter((t) => t !== gone), asks: settings.asks?.filter((a) => a.spec.name !== name) });
  const store = readStore(root);
  delete store.state[name];
  for (const key of Object.keys(store.seen)) if (key.startsWith(`${name}\n`) || key.startsWith(`${name}\r`)) delete store.seen[key];
  writeStore(root, store);
}

/** For the user alone. */
export function setNumbers(root: string, numbers: Partial<Numbers>) {
  const settings = { ...settingsOf(root), ...numbers };
  if (![settings.gather, settings.limit].every((n) => Number.isInteger(n) && n >= 0 && n <= 1440)) throw new Error("Whole numbers from 0 to 1440.");
  writeSettings(root, settings);
}

/** For the user alone. Switched on again, every trigger runs at once, and the time it was off is no gap. */
export function setChecking(root: string, on: boolean) {
  const settings = settingsOf(root), was = settings.off;
  if (on) delete settings.off;
  else settings.off = true;
  writeSettings(root, settings);
  if (!on || !was) return;
  const store = readStore(root);
  for (const state of Object.values(store.state)) {
    delete state.ran;
    // The alert window goes on from here.
    if (state.window) state.window.at = Date.now();
  }
  writeStore(root, store);
}

/** Runs a command once and records nothing. `send`: how many of its events would go to the supervisor after saving. `reason`: it needs approval first. */
export async function testTrigger(board: Board, root: string, t: NewTrigger): Promise<{ items: Item[]; bad: string[]; send: number; reason?: string; error?: string }> {
  const made = draft(root, t);
  const none = { items: [] as Item[], bad: [] as string[], send: 0 };
  const reason = made.approved ? undefined : needsApproval(board, root, made.command);
  if (reason) return { ...none, reason };
  const ran = await run(made.command, root);
  if (ran.error !== undefined) return { ...none, error: ran.error };
  const { items, bad } = parse(ran.out);
  if (items.length > RUN.events) return { ...none, error: `listed more than ${RUN.events} events` };
  const store = readStore(root), revs = new Map(store.events.map((e) => [e.n, e.rev]));
  take(store, made, made.alert ? [] : items, Date.now(), { quiet: !store.state[made.name]?.listed && !made.sendFirst, complete: !made.alert && made.complete && !bad.length });
  return { items, bad, send: store.events.filter((e) => e.tell && revs.get(e.n) !== e.rev).length };
}

/** A change of the stored settings that the trigger tools need beyond the functions above. */
export function changeSettings(root: string, change: (settings: Settings) => void) {
  const settings = settingsOf(root);
  change(settings);
  writeSettings(root, settings);
}

// ---------- events ----------
/** Changes the open events among `numbers` and returns those it changed. */
function mark(root: string, numbers: readonly number[] | ((e: Event) => boolean), change: (e: Event) => void): number[] {
  const store = readStore(root);
  const found = store.events.filter((e) => isOpen(e) && (typeof numbers === "function" ? numbers(e) : numbers.includes(e.n)));
  for (const e of found) { change(e); e.rev++; }
  if (found.length) writeStore(root, store);
  return found.map((e) => e.n);
}

/** What the supervisor takes on was told, however the message fared. */
export const markWorking = (root: string, numbers: readonly number[], assignment: string, waits = false) => mark(root, numbers, (e) => {
  if (e.member) return startOne(e, assignment, waits);
  e.status = "working"; e.assignment = assignment; delete e.tell; delete e.holder; delete e.heldAt;
});
/** The work ended without a live check: its events are open again. What a member brought goes by `closeOne`. */
export const markOpen = (root: string, assignment: string) => mark(root, (e) => !e.member && e.assignment === assignment, (e) => { e.status = e.sent === undefined ? "new" : "passed"; delete e.assignment; });
export const markDone = (root: string, numbers: readonly number[], live: string, answered?: string) => mark(root, numbers, (e) => { e.status = "done"; e.live = live; e.answered = answered; e.ended = e.member || e.assignment ? "work" : "handled"; delete e.tell; delete e.news; delete e.holder; delete e.heldAt; toTell(e, `live: ${live}`); });
export const dropEvents = (root: string, numbers: readonly number[], why: string) => mark(root, numbers, (e) => {
  e.status = "dropped"; e.why = why; delete e.tell; delete e.holder; delete e.heldAt;
  toTell(e, `declined: ${why}`);
  if (e.news !== "withdrawn") delete e.news;
});

/** Everything a page needs. */
export function eventsView(root: string) {
  const dir = eventsDir(root);
  try {
    const settings = settingsOf(root), store = readStore(root);
    const triggers = settings.triggers.map((t) => ({ ...t, state: store.state[t.name] ?? {} }));
    return { dir, triggers, gather: settings.gather, limit: settings.limit, events: [...store.events].reverse(), used: store.sends.filter((at) => Date.now() - at < RULES.day).length };
  } catch (e) {
    return { dir, triggers: [], gather: 10, limit: 24, events: [], used: 0, problem: (e as Error).message };
  }
}
