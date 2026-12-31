// What the whole team used since a given moment. Filled by ledger.ts as it counts.

/** Five minutes: how closely "since" holds for AIU and dollars. Hours are exact. */
export const SLOT = 5 * 60_000;

/** `noAiu`, `noUsd`: members with an amount in this time that is not known, so `nano` or `usd` misses it. */
export type Slot = { nano?: number; usd?: number; noAiu?: string[]; noUsd?: string[] };
/** A clone that was removed. `read`: its chat's log was read to the end after that, so it is in the figures. `job`: its assignment. */
export type Removed = { name: string; at: number; job?: string; session?: string; read?: true };
/**
 * `from`: nothing before this is in here; 0 if the team is counted from its start. `spans`: when anyone worked, sorted, none overlapping.
 * `gaps`: by member and reason, joined by a zero byte, the last time something of that member was missed.
 */
export type Used = { from: number; spans: [number, number][]; slots: Record<string, Slot>; gaps?: Record<string, number>; clones?: Removed[] };

export function gap(used: Used | undefined, name: string, why: Lack, at: number) {
  if (!used) return;
  const gaps = used.gaps ??= {}, key = `${name}\0${why}`;
  gaps[key] = Math.max(gaps[key] ?? 0, at);
}

/** How many removed clones are kept: those that are read go first. */
const KEPT_CLONES = 100;
export function removed(used: Used, clone: Removed) {
  const all = [...(used.clones ?? []), clone];
  const unread = all.filter((c) => !c.read).slice(-KEPT_CLONES);
  // One that is dropped unread stays named for its period.
  for (const c of all.filter((c) => !c.read && !unread.includes(c))) gap(used, c.name, "a clone removed before it was counted", c.at);
  used.clones = all.filter((c) => unread.includes(c) || (c.read && all.length - all.indexOf(c) <= KEPT_CLONES - unread.length));
}

export const emptyUsed = (from: number): Used => ({ from, spans: [], slots: {} });

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
export const isUsed = (x: unknown): x is Used => isObject(x) && Number.isFinite(x.from) && isObject(x.slots) && Object.values(x.slots).every(isObject)
  && Array.isArray(x.spans) && x.spans.every((s) => Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1]));

export function cover(spans: [number, number][], start: number, end: number) {
  let i = spans.length;
  while (i && spans[i - 1]![1] >= start) i--;
  let j = i;
  for (; j < spans.length && spans[j]![0] <= end; j++) {
    start = Math.min(start, spans[j]![0]);
    end = Math.max(end, spans[j]![1]);
  }
  spans.splice(i, j - i, [start, end]);
}

/** Books what a member used up to `at`. `unpriced` and `stopped`: calls whose amount is not known. */
export function tally(used: Used | undefined, seat: string, at: number, unit: "aiu" | "usd",
  what: { workedMs?: number; nano?: number; usd?: number; unpriced?: number; stopped?: number }) {
  if (!used || at < used.from) return;
  if (what.workedMs) cover(used.spans, Math.max(used.from, at - what.workedMs), at);
  const amount = unit === "aiu" ? what.nano : what.usd, unknown = !!(what.unpriced || what.stopped);
  if (!amount && !unknown) return;
  const slot = used.slots[Math.floor(at / SLOT)] ??= {};
  if (amount) slot[unit === "aiu" ? "nano" : "usd"] = (slot[unit === "aiu" ? "nano" : "usd"] ?? 0) + amount;
  const none = unit === "aiu" ? "noAiu" : "noUsd";
  if (unknown && !slot[none]?.includes(seat)) (slot[none] ??= []).push(seat);
}

/** Why a member's use is not all in the figures. */
export type Lack = "no log" | "a call without a price" | "a turn without a dollar total" | "not counted" | "a clone removed before it was counted"
  | "a turn that has not ended" | "a command in the background" | "a long silence the log does not explain" | "counted by an older version"
  | "its log was rewritten" | "a chat that could not be looked up" | "an unfinished line in its log" | "a command whose start or end the log does not show";
export type Missing = { name: string; why: Lack };
export type Amount = { value: number; missing: Missing[] };
/** `from`: set if the count starts later than `since`. `aiu`, `usd`: only for a team that has such a member. */
export type TeamUse = { since: number; from?: number; hours: Amount; aiu?: Amount; usd?: Amount };

type Log = {
  seat: string; missing?: boolean; at?: number; idle?: boolean;
  /** When the log was first found missing, and the last turn seen since. */ noLogSince?: number; turned?: number;
  /** Commands that were still running when their call returned, by shell id. */ bg?: Record<string, { from: number }>;
  /** When a last line without its end was first seen. */ unfinished?: number;
};
type Counted = {
  sessions: Record<string, Log>;
  uncounted: Record<string, string>;
  bills?: { used?: Used; sessions: Record<string, Log & { waiting?: Record<string, number> }> };
};

/** The whole team's use since `since`: hours as worked clock time in ms, AIU and dollars in billionths. Undefined before anything can be.
 * `gone`: clones of that time that are in no figure. */
export function usedSince(ledger: Counted, since: number, gone: readonly string[] = []): TeamUse | undefined {
  const used = ledger.bills?.used;
  if (!used) return;
  const sessions = Object.values(ledger.sessions), chats = Object.values(ledger.bills!.sessions);
  const slots = Object.entries(used.slots).filter(([n]) => Number(n) >= Math.floor(since / SLOT)).map(([, s]) => s);
  const hours = used.spans.reduce((a, [start, end]) => a + Math.max(0, end - Math.max(start, since)), 0);
  // `uncounted` lists Pi and Claude members too; theirs are counted from their chats, if Paseo named one.
  const billed = (p: string) => p === "pi" || p === "claude";
  const outside: Missing[] = Object.entries(ledger.uncounted).filter(([, p]) => !billed(p)).map(([name]) => ({ name, why: "not counted" }));
  const chatless: Missing[] = Object.entries(ledger.uncounted).filter(([name, p]) => billed(p) && !chats.some((c) => c.seat === name)).map(([name]) => ({ name, why: "no log" }));
  const open = (list: readonly Log[]): Missing[] => list.flatMap((s): Missing[] => [
    // What a log that is gone missed lies after it was last read: it counts while a failed read or a turn since is in the period.
    ...(s.missing && (s.noLogSince === undefined || Math.max(s.noLogSince, s.turned ?? 0) >= since) ? [{ name: s.seat, why: "no log" as const }] : []),
    ...(!s.missing && s.idle === false && (s.at ?? 0) >= since ? [{ name: s.seat, why: "a turn that has not ended" as const }] : []),
    // It runs in the period if its chat has been heard of in it: a server can run for long.
    ...(Object.values(s.bg ?? {}).some(({ from }) => Math.max(from, s.at ?? 0) >= since) ? [{ name: s.seat, why: "a command in the background" as const }] : []),
    ...(s.unfinished !== undefined && Math.max(s.unfinished, s.at ?? 0) >= since ? [{ name: s.seat, why: "an unfinished line in its log" as const }] : []),
  ]);
  const noted: Missing[] = Object.entries(used.gaps ?? {}).filter(([, at]) => at >= since).map(([key]) => {
    const [name, why] = key.split("\0") as [string, Lack];
    return { name, why };
  });
  const unpriced = (key: "noAiu" | "noUsd"): Missing[] => slots.flatMap((s) => s[key] ?? []).map((name) => ({ name, why: "a call without a price" }));
  const waiting: Missing[] = chats.filter((c) => Object.keys(c.waiting ?? {}).length && (c.at ?? Infinity) >= since).map((c) => ({ name: c.seat, why: "a turn without a dollar total" }));
  const amount = (value: number, ...lacks: Missing[][]): Amount => ({ value, missing: [...new Map(lacks.flat().map((m) => [`${m.name}\0${m.why}`, m])).values()] });
  const sum = (key: "nano" | "usd") => slots.reduce((a, s) => a + (s[key] ?? 0), 0);
  // A clone can run on another provider's model than its member, so it may be missing from every figure.
  const clones: Missing[] = [...gone, ...(used.clones ?? []).filter((c) => !c.read && c.at >= since).map((c) => c.name)]
    .map((name) => ({ name, why: "a clone removed before it was counted" }));
  return {
    since, ...(used.from > since ? { from: used.from } : {}),
    hours: amount(hours, outside, chatless, open(sessions), open(chats), noted, clones),
    ...(sessions.length ? { aiu: amount(sum("nano") / 1e9, outside, open(sessions), noted, unpriced("noAiu"), clones) } : {}),
    ...(chats.length || chatless.length ? { usd: amount(sum("usd") / 1e9, outside, chatless, open(chats), noted, unpriced("noUsd"), waiting, clones) } : {}),
  };
}
