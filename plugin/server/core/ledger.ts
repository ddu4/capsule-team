// What the team cost and how long it worked, counted from the logs. Only numbers, ids, days and kinds: never message text.
import { createHash } from "node:crypto";
import { replyCall } from "../tool-name.ts";
import type { Event } from "./log.ts";
import { cover, gap as missed, tally, type Used } from "./used.ts";

export type Kind = "work" | "review" | "corr" | "sup";
/** `nano`: billionths of an AIU, of the calls with a price. `unpriced`: calls whose price is not known, so `nano` misses them. */
export type Cell = { nano: number; workedMs: number; unpriced: number };
export type Session = {
  seat: string; offset: number;
  /** Looked through up to here without finding the end of the line at `offset`. */ seen?: number;
  /** Of the log before `seen` or `offset`: see `markAt`. */ mark?: string;
  /** Time of the last event counted, and the events counted at that time. */ at?: number; atIds?: string[];
  /** The assignment of the last message that named one. */ job?: string; review?: boolean;
  /** Its turn has ended: the time until something is done again is no work. */ idle?: boolean;
  /** The turn answers another member's question: it is no part of the job. */ aside?: boolean;
  /** Assignments on which a review or check found problems: what follows on them is correction. */ fixed?: string[];
  /** The log was rewritten: events before this time, and those of `atIds`, are counted already. */ skip?: number;
  missing?: boolean;
  /** When the log was first found missing, and the last turn seen since. */ noLogSince?: number; turned?: number;
  /** The supervisor's turn has a permission request from Capsule in it. */ asked?: boolean;
  /** How far this version had read when it last did: anything else was read by an older one. */ mine?: number;
  /** Tool calls that run, by id, and permission requests that wait, by request id with the call. */ tools?: Record<string, ToolCall>; asks?: Record<string, string>;
  /** Commands that were still running when their call returned, by shell id. */ bg?: Record<string, Shell>;
  /** Shells whose launch was seen and whose end is accounted for: to read or stop one of these again tells nothing new. */ over?: string[];
  /** While one runs: the time that is in this member's worked time already. */ ran?: [number, number][];
  /** When a last line without its end was first seen: what it says is not counted. */ unfinished?: number;
};
type ToolCall = { name: string; at: number; loose?: boolean; shell?: string };
export type Ledger = {
  v: 1;
  sessions: Record<string, Session>;
  /** By local day, then member. */ days: Record<string, Record<string, Partial<Record<Kind, Cell>>>>;
  jobs: Record<string, Cell>;
  /** Members without a Copilot log, by the provider they run on: their cost and time are not known. */
  uncounted: Record<string, string>;
  /** The calls of the supervisor's turns from a permission request on, each once. A part of its cost, not beside it. Missing until there is one. */
  decided?: Omit<Cell, "workedMs">;
  /** What is billed in dollars, and the tokens of all members. A file may lack it. */
  bills?: Bills;
};

/**
 * `usd`: billionths of a dollar at list price. `input`: all that went in, cache reads and writes too; `cached`: the part read from the
 * cache. `unpriced`: calls or turns whose dollars are not known. `untold`: calls whose tokens are not known.
 */
export type Bill = { usd: number; input: number; cached: number; output: number; workedMs: number; unpriced: number; untold: number; /** Stopped calls, which Pi writes without tokens and price. */ stopped?: number };
export type Part = { offset: number; seen?: number; mark?: string };
/** A chat of a Pi or Claude Code member, counted from its own log. */
export type Chat = Session & {
  provider: "pi" | "claude";
  file: string;
  /** Claude Code writes subagents and compaction into files of their own, by path from the chat's folder. */ parts?: Record<string, Part>;
  /** The last session total of Claude Code that is booked, or that the count starts from. */ usd?: number;
  /** It has calls from before the count began. */ old?: boolean;
  /** The session total Claude Code wrote when it last closed, if no call followed it. */ closed?: number;
  /** `closed` as it was at the first call that is counted; null if there was none. */ cut?: number | null;
  /** Whose the last turn that ended was. */ done?: { kind: Kind; job?: string; at: number };
  /** Input, cached, output and dollars counted of the last calls: Claude Code writes a message in several lines. */ msgs?: Record<string, [number, number, number, number]>;
  /** A short hash of each call that `msgs` no longer has, between commas. */ past?: string;
  /** A turn of it has ended. */ ended?: boolean;
  /** A new call since the last turn ended. */ called?: boolean;
  /** Ended turns of Claude Code that wait for a session total: how many of each job, "" for none. */ waiting?: Record<string, number>;
  /** The turn that runs is among them already, for a line that could not be read. */ lost?: boolean;
};
export type Bills = {
  /** Calls before this time are not counted. 0: the team is counted from its start. */ since: number;
  sessions: Record<string, Chat>;
  days: Record<string, Record<string, Partial<Record<Kind, Bill>>>>;
  jobs: Record<string, Bill>;
  /** Jobs some of which ran before `since`. */ partial?: Record<string, true>;
  /** For all members together (used.ts). */ used?: Used;
};

/** How Capsule's question to the supervisor about permission requests starts (decides.ts). */
export const PERMISSIONS = "[notice: permissions] [capsule → supervisor]";


export const emptyLedger = (): Ledger => ({ v: 1, sessions: {}, days: {}, jobs: {}, uncounted: {} });

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isCell = (x: unknown) => isObject(x) && ["nano", "workedMs", "unpriced"].every((k) => Number.isFinite(x[k]));
const all = (x: unknown, ok: (v: unknown) => unknown) => isObject(x) && Object.values(x).every(ok);
export const isLedger = (x: unknown): x is Ledger => isObject(x) && x.v === 1 && isObject(x.uncounted)
  && all(x.sessions, (s) => isObject(s) && typeof s.seat === "string" && Number.isSafeInteger(s.offset) && (s.offset as number) >= 0
    && (s.seen === undefined || Number.isSafeInteger(s.seen) && (s.seen as number) >= (s.offset as number)) && [s.fixed, s.atIds].every((l) => l === undefined || Array.isArray(l)))
  && all(x.days, (day) => all(day, (kinds) => all(kinds, isCell))) && all(x.jobs, isCell);

const isBill = (x: unknown) => isObject(x) && ["usd", "input", "cached", "output", "workedMs", "unpriced", "untold"].every((k) => Number.isFinite(x[k]));
export const isBills = (x: unknown): x is Bills => isObject(x) && Number.isFinite(x.since)
  && all(x.sessions, (s) => isObject(s) && typeof s.seat === "string" && typeof s.file === "string" && Number.isSafeInteger(s.offset) && (s.provider === "pi" || s.provider === "claude"))
  && all(x.days, (day) => all(day, (kinds) => all(kinds, isBill))) && all(x.jobs, isBill);

export const emptyBills = (since: number): Bills => ({ since, sessions: {}, days: {}, jobs: {} });

/** A silence this long, or longer, is no work unless a tool runs through it. */
export const PAUSE = 5 * 60_000;
/** A guess: a longer silence is not believed of one command, as the computer may have slept through it. */
export const LONGEST = 2 * 3_600_000;
/** Tools that wait for the user. */
const USER_TOOLS = /^(ask_user|exit_plan_mode|AskUserQuestion|ExitPlanMode)$/;

/** What the log shows between two events: a tool that runs, or only a wait for the user. */
function between(session: Session) {
  const waits = new Set(Object.values(session.asks ?? {})), calls = Object.entries(session.tools ?? {});
  const running = calls.some(([id, c]) => !waits.has(id) && !USER_TOOLS.test(c.name));
  return { running, waiting: !running && (waits.size > 0 || calls.some(([, c]) => USER_TOOLS.test(c.name))) };
}

/** A command that goes on after its call returned. `from`: its launch. `loose`: detached or started to run on, so it may be a server. */
type Shell = { from: number; loose?: boolean };
const UNSEEN = "a command whose start or end the log does not show";

function closeShell(session: Session, shellId: string) {
  delete session.bg?.[shellId];
  session.over = [...(session.over ?? []).filter((x) => x !== shellId), shellId].slice(-100);
}

/**
 * Notes what a tool or permission event changes: what runs, what waits, and commands that go on after their call, each known by its
 * shell id. Returns one whose end this event shows. What else becomes of one is noted as missed.
 */
function follow(session: Session, e: Event, at: number, used: Used | undefined): Shell | undefined {
  const d = e.data ?? {}, id = String(d.toolCallId ?? ""), request = String(d.requestId ?? id);
  if (e.type === "tool.execution_start" && id) {
    (session.tools ??= {})[id] = { name: String(d.toolName ?? ""), at, ...(d.loose ? { loose: true } : {}), ...(d.shell !== undefined ? { shell: String(d.shell) } : {}) };
  } else if (e.type === "tool.execution_complete" && id) {
    const call = session.tools?.[id];
    delete session.tools?.[id];
    const named = call?.shell, unseen = named !== undefined && !session.bg?.[named] && !session.over?.includes(named);
    if (d.runs !== undefined && call && named === undefined) {
      (session.bg ??= {})[String(d.runs)] = { from: call.at, ...(call.loose ? { loose: true } : {}) };
      // A shell id can be used again.
      session.over = session.over?.filter((x) => x !== String(d.runs));
      cover(session.ran ??= [], call.at, at);
    } else if ((d.runs !== undefined || d.stopped !== undefined) && !call) missed(used, session.seat, UNSEEN, at);
    else if (d.stopped !== undefined) {
      const stopped = String(d.stopped), shell = session.bg?.[stopped];
      if (!shell && !session.over?.includes(stopped)) missed(used, session.seat, UNSEEN, at);
      closeShell(session, stopped);
      return shell;
    } else if (d.done && named !== undefined) {
      // It ended some time before it was asked for.
      if (session.bg?.[named] || unseen) missed(used, session.seat, UNSEEN, at);
      closeShell(session, named);
    } else if (d.done && d.over !== undefined) closeShell(session, String(d.over));
    else if (d.runs !== undefined && unseen) missed(used, session.seat, UNSEEN, at);
  } else if (e.type.endsWith(".requested")) (session.asks ??= {})[request] = id;
  else if (e.type.endsWith(".completed")) {
    // A call that waited for permission starts when it is given.
    const call = session.tools?.[session.asks?.[request] ?? ""];
    if (call) call.at = at;
    delete session.asks?.[request];
  }
}

/** The text of Capsule's message to an author whose review or check found problems (gates.ts). */
export const FOUND_PROBLEMS = "found problems: read ";

/** Where a delivered request starts, in this and the older form, and where the message after a compaction does. */
const START = /(?<=^|\n\n)(?:\[type: ([a-z_]+)\] \[assignment: (A-\d+) r\d+\]|\[assignment (A-\d+)\]|# New message\n)/g;
const endOf = (id: string, typed: boolean) => typed
  ? new RegExp(`^(?:${replyCall(id)}|Reply: (?:none needed,|write one short line )[^\\n]*end your turn)`, "gm")
  : /then end your turn\./g;
const FIX = new RegExp(`^Ask: The [^\\n]* of [^\\n]* ${FOUND_PROBLEMS}`, "m");
/** The header of another member's question (questions.ts). What it quotes of the question starts with "> ". */
const QUESTION = /^\[notice: Q-\d+\] \[capsule → [^\]\n]+\] \S+ asks you, for its /m;

/**
 * Which assignment the requests in a message are about; of several, the last. A request is taken whole, from its header to its own
 * reply line, so headers that it quotes do not count.
 */
function heard(session: Session, content: string, steering: boolean) {
  const resumed = content.startsWith("[after compaction]"), start = new RegExp(START);
  let found: { id: string; type: string; text: string }[] = [];
  for (let m = start.exec(content); m; m = start.exec(content)) {
    const [head, type, id = m[3]] = m;
    // After a compaction the role and the open work come first: only what follows them is new.
    if (head.startsWith("#")) {
      if (resumed) found = [];
      continue;
    }
    const end = endOf(id, !!type);
    end.lastIndex = m.index + head.length;
    if (!end.exec(content)) continue;
    found.push({ id, type, text: content.slice(m.index, end.lastIndex) });
    start.lastIndex = end.lastIndex;
  }
  // A question that steers a running turn leaves that turn what it is.
  if (!steering) session.aside = QUESTION.test(content) && found.every((f) => f.type === "fyi");
  for (const { id, type, text } of found) {
    if (type === "fyi") continue;
    session.job = id;
    session.review = type === "review";
    if (text.slice(0, text.indexOf("\n")).includes("[capsule → ") && FIX.test(text) && !session.fixed?.includes(id)) (session.fixed ??= []).push(id);
  }
}

const keyOf = (e: Event) => e.id ?? createHash("sha1").update(JSON.stringify([e.type, e.agentId, e.data])).digest("hex").slice(0, 16);

export function dayOf(at: number) {
  const d = new Date(at), two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

const cell = (): Cell => ({ nano: 0, workedMs: 0, unpriced: 0 });
export const bill = (): Bill => ({ usd: 0, input: 0, cached: 0, output: 0, workedMs: 0, unpriced: 0, untold: 0 });

/** What a session's turn is doing now: the kind of its cost, and the assignment it counts for. */
function whose(session: Session): { kind: Kind; job?: string } {
  const supervisor = session.seat === "supervisor", job = supervisor || session.aside ? undefined : session.job;
  return { kind: supervisor ? "sup" : job && session.review ? "review" : job && session.fixed?.includes(job) ? "corr" : "work", job };
}

/** Adds to the member's cell of the day and to the job's. */
function into<T extends Record<string, number>>(days: Record<string, Record<string, Partial<Record<Kind, T>>>>, jobs: Record<string, T>, empty: () => T,
  seat: string, { kind, job }: { kind: Kind; job?: string }, at: number, what: Partial<T>) {
  const cells = [((days[dayOf(at)] ??= {})[seat] ??= {})[kind] ??= empty()];
  if (job) cells.push(jobs[job] ??= empty());
  for (const c of cells as Record<string, number>[]) for (const [k, n] of Object.entries(what)) c[k] = (c[k] ?? 0) + (n as number);
}

const add = (ledger: Ledger, session: Session, at: number, what: Partial<Cell>) => {
  tally(ledger.bills?.used, session.seat, at, "aiu", what);
  into(ledger.days, ledger.jobs, cell, session.seat, whose(session), at, what);
};
export const addBill = (bills: Bills, seat: string, of: { kind: Kind; job?: string }, at: number, what: Partial<Bill>) => {
  tally(bills.used, seat, at, "usd", what);
  into(bills.days, bills.jobs, bill, seat, of, at, what);
};

const amount = (x: unknown) => (Number.isFinite(x) && (x as number) >= 0 ? (x as number) : undefined);

/** The tokens of a call that Copilot records. */
function tokens(e: Event): Partial<Bill> {
  const use = e.type === "session.usage_record" ? e.data?.usage : e.data?.compactionTokensUsed;
  const input = amount(use?.inputTokens), output = amount(use?.outputTokens);
  return input === undefined || output === undefined ? { untold: 1 } : { input, output, cached: amount(use.cacheReadTokens) ?? 0 };
}

/** The last calls of a chat whose numbers are kept: a later line of one adds only what it has more. */
const REMEMBERED = 40;
/** Of an older call only this is kept, so that one written again is not counted again. */
const pastOf = (key: string) => `,${createHash("sha1").update(key).digest("hex").slice(0, 10)},`;

/**
 * A call of a Pi or Claude Code chat: `data.tokens` is input, cached and output, null if they are not known. `data.usd` is its price in
 * billionths of a dollar, null if it has none, undefined if dollars do not come from the log. `data.stopped`: its zeros tell nothing.
 */
function billed(bills: Bills, chat: Chat, e: Event, at: number) {
  const known = e.data.tokens !== null;
  const [input, cached, output] = (e.data.tokens ?? [0, 0, 0]) as number[], usd = e.data.usd as number | null | undefined;
  if (at < bills.since) {
    if (input || output || !known) chat.old = true;
    return;
  }
  const empty = known && !input && !output && !usd;
  // Claude Code writes a failed request as a call with no tokens.
  if (empty && !e.data.stopped) return;
  const seen = (chat.msgs ??= {})[e.data.key as string];
  if (!seen && chat.past?.includes(pastOf(String(e.data.key)))) return;
  if (empty) {
    if (seen) return;
    chat.msgs[e.data.key] = [0, 0, 0, 0];
    addBill(bills, chat.seat, whose(chat), at, { stopped: 1 });
    forget(chat);
    return;
  }
  chat.cut ??= chat.closed ?? null;
  // A later line of a message is no new call: its turn is counted by the first.
  if (!seen) chat.called = true;
  const [i, c, o, u] = seen ?? [0, 0, 0, 0];
  const what = {
    input: Math.max(0, input! - i), cached: Math.max(0, cached! - c), output: Math.max(0, output! - o),
    usd: Math.max(0, (usd ?? 0) - u), unpriced: usd === null && !seen ? 1 : 0, untold: !known && !seen ? 1 : 0,
  };
  chat.msgs[e.data.key] = [Math.max(i, input!), Math.max(c, cached!), Math.max(o, output!), Math.max(u, usd ?? 0)];
  forget(chat);
  addBill(bills, chat.seat, whose(chat), at, what);
}

function forget(chat: Chat) {
  for (const old of Object.keys(chat.msgs!).slice(0, -REMEMBERED)) {
    delete chat.msgs![old];
    chat.past = (chat.past ?? ",") + pastOf(old).slice(1);
  }
}

/** A turn with a call has ended: a total is booked to it, and Claude Code's waits for one. */
function ended(chat: Chat, of: { kind: Kind; job?: string }, at: number) {
  delete chat.called;
  chat.done = { ...of, at };
  if (chat.provider !== "claude" || chat.lost) return;
  const waiting = (chat.waiting ??= {}), job = of.job ?? "";
  waiting[job] = (waiting[job] ?? 0) + 1;
}

/**
 * Books the session total Claude Code gave, in billionths of a dollar: what Paseo shows, or what Claude Code wrote when it closed,
 * whichever is further. What is new since the last booking goes to the turn that ended last.
 */
export function bookTotal(bills: Bills, id: string, shown: number | undefined, now = Date.now()) {
  const chat = bills.sessions[id];
  if (!chat) return;
  const total = Math.max(shown ?? 0, chat.closed ?? 0);
  if (!total) return;
  // A total can only start again with a new call: without one, a smaller one is an older reading that came late.
  if (chat.usd !== undefined && total < chat.usd && !chat.waiting && !chat.called) return;
  const book = (usd: number, unpriced = 0) => {
    const of = chat.done ?? { ...whose(chat), at: chat.at ?? now };
    if (usd || unpriced) addBill(bills, chat.seat, of, of.at, { usd, unpriced });
  };
  if (chat.usd === undefined) {
    // A chat that had calls before the count: the first total seen is where the count starts, unless it holds counted calls already.
    if (chat.old && chat.cut !== undefined) {
      if (chat.cut !== null) book(Math.max(0, total - chat.cut));
      else book(0, 1);
    } else if (!chat.old) book(total);
  // A smaller total is one that started again.
  } else book(total >= chat.usd ? total - chat.usd : total);
  if (total !== chat.usd) {
    delete chat.waiting;
    delete chat.lost;
  }
  chat.usd = total;
}

/** The price of the call an event records: a number, null if the event is a call without one, undefined if it is no call. */
function price(e: Event): number | null | undefined {
  let use: any;
  if (e.type === "session.usage_record") use = e.data?.usage ?? null;
  else if (e.type === "session.compaction_complete") use = e.data?.compactionTokensUsed ?? (e.data?.success === false && !e.broken ? undefined : null);
  if (use === undefined) return undefined;
  const nano = use?.copilotUsage?.totalNanoAiu;
  return Number.isFinite(nano) && nano >= 0 ? nano : null;
}

/**
 * Counts events of one session, in the order of its log. With `chat`, the events of a Pi or Claude Code log as chats.ts words them:
 * their time and dollars go to the bills. Of Copilot's, the AIU and time go to the ledger and the tokens to the bills.
 */
export function count(ledger: Ledger, id: string, events: readonly Event[], chat?: Chat) {
  const session: Session = chat ?? ledger.sessions[id]!, bills = ledger.bills;
  /** A command that went on after its call ended at `at`, as the log shows: the team and the member worked all the while. */
  const ranOn = ({ from, loose }: Shell, e: Event, at: number) => {
    // One that may be a server is not taken for work if it ran long.
    if (loose && at - from >= PAUSE) return missed(bills?.used, session.seat, "a command in the background", at);
    if (at - from > LONGEST) return missed(bills?.used, session.seat, "a long silence the log does not explain", at);
    if (!(at > from)) return;
    const ran = (session.ran ??= []);
    const rest = at - from - ran.reduce((a, [s, t]) => a + Math.max(0, Math.min(t, at) - Math.max(s, from)), 0);
    cover(ran, from, at);
    if (rest > 0) add(ledger, session, at, { workedMs: rest });
    tally(bills?.used, session.seat, at, "aiu", { workedMs: at - from });
    // What follows counts from here on.
    if (at > (session.at ?? 0)) (session.at = at, session.atIds = [keyOf(e)]);
  };
  for (const e of events) {
    // A session total is no event in time.
    if (chat && e.type === "bill.total") {
      chat.closed = e.data.usd;
      continue;
    }
    // A line of a Pi or Claude Code log that cannot be read and had a usage.
    if (chat && e.type === "bill.lost") {
      const when = Date.parse(e.timestamp) || session.at || Date.now();
      if (session.skip !== undefined) continue;
      if (when < bills!.since) chat.old = true;
      else {
        // Claude Code's dollars do not come from the line.
        addBill(bills!, session.seat, whose(session), when, { untold: 1, unpriced: chat.provider === "pi" ? 1 : 0 });
        // The turn ran, also if this was the line that would have ended it.
        if (chat.provider === "claude") {
          ended(chat, whose(session), when);
          chat.lost = true;
        }
      }
      continue;
    }
    // A line that cannot be read has no time: it counts at the time of the one before it.
    const at = e.broken ? session.at : Date.parse(e.timestamp);
    if (!at) continue;
    const toolEvent = /^(tool\.execution_|permission\.|elicitation\.|user_input\.)/.test(e.type);
    // Those of a subagent run within the call that started it.
    if (toolEvent && e.agentId) continue;
    // A command that ran on after its call: the log tells when it ended.
    if (e.type === "system.notification") {
      const kind = e.data?.kind;
      if (session.skip === undefined && kind?.type === "shell_completed") {
        const shell = session.bg?.[String(kind.shellId)];
        closeShell(session, String(kind.shellId));
        if (shell) ranOn(shell, e, at);
        else missed(bills?.used, session.seat, UNSEEN, at);
      }
      continue;
    }
    // A turn that starts within the work changes nothing: it would only split a pause.
    if (e.type === "assistant.turn_start" && (e.agentId || !session.idle)) continue;
    // Two events can have the same time, so at that time they are told apart by their ids.
    const counted = session.skip !== undefined && (!!e.broken || at < session.skip || (at === session.skip && !!session.atIds?.includes(keyOf(e))));
    const message = e.type === "user.message" && !e.agentId;
    // Their logs do not say whether a message found the member working.
    const delivery = e.data?.delivery ?? (chat ? (session.idle === false ? "steering" : "idle") : undefined);
    if (!counted) {
      if (session.skip !== undefined && at > session.skip) delete session.skip;
      const gap = session.at === undefined ? 0 : at - session.at;
      // The time up to a message was spent on what came before it, unless the member stood idle and waited for it.
      const waited = message && delivery === "idle";
      // A compaction takes time also between turns.
      const compacted = e.type === "session.compaction_complete" && e.data?.success !== false;
      const { running, waiting } = between(session);
      // The process was gone: what ran then did not run on.
      const died = e.type === "session.shutdown" || e.type === "session.resume";
      // Claude Code's log does not tell a command that runs from a request the user has not answered.
      const through = running && chat?.provider !== "claude" && !died && gap <= LONGEST;
      const worked = gap > 0 && !waited && (!session.idle || compacted) && !waiting && (gap < PAUSE || through);
      if (worked) {
        if (!chat) add(ledger, session, at, { workedMs: gap });
        else if (at >= bills!.since) addBill(bills!, session.seat, whose(session), at, { workedMs: gap });
        if (Object.keys(session.bg ?? {}).length) {
          cover(session.ran ??= [], at - gap, at);
          // A server can run for days.
          session.ran.splice(0, session.ran.length - 100);
        }
      } else if (running && !session.idle && gap >= PAUSE) missed(bills?.used, session.seat, "a long silence the log does not explain", at);
      // A call that was stopped is not recorded, so its price is not known.
      if (!chat && e.type === "abort" && !e.agentId && !session.idle && !running) tally(bills?.used, session.seat, at, "aiu", { stopped: 1 });
      if (died) {
        // What the process ran on is not known to have ended, nor when.
        if (Object.keys(session.bg ?? {}).length) missed(bills?.used, session.seat, "a command in the background", at);
        delete session.tools;
        delete session.asks;
        delete session.bg;
        delete session.ran;
      }
      if (session.at === undefined || at > session.at) {
        session.at = at;
        session.atIds = [];
      }
      if (at === session.at && !e.broken) (session.atIds ??= []).push(keyOf(e));
    }
    if (chat && (message || e.type === "assistant.turn_start")) delete chat.lost;
    if (message && typeof e.data?.content === "string") {
      const steering = delivery === "steering";
      heard(session, e.data.content, steering);
      if (bills && at < bills.since && session.job && session.seat !== "supervisor") (bills.partial ??= {})[session.job] = true;
      if (session.seat === "supervisor" && e.data.content.split("\n\n").some((part: string) => part.startsWith(PERMISSIONS))) session.asked = true;
      else if (!steering) delete session.asked;
    }
    if (!counted) {
      if (chat) {
        if (e.type === "bill.call") billed(bills!, chat, e, at);
      } else {
        const nano = price(e);
        if (nano !== undefined) {
          add(ledger, session, at, nano === null ? { unpriced: 1 } : { nano });
          if (bills && at >= bills.since) addBill(bills, session.seat, whose(session), at, tokens(e));
          if (session.asked) {
            const sum = (ledger.decided ??= { nano: 0, unpriced: 0 });
            if (nano === null) sum.unpriced++;
            else sum.nano += nano;
          }
        }
      }
    }
    // A closing total is out of date once a call follows it; the call above has read it first.
    if (chat && e.type === "bill.call") delete chat.closed;
    // A compaction between two turns is paid at its own time, not at that of the turn before.
    if (!counted && chat?.provider === "claude" && session.idle && at >= bills!.since && (e.type === "session.compaction_complete" || e.data?.compact)) {
      if (chat.called) ended(chat, whose(session), at);
      else chat.done = { ...whose(session), at };
    }
    // A turn ends with its checkpoint or an abort; the member works again from its next message, turn or call.
    // A turn without a message follows, for one, a command that finished in the background.
    if (toolEvent && !counted) {
      const ended = follow(session, e, at, bills?.used);
      if (ended) ranOn(ended, e, at);
    }
    if (!Object.keys(session.bg ?? {}).length) delete session.ran;
    if (!e.agentId && (e.type === "session.usage_checkpoint" || e.type === "abort")) {
      delete session.tools;
      delete session.asks;
      session.idle = true;
      session.aside = false;
      delete session.asked;
      if (chat?.called) ended(chat, whose(session), at);
      delete chat?.lost;
    } else if (e.type === "session.usage_record" || (e.type === "bill.call" && !e.agentId) || e.type === "assistant.turn_start" || message) session.idle = false;
  }
}
