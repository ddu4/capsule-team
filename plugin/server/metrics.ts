// Counts what the team costs and how long it works into .team/run/metrics.json. Nothing waits for this, and no fault here reaches a turn.
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { existsSync, mkdirSync, readdirSync, statSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { COPY_NAME } from "../shared/team.ts";
import { entries, sessionOf } from "./compaction.ts";
import { isClosedStatus, type Board } from "./core/board.ts";
import { claudeFile, isBilled, partFile, partsOf, readChat } from "./core/chats.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { bookTotal, count, emptyBills, emptyLedger, isBills, isLedger, type Bills, type Chat, type Ledger, type Part, type Session } from "./core/ledger.ts";
import { logPath, logSize, markAt, markIn, readSlice, type Event, type Slice } from "./core/log.ts";
import { emptyUsed, gap, isUsed, removed } from "./core/used.ts";
import { readJson } from "./files.ts";
import { answered } from "./queue.ts";
import { agentOf, openTeam, type Identity } from "./team.ts";

/** `slice`: how much of a log is counted in one go, without a pause. `flush`: Copilot writes the last usage record just after the turn. */
export const COUNT = { slice: 4 * 1024 * 1024, flush: 1_500 };

const fileOf = (root: string) => join(root, ".team", "run", "metrics.json");

/** The count so far; a new one if there is none or it is damaged. Undefined for the file of a later version, which is left alone. */
export function readLedger(root: string): Ledger | undefined {
  const found = readJson<unknown>(fileOf(root), undefined);
  if (found === undefined) return emptyLedger();
  if (isLedger(found)) {
    if (found.bills !== undefined && !isBills(found.bills)) {
      console.error(`[capsule] the dollars in ${fileOf(root)} are damaged; their count starts again.`);
      delete found.bills;
    }
    if (found.bills?.used !== undefined && !isUsed(found.bills.used)) {
      console.error(`[capsule] the sums of what the team used in ${fileOf(root)} are damaged; they start again.`);
      delete found.bills.used;
    }
    return found;
  }
  if ((found as { v?: unknown })?.v === 1) console.error(`[capsule] ${fileOf(root)} is damaged; the count starts again.`);
  if (Number((found as { v?: unknown })?.v) > 1) return undefined;
  // What was counted before is lost: the sums start now.
  const fresh = emptyLedger();
  fresh.bills = emptyBills(Date.now());
  fresh.bills.used = emptyUsed(Date.now());
  return fresh;
}

function save(root: string, ledger: Ledger) {
  if (!existsSync(join(root, ".team"))) return;
  mkdirSync(dirname(fileOf(root)), { recursive: true });
  writeTextAtomic(fileOf(root), JSON.stringify(ledger));
}

/**
 * Dollars and tokens are counted from the first time this is asked on: nothing before it is filled in. A team that has counted nothing
 * yet is counted whole, as its AIU are. The sums of what the team used start the same way.
 */
function billsOf(root: string, ledger: Ledger): Bills {
  const counted = [ledger.sessions, ledger.days, ledger.uncounted].some((r) => Object.keys(r).length);
  const bills = ledger.bills ??= emptyBills(counted ? Date.now() : 0);
  if (!bills.used) {
    // A team with closed work and no count has lost it, or ran before Capsule counted.
    const before = counted || !!openTeam(root)?.rows().some((r) => isClosedStatus(r.status));
    bills.used = emptyUsed(before ? Date.now() : 0);
    for (const s of [...Object.values(ledger.sessions), ...Object.values(bills.sessions)]) if (readTo(s)) s.mine = readTo(s);
  }
  return bills;
}

/** How far a log is read: of a Claude Code chat, all its files together. */
const readTo = (s: Session | Chat) => (s.seen ?? s.offset) + Object.values((s as Chat).parts ?? {}).reduce((a, p) => a + (p.seen ?? p.offset), 0);

/** Before reading on: what another reader took since is in no sum. */
function noteForeign(ledger: Ledger, s: Session | Chat) {
  if (readTo(s) && s.mine !== readTo(s)) gap(ledger.bills?.used, s.seat, "counted by an older version", s.at ?? Date.now());
}

/** The member a session counts for: a clone's counts for the member it is a clone of. */
export function memberOf(board: Board, name: string, copies = board.copies(), members = board.members().map((m) => m.name)): string {
  const of = copies[name]?.of;
  if (of) return of;
  const stem = COPY_NAME.exec(name)?.[1];
  if (!stem || members.includes(name)) return name;
  return members.find((m) => m === stem) ?? members.find((m) => m.startsWith(stem)) ?? stem;
}

/** `ended`: a turn of this agent is over, so its log would be there. */
function register(root: string, seat: string, session: string | null, provider = "copilot", ended = true, file = "") {
  const ledger = readLedger(root);
  if (!ledger) return;
  let changed = !ledger.bills?.used;
  const bills = billsOf(root, ledger);
  const known = session ? (ledger.sessions[session] ?? bills.sessions[session]) : undefined;
  if (known?.missing) (known.turned = Date.now(), changed = true);
  if (session && ledger.sessions[session]) {
    // A Copilot chat that is counted already.
  } else if (provider === "copilot" || (session && logSize(session) !== undefined)) {
    if (session) {
      ledger.sessions[session] = { seat, offset: 0 };
      changed = true;
    }
  } else {
    if (session && isBilled(provider)) {
      const chat = bills.sessions[session] ??= (changed = true, { seat, provider, file, offset: 0 });
      if (file && chat.file !== file && provider === "pi") (chat.file = file, changed = true);
      if (ended && !chat.ended) chat.ended = changed = true;
    }
    // Also noted as not counted, for a reader of `uncounted` alone.
    if (ended && ledger.uncounted[seat] !== provider) (ledger.uncounted[seat] = provider, changed = true);
  }
  if (changed) save(root, ledger);
}

const registerAgent = (root: string, seat: string, agent: PaseoAgent, ended?: boolean) =>
  register(root, seat, sessionOf(agent), agent.provider, ended, agent.persistence?.nativeHandle ?? "");

/** Reads on in one file of a log. `state` says how far it is counted, and moves on; `session` is the log's place among the turns. */
function readOn(ledger: Ledger, state: Part, session: Session, size: number, mark: (at: number) => string | undefined, read: (from: number, seen: number) => Slice | undefined) {
  let changed = false, seen = state.seen ?? state.offset;
  // Rewritten, as when a turn is undone, also if it has grown past that point again: read from the start, without what was counted.
  if (size < seen || (state.mark && mark(seen) !== state.mark)) {
    // What was written after the last read and cut is not known.
    gap(ledger.bills?.used, session.seat, "its log was rewritten", Date.now());
    state.offset = seen = 0;
    session.skip = session.at;
    delete state.seen;
    delete state.mark;
    delete session.job;
    delete session.review;
    delete session.tools;
    delete session.asks;
    delete session.bg;
    changed = true;
  }
  const slice = size > seen ? read(state.offset, seen) : undefined;
  if (!slice || slice.seen <= seen) return { changed, more: false, events: [] };
  state.offset = slice.end;
  state.mark = slice.mark;
  if (slice.seen > slice.end) state.seen = slice.seen;
  else delete state.seen;
  return { changed: true, more: slice.seen < slice.size, events: slice.events };
}

/** Marks a log as one that could not be read, from the first time on. */
function lose(root: string, ledger: Ledger, s: Session | undefined) {
  if (!s || (s.missing && s.noLogSince !== undefined)) return;
  s.missing = true;
  s.noLogSince = Date.now();
  save(root, ledger);
}

/** A line without its end may be being written, or cut by a crash: until it ends, what it says is in no figure. */
function noteUnfinished(session: Session, states: readonly (Part | undefined)[]): boolean {
  const cut = states.some((s) => s?.seen !== undefined);
  if (cut === (session.unfinished !== undefined)) return false;
  if (cut) session.unfinished = Date.now();
  else delete session.unfinished;
  return true;
}

/** A removed clone whose chat is read to the end after its removal is in the figures. */
function noteRead(ledger: Ledger, id: string): boolean {
  const clones = ledger.bills?.used?.clones?.filter((c) => c.session === id && !c.read) ?? [];
  for (const c of clones) c.read = true;
  return clones.length > 0;
}

/** Counts the next part of one log. Sums and offset are written together, so a stop between two parts loses nothing and counts nothing twice. */
function step(root: string, id: string): boolean {
  const ledger = readLedger(root), session = ledger?.sessions[id];
  if (!ledger || !session) return false;
  const size = logSize(id);
  if (size === undefined) {
    lose(root, ledger, session);
    return false;
  }
  const back = !!session.missing;
  delete session.missing;
  delete session.noLogSince;
  delete session.turned;
  noteForeign(ledger, session);
  const mine = session.mine;
  const { changed, more, events } = readOn(ledger, session, session, size, (at) => markAt(id, at), (from, seen) => readSlice(id, from, seen, COUNT.slice));
  count(ledger, id, events);
  session.mine = readTo(session);
  const read = !more && noteRead(ledger, id);
  const cut = noteUnfinished(session, [session]);
  if (changed || back || read || cut || session.mine !== mine) save(root, ledger);
  return more;
}

/** The files of a Pi or Claude Code chat, its own first; none if that one is not there. */
function filesOf(id: string, chat: Chat): { part: string; path: string }[] {
  let file = chat.file;
  if (chat.provider === "claude" && !(file && existsSync(file))) file = claudeFile(id);
  if (!file || !existsSync(file)) return [];
  return [{ part: "", path: file }, ...(chat.provider === "claude" ? partsOf(file).map((part) => ({ part, path: partFile(file, part) })) : [])];
}

/** As `step`, for a Pi or Claude Code chat. */
function stepChat(root: string, id: string): boolean {
  const ledger = readLedger(root), chat = ledger?.bills?.sessions[id];
  if (!ledger || !chat) return false;
  const files = filesOf(id, chat);
  if (!files.length) {
    lose(root, ledger, chat);
    return false;
  }
  let changed = !!chat.missing || chat.file !== files[0]!.path, more = false;
  delete chat.missing;
  delete chat.noLogSince;
  delete chat.turned;
  chat.file = files[0]!.path;
  noteForeign(ledger, chat);
  const events: Event[] = [];
  for (const { part, path } of files) {
    const state = part ? ((chat.parts ??= {})[part] ??= { offset: 0 }) : chat;
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    const read = readOn(ledger, state, chat, size, (at) => markIn(path, at), (from, seen) => readChat(chat.provider, path, from, seen, COUNT.slice));
    events.push(...read.events);
    changed ||= read.changed;
    more ||= read.more;
  }
  // Subagents write beside the chat: their calls go between its own, by time.
  const time = (e: Event) => Date.parse(e.timestamp) || 0;
  count(ledger, id, events.sort((a, b) => time(a) - time(b)), chat);
  // What a chat wrote when it closed holds the turns without a total, also if nothing can be asked about it any more.
  if (!more && chat.waiting && (chat.closed ?? 0) > (chat.usd ?? 0)) bookTotal(ledger.bills!, id, undefined);
  const mine = chat.mine;
  chat.mine = readTo(chat);
  if (!more && noteRead(ledger, id)) changed = true;
  if (noteUnfinished(chat, [chat, ...Object.values(chat.parts ?? {})])) changed = true;
  if (changed || mine !== chat.mine) save(root, ledger);
  return more;
}

/** Numbers the readings of agents in the order they are asked for. By team and chat: the latest one whose total is booked. */
let readings = 0;
const booked = new Map<string, number>();

/** Claude Code writes no price per call: its dollars are what its session total grew by, as `agent`, asked for at `reading`, shows it. */
function book(root: string, agent: PaseoAgent, reading: number) {
  const ledger = readLedger(root), id = sessionOf(agent), chat = id ? ledger?.bills?.sessions[id] : undefined;
  if (!ledger || !id || chat?.provider !== "claude") return;
  const before = JSON.stringify(ledger.bills), usd = agent.lastUsage?.totalCostUsd, key = `${root}\0${id}`;
  const shown = Number.isFinite(usd) && usd! > 0 ? Math.round(usd! * 1e9) : undefined;
  // An older reading that comes late says nothing new.
  if (reading < (booked.get(key) ?? 0)) return;
  if (shown !== undefined) booked.set(key, reading);
  bookTotal(ledger.bills!, id, shown);
  if (JSON.stringify(ledger.bills) !== before) save(root, ledger);
}

let stopped = false;
export const startCounting = () => { stopped = false; };
export const stopCounting = () => { stopped = true; };

const pause = () => new Promise<void>((done) => setImmediate(done));
const running = new Map<string, { again: boolean; done: Promise<void> }>();

/** By team and log: which files they were, and when they last changed, as of its count to the end. In memory only, so after a start every log is looked at once. */
const counted = new Map<string, string>();
/** How many logs with nothing new are passed over in one go. */
const PASSED = 20;
/** The change time and the file number also tell of a log put in place with the old time and size. */
const versionOf = (s: Stats) => `${s.ino}:${s.mtimeMs}:${s.ctimeMs}`;

type Log = {
  id: string; step: (root: string, id: string) => boolean;
  /** Undefined: there is no log. `read` says whether all of it is counted. */
  now: () => { version: string; read: boolean } | undefined;
  missing?: boolean;
  /** Missing, and not yet known since when. */ undated?: boolean;
};

/** Every log of the team. */
function logsOf(ledger: Ledger | undefined): Log[] {
  const copilot = Object.entries(ledger?.sessions ?? {}).map(([id, session]): Log => ({
    id, step, missing: session.missing, undated: session.noLogSince === undefined,
    now: () => {
      const s = statSync(logPath(id), { throwIfNoEntry: false });
      return s && { version: versionOf(s), read: s.size === (session.seen ?? session.offset) };
    },
  }));
  const chats = Object.entries(ledger?.bills?.sessions ?? {}).map(([id, chat]): Log => ({
    id, step: stepChat, missing: chat.missing, undated: chat.noLogSince === undefined,
    now: () => {
      try {
        const files = filesOf(id, chat).map(({ part, path }) => ({ state: part ? chat.parts?.[part] : chat, s: statSync(path, { throwIfNoEntry: false }) }));
        return files.length ? {
          version: files.map((f) => f.s && versionOf(f.s)).join(),
          read: files.every(({ state, s }) => s?.size === (state?.seen ?? state?.offset)),
        } : undefined;
      } catch {
        // It cannot even be looked at: the step says so.
        return { version: "", read: false };
      }
    },
  }));
  return [...copilot, ...chats];
}

/** Whether a log has more than has been read of it. */
export const hasUnread = (ledger: Ledger) => logsOf(ledger).some((l) => {
  const now = l.now();
  return now ? !now.read : !l.missing;
});

/** Whether there can be nothing new in this log, told without reading it, the count or the team. */
function unchanged(key: string, log: Log): boolean {
  const now = log.now();
  if (!now) return !!log.missing && !log.undated;
  return !log.missing && now.read && counted.get(key) === now.version;
}

/** Counts what is new in every log of the team, one part at a time. A call during a count makes it look once more. */
export function countNew(root: string): Promise<void> {
  const now = running.get(root);
  if (now) {
    now.again = true;
    return now.done;
  }
  const mine = { again: false, done: Promise.resolve() };
  running.set(root, mine);
  mine.done = (async () => {
    try {
      do {
        mine.again = false;
        await pause();
        let passed = 0;
        for (const log of logsOf(readLedger(root))) {
          const key = `${root}\0${log.id}`;
          try {
            if (unchanged(key, log)) {
              if (++passed % PASSED === 0) await pause();
              continue;
            }
            await pause();
            // Taken before the count: what is written during it is looked at next time.
            const at = log.now()?.version;
            while (!stopped && openTeam(root) && log.step(root, log.id)) await pause();
            if (at && !stopped) counted.set(key, at);
          } catch (e) {
            console.error(`[capsule] the log of session ${log.id} could not be counted:`, e);
            // A log that cannot be read is a gap, as one that is not there.
            try {
              const ledger = readLedger(root);
              if (ledger) lose(root, ledger, ledger.sessions[log.id] ?? ledger.bills?.sessions[log.id]);
            } catch (again) { failed(again); }
          }
        }
      } while (mine.again && !stopped);
    } finally {
      running.delete(root);
    }
  })();
  return mine.done;
}

const failed = (e: unknown) => console.error("[capsule] the team's cost was not counted:", e);

/** Notes that something of a member could not be counted, if the team's count can still be written. */
function unseen(root: string, seat: string) {
  try {
    const ledger = readLedger(root);
    if (!ledger) return;
    gap(billsOf(root, ledger).used, seat, "a chat that could not be looked up", Date.now());
    save(root, ledger);
  } catch (e) { failed(e); }
}

/**
 * Before a clone's agent is archived: notes its chat while Paseo can say which it is. Call what this returns once the clone is gone:
 * until its log is read to the end after that, the figures say that they may miss it.
 */
export async function leaving(paseo: PaseoApi, root: string, name: string, agentId: string, job?: string): Promise<() => void> {
  const board = openTeam(root), seat = board ? memberOf(board, name) : name;
  const agent = await answered(agentOf(paseo, agentId)).catch(() => undefined), session = agent ? sessionOf(agent) : null;
  if (agent) registerAgent(root, seat, agent, true);
  return () => {
    const ledger = readLedger(root);
    if (!ledger) return;
    removed(billsOf(root, ledger).used!, { name, at: Date.now(), ...(job ? { job } : {}), ...(session ? { session } : {}) });
    save(root, ledger);
    if (!session) return;
    counted.delete(`${root}\0${session}`);
    // Paseo writes the last lines just after.
    setTimeout(() => void countNew(root).catch(failed), COUNT.flush).unref();
  };
}

const catching = new Set<string>();/** The count after a start or a reload is still running, so the sums are not whole yet. */
export const isCatchingUp = (root: string) => catching.has(root);

/**
 * At the start and the end of a turn, and before a clone goes: notes whose session this is while Paseo can still say, as no file does
 * once a clone is gone, and counts what is new. `ended`: the turn is over.
 */
export async function countTurn(paseo: PaseoApi, me: Pick<Identity, "root" | "seat">, agentId: string, ended: boolean): Promise<void> {
  let seat: string | undefined;
  try {
    const board = openTeam(me.root);
    if (!board) return;
    seat = memberOf(board, me.seat); // before anything is awaited: a clone may be gone after that
    const first = ++readings, agent = await agentOf(paseo, agentId);
    if (agent) registerAgent(me.root, seat, agent, ended);
    else unseen(me.root, seat);
    if (ended) await new Promise((done) => setTimeout(done, COUNT.flush));
    await countNew(me.root);
    if (!agent) return;
    // Its total is read again: it may have grown with the turn.
    const second = ++readings, after = await agentOf(paseo, agentId);
    book(me.root, after ?? agent, after ? second : first);
  } catch (e) {
    failed(e);
    if (seat) unseen(me.root, seat);
  }
}

/**
 * A clone can be gone without being in `used.clones`. If nothing shows that its chat is counted, it is noted as removed
 * now, as when it was is not kept. One with a report is left to `lostClones`.
 */
async function noteGone(paseo: PaseoApi, root: string, board: Board): Promise<void> {
  const out = join(root, ".team", "out"), files = existsSync(out) ? readdirSync(out) : [];
  for (const [job, c] of Object.entries(board.local().gone_clones ?? {})) {
    if (!c.agent || files.some((f) => f.startsWith(`${job}-`) && !/(-text\d+|findings)\.md$/.test(f))) continue;
    const agent = await agentOf(paseo, c.agent), session = agent ? sessionOf(agent) : null;
    const ledger = readLedger(root);
    if (!ledger) return;
    const bills = billsOf(root, ledger), used = bills.used!;
    if (used.clones?.some((x) => x.job === job) || (session && (ledger.sessions[session] || bills.sessions[session]))) continue;
    removed(used, { name: board.rows().find((r) => r.id === job)?.seat ?? c.of, at: Date.now(), job });
    save(root, ledger);
  }
}

/** After a start or a reload: counts the turns that ran meanwhile, and once what the logs held before Capsule counted. */
export async function catchUp(paseo: PaseoApi, live: readonly { agent: PaseoAgent; me: Identity }[]): Promise<void> {
  const began = ++readings;
  // All living sessions first, before anything is awaited: a restart may end a clone.
  for (const { agent, me } of live) {
    catching.add(me.root);
    try {
      const board = openTeam(me.root);
      if (board) registerAgent(me.root, memberOf(board, me.seat), agent);
    } catch (e) { failed(e); }
  }
  for (const root of new Set(live.map((m) => m.me.root))) {
    try {
      const board = openTeam(root);
      if (!board) continue;
      for (const e of entries(root)) {
        register(root, memberOf(board, e.member), e.session);
        await pause();
      }
      const local = board.local(), listed = new Set(live.map((m) => m.agent.id));
      const others: [string, string | undefined][] = [["supervisor", local.supervisor], ...Object.entries(local.seats ?? {}), ...Object.values(local.gone_clones ?? {}).map((c): [string, string | undefined] => [c.of, c.agent])];
      for (const [name, id] of others) {
        const agent = id && !listed.has(id) ? await agentOf(paseo, id) : undefined;
        if (agent) registerAgent(root, memberOf(board, name), agent);
      }
      await countNew(root);
      await noteGone(paseo, root, board);
      for (const { agent, me } of live) {
        if (me.root !== root) continue;
        // `live` was read before the count: turns since then may have booked more.
        const reading = ++readings, now = await agentOf(paseo, agent.id);
        book(root, now ?? agent, now ? reading : began);
      }
    } catch (e) { failed(e); }
    finally { catching.delete(root); }
  }
}
