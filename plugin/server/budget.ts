// The team's budget: what the user set, what of it is used, and whether it stops the team.
// Only the user's screens change it. It is kept outside the workspace, so no tool of a member writes it unasked.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./core/kn.ts";
import { SLOT, usedSince, type Used } from "./core/used.ts";
import { eventsDir } from "./paseo-config.ts";
import { countNew, isCatchingUp, readLedger } from "./metrics.ts";
import { aiu, duration, money, stamp } from "../shared/format.ts";

export const WEEK = 7 * 86_400_000;
export const UNITS = ["hours", "aiu", "usd"] as const;
export type Unit = (typeof UNITS)[number];
export type Limits = Partial<Record<Unit, number>>;
/** A count that starts at `at`. `skip`: what the 5 minutes of `at` already held, which is before it. */
type Mark = { at: number; skip: number };
export type BudgetFile = {
  v: 1;
  /** Hours, AIU and dollars as typed. None: the team has no budget. */
  limits: Limits;
  since: number;
  skip?: Limits;
  weekly?: boolean;
  /** "Another X": this unit counts from there. */
  again?: Partial<Record<Unit, Mark>>;
  /** By unit: the count and limit for which the supervisor was told to finish. */
  told80?: Partial<Record<Unit, string>>;
  /** Set while the team is stopped, so that it is told once and what waits goes out once. `manual`: the user's "Stop the team". */
  stop?: { unit: Unit; at: number; left?: true; manual?: string };
  /** Full dollar budgets the user has answered with "Go on", and the highest told. */
  dollars?: { key: string; answered: number; told: number };
  /** Urgent events the user was told of during this stop. */
  alerts?: number[];
  /** Messages for members whose chat is not started yet. `sending`: when it was last handed to Paseo. */
  parked?: { seat: string; text: string; sending?: number }[];
};

/** How many messages wait for the budget: for members without a chat, and in `compactor`. */
export function waitingForBudget(compactor: { budgetKept(root: string): { waiting: string[] }[] }, root: string): number {
  const b = readBudget(root);
  return (b && b !== "unreadable" ? b.parked?.length ?? 0 : 0) + compactor.budgetKept(root).reduce((n, k) => n + k.waiting.length, 0);
}

/** Takes one such message off the list: it has gone out, or nothing needs it any more. */
export function dropParked(root: string, p: { seat: string; text: string }) {
  changeBudget(root, (b) => {
    const at = b.parked?.findIndex((o) => o.seat === p.seat && o.text === p.text) ?? -1;
    if (at >= 0) b.parked!.splice(at, 1);
    if (!b.parked?.length) delete b.parked;
  });
}

const fileOf = (root: string) => join(eventsDir(root), "budget.json");
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const amount = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x > 0;
const valid = (x: unknown): x is BudgetFile => isObject(x) && x.v === 1 && Number.isFinite(x.since) && isObject(x.limits) && Object.entries(x.limits).every(([u, n]) => (UNITS as readonly string[]).includes(u) && amount(n));

/** Undefined: no budget was ever set. "unreadable": there is a file that cannot be understood. */
export function readBudget(root: string): BudgetFile | "unreadable" | undefined {
  if (!existsSync(fileOf(root))) return;
  try {
    const b: unknown = JSON.parse(readFileSync(fileOf(root), "utf8"));
    if (valid(b)) return b;
  } catch (e) {
    console.error("[capsule] the budget could not be read:", e);
  }
  return "unreadable";
}

function write(root: string, b: BudgetFile) {
  const file = fileOf(root);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeTextAtomic(file, `${JSON.stringify(b, null, 1)}\n`);
}

/** For what this module and budget-run.ts keep in the file. Nothing happens for a team without one. */
export function changeBudget<T>(root: string, change: (b: BudgetFile) => T): T | undefined {
  const b = readBudget(root);
  if (!b || b === "unreadable") return;
  const out = change(b);
  write(root, b);
  return out;
}

export const periodStart = (b: BudgetFile, now: number) => (b.weekly && now > b.since ? b.since + Math.floor((now - b.since) / WEEK) * WEEK : b.since);

/** Where this unit counts from now: the start of the period, or a later "Another". */
function markOf(b: BudgetFile, unit: Unit, now: number): Mark {
  const start = periodStart(b, now), again = b.again?.[unit];
  return again && again.at >= start ? again : { at: start, skip: start === b.since ? b.skip?.[unit] ?? 0 : 0 };
}

export type Figure = { unit: Unit; limit: number; used: number; atLeast: boolean; from: number; key: string };

/** `used` in the unit of the limit. */
function figureOf(root: string, b: BudgetFile, unit: Unit, now: number): Figure {
  const mark = markOf(b, unit, now), ledger = readLedger(root), use = ledger && usedSince(ledger, mark.at);
  const found = use && (unit === "hours" ? use.hours : unit === "aiu" ? use.aiu : use.usd);
  const value = unit === "hours" ? (found?.value ?? 0) / 3_600_000 : found?.value ?? 0;
  const limit = b.limits[unit]!;
  // Rounded to the billionth that is stored: without it, what exactly fills a limit can read a hair under it.
  return { unit, limit, used: Math.max(0, Math.round((value - mark.skip) * 1e9) / 1e9), from: mark.at, key: `${mark.at}/${limit}`,
    atLeast: !use || !!use.from || !!found?.missing.length || isCatchingUp(root) };
}

export type BudgetState = {
  budget: BudgetFile;
  figures: Figure[];
  /** Why no turn starts by Capsule's doing now. Dollars only by the user's "Stop the team". */
  stopped?: Figure & { manual?: true };
  /** A dollar budget that is used up and not answered. */
  asks?: Figure;
};

export function budgetState(root: string, now = Date.now()): BudgetState | undefined {
  const b = readBudget(root);
  if (!b || b === "unreadable" || !Object.keys(b.limits).length) return;
  const figures = UNITS.filter((u) => b.limits[u]).map((u) => figureOf(root, b, u, now));
  const manual = b.stop?.manual && figures.find((f) => f.unit === "usd" && b.stop!.manual === f.key);
  // The one that was reached first keeps its name while it is reached.
  const full = figures.filter((f) => f.unit !== "usd" && f.used >= f.limit);
  const stopped = full.find((f) => f.unit === b.stop?.unit) ?? full[0] ?? (manual ? { ...manual, manual: true as const } : undefined);
  const usd = figures.find((f) => f.unit === "usd"), answered = usd && b.dollars?.key === usd.key ? b.dollars.answered : 0;
  return { budget: b, figures, ...(stopped ? { stopped } : {}), ...(usd && !stopped && timesFull(usd) > answered ? { asks: usd } : {}) };
}

/** How often a figure has filled its limit. In whole billionths: as fractions, 3.3 of 1.1 is not yet the third time. */
export const timesFull = (f: Figure) => Math.floor(Math.round(f.used * 1e9) / Math.max(1, Math.round(f.limit * 1e9)));

/** A limit that can stop the team: messages then wait in Capsule, not in Paseo's queue, which would start a turn by itself. */
export function mayStop(root: string): boolean {
  const b = readBudget(root);
  return !!b && b !== "unreadable" && !!(b.limits.hours || b.limits.aiu || (b.limits.usd && b.stop?.manual));
}

export const budgetStops = (root: string) => mayStop(root) && !!budgetState(root)?.stopped;

/** Turns that ended a moment ago and are still being counted, by team. */
const settling = new Map<string, Set<Promise<unknown>>>();
export function counting(root: string, work: Promise<unknown>) {
  const all = settling.get(root) ?? new Set();
  settling.set(root, all.add(work));
  void work.catch(() => {}).finally(() => all.delete(work));
}

/** How long a count is waited for before the figures are taken as they are. */
export const SETTLE = { ms: 10_000 };

/** Brings the count up to date before it is judged. Nothing for a team whose budget cannot stop it. */
export async function upToDate(root: string) {
  if (!mayStop(root)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((done) => { timer = setTimeout(done, SETTLE.ms); });
  await Promise.race([Promise.allSettled([...(settling.get(root) ?? [])]).then(() => countNew(root)), late]).catch((e) => console.error("[capsule] the use was not counted for the budget:", e));
  clearTimeout(timer);
}

/** What the 5 minutes of now already hold: it is before a count that starts now. */
function heldNow(root: string, now: number): Limits {
  const used: Used | undefined = readLedger(root)?.bills?.used, slot = used?.slots[Math.floor(now / SLOT)];
  return { ...(slot?.nano ? { aiu: slot.nano / 1e9 } : {}), ...(slot?.usd ? { usd: slot.usd / 1e9 } : {}) };
}

/** The user's "Save" in Team settings. A first budget counts from now; a changed one goes on counting. */
export async function setBudget(root: string, limits: Limits, weekly: boolean, now = Date.now()) {
  const clean = Object.fromEntries(UNITS.filter((u) => amount(limits[u])).map((u) => [u, limits[u]!])) as Limits;
  const before = readBudget(root);
  if (before && before !== "unreadable" && Object.keys(before.limits).length) {
    const { stop, again, ...rest } = before;
    // The user has acted: a "Leave it stopped" or "Stop the team" is over.
    const next: BudgetFile = { ...rest, limits: clean, weekly: weekly || undefined, ...(again ? { again } : {}), ...(stop ? { stop: { unit: stop.unit, at: stop.at } } : {}) };
    write(root, next);
    return;
  }
  if (!Object.keys(clean).length) return;
  const kept = before && before !== "unreadable" ? before : undefined;
  write(root, { v: 1, limits: clean, since: now, skip: heldNow(root, now), ...(weekly ? { weekly } : {}), ...(kept?.stop ? { stop: { unit: kept.stop.unit, at: kept.stop.at } } : {}), ...(kept?.parked ? { parked: kept.parked } : {}) });
  await countNew(root);
}

// A count that starts anew takes what the 5 minutes already hold before anything is counted, never after: what is booked
// while the logs are read is then in the new period. The other way round it would be skipped and the figure too low.
export async function countFromNow(root: string, now = Date.now()) {
  changeBudget(root, (b) => {
    Object.assign(b, { since: now, skip: heldNow(root, now) });
    delete b.again;
    delete b.told80;
    delete b.dollars;
    if (b.stop) b.stop = { unit: b.stop.unit, at: b.stop.at };
  });
  await countNew(root);
}

/** "Another 600 AIU": that limit counts anew from now. The others go on counting, and a week keeps its start. */
export async function another(root: string, unit: Unit, now = Date.now()) {
  changeBudget(root, (b) => {
    (b.again ??= {})[unit] = { at: now, skip: heldNow(root, now)[unit] ?? 0 };
    if (b.stop) b.stop = { unit: b.stop.unit, at: b.stop.at };
  });
  await countNew(root);
}

export const leaveStopped = (root: string) => void changeBudget(root, (b) => { if (b.stop) b.stop.left = true; });

/** "Go on, ask again at $100": the next card comes at the next full budget. */
export function goOnDollars(root: string) {
  const usd = budgetState(root)?.figures.find((f) => f.unit === "usd");
  if (usd) changeBudget(root, (b) => { b.dollars = { key: usd.key, answered: timesFull(usd), told: timesFull(usd) }; });
}

/** "Stop the team" on the dollar card: the same stop as for hours and AIU, until the user changes the budget or a new week starts. */
export function stopTeam(root: string) {
  const usd = budgetState(root)?.figures.find((f) => f.unit === "usd");
  if (usd) changeBudget(root, (b) => { b.stop = { unit: "usd", at: Date.now(), manual: usd.key, left: true }; });
}

export const writeAmount = (unit: Unit, n: number) => (unit === "hours" ? duration(n * 3_600_000) : unit === "aiu" ? `${aiu(n)} AIU` : money(n));
/** An amount the user typed, or a multiple of it: to the billionth, without what arithmetic on fractions adds. */
const exact = (n: number) => n.toFixed(9).replace(/\.?0+$/, "");
export const limitText = (unit: Unit, n: number) => (unit === "hours" ? `${exact(n)} h` : unit === "aiu" ? `${exact(n)} AIU` : `$${exact(n)}`);
export const UNIT_NAME: Record<Unit, string> = { hours: "Hours", aiu: "AIU", usd: "Dollar" };

/** "at least 512 of 600 AIU". */
export function ofText(f: Figure): string {
  const used = f.unit === "aiu" ? aiu(f.used) : writeAmount(f.unit, f.used);
  return `${f.atLeast ? "at least " : ""}${f.unit === "usd" ? `about ${used}` : used} of ${limitText(f.unit, f.limit)}`;
}

/** The unit furthest along, for the one bar. */
export const furthest = (s: BudgetState) => s.stopped ?? [...s.figures].sort((a, b) => b.used / b.limit - a.used / a.limit)[0]!;

export const nextStart = (s: BudgetState, now = Date.now()) => (s.budget.weekly ? periodStart(s.budget, now) + WEEK : undefined);

/** For the supervisor's lookup. */
export function budgetLine(root: string): string | undefined {
  const s = budgetState(root);
  if (!s) return;
  const figures = s.figures.map(ofText).join(", ");
  return s.stopped
    ? `Budget: ${figures}. The team is stopped: nothing new starts until the user raises or restarts the budget. What you assign or send now waits and goes out then. Only the user can change it; tell them if they ask.`
    : `Budget: ${figures}${s.budget.weekly ? `, again from ${stamp(nextStart(s)!)}` : ""}. Only the user can change it.`;
}
