// What stands with the user outside the approvals: a question the supervisor says it has for him, and a team
// where nothing moves although work is open. Kept in .team/run/asks.json, which other versions ignore.
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isWaiting, shownName } from "../shared/team.ts";
import type { Compactor } from "./compaction.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readStore } from "./event-store.ts";
import { isOpen, line } from "./events.ts";
import { readJson } from "./files.ts";
import { isInactive, staffState } from "./staff.ts";
import { entryOf } from "./permissions.ts";
import { agentOf, userWrote, type Identity } from "./team.ts";
import type { Watch } from "./watch.ts";

/** `shown` is set when the turn that asked has ended; `again` when the same was asked while it stood, until the next look. */
type Question = { questions: string[]; for: string[]; at: number; shown?: true; again?: number };
/** `ms`: how long nothing has moved, not counting time the machine was away. `text` is set once it is long enough to say. */
type Still = { ms: number; last: number; since: number; text?: string };
type Store = { ask?: Question; still?: Still; /** When the user was last notified that nothing moves. */ told?: number };

export const MAX_QUESTIONS = 3;
const GAP = 60_000;
/** A title in the standstill line: two of them still read as a line. */
const TITLE = 60;

const file = (board: Board) => join(board.team, "run", "asks.json");
const read = (board: Board) => readJson<Store>(file(board), {});
function change(board: Board, edit: (s: Store) => void) {
  const s = read(board), before = JSON.stringify(s);
  edit(s);
  if (JSON.stringify(s) === before) return;
  mkdirSync(dirname(file(board)), { recursive: true });
  writeTextAtomic(file(board), JSON.stringify(s, null, 1));
}

const isWork = (id: string) => /^A-\d+$/.test(id);
const eventOf = (id: string) => Number(/^E-(\d+)$/.exec(id)?.[1] ?? NaN);

/** The open assignments and events among `ids`. */
function openOf(board: Board, ids: readonly string[]) {
  const rows = new Set(board.open().map((r) => r.id));
  const events = ids.some((id) => !isWork(id)) ? new Set(readStore(dirname(board.team)).events.filter(isOpen).map((e) => e.n)) : new Set<number>();
  return ids.filter((id) => (isWork(id) ? rows.has(id) : events.has(eventOf(id))));
}

export function askUser(board: Board, questions: readonly string[], about: readonly string[], now = Date.now()): string {
  const lines = questions.map((q) => line(q, 200)).filter(Boolean);
  if (!lines.length) {
    change(board, (s) => void delete s.ask);
    return "Withdrawn.";
  }
  const ids = [...new Set(about.map((id) => id.trim().toUpperCase()))];
  const open = openOf(board, ids), unknown = ids.filter((id) => !open.includes(id));
  const next = { questions: lines.slice(0, MAX_QUESTIONS), for: open, at: now };
  const standing = question(board);
  const same = !!standing && JSON.stringify([standing.questions, openOf(board, standing.for).sort()]) === JSON.stringify([next.questions, [...open].sort()]);
  change(board, (s) => void (s.ask = same ? { ...s.ask!, again: now } : next));
  const cut = lines.length > MAX_QUESTIONS ? ` Only the first ${MAX_QUESTIONS} are shown.` : "";
  return `Shown to the user under Needs you when your turn ends. Ask it in your answer too, then end your turn. The card goes with his next message: call again if the answer is still missing.${cut}${unknown.length ? ` Not open, so not named: ${unknown.join(", ")}.` : ""}`;
}

/** The question as it stands: none once everything it was asked for is closed. */
export function question(board: Board): Question | undefined {
  const { ask } = read(board);
  return ask && (!ask.for.length || openOf(board, ask.for).length) ? ask : undefined;
}

/** New work from the supervisor: it has decided what this was about, and a later standstill is news again. */
export function given(board: Board, about: readonly string[]) {
  change(board, (s) => {
    delete s.told;
    const ask = s.ask;
    if (!ask || !ask.for.some((id) => about.includes(id))) return;
    ask.for = ask.for.filter((id) => !about.includes(id));
    if (!ask.for.length) delete s.ask;
  });
}

/** A turn has started: the standstill is counted anew, also if the turn ends before the next look. */
export function moved(board: Board) {
  change(board, (s) => void delete s.still);
}

/** After the turn that asked for `ended` is over. The question, if it is to be shown from now on and was not before. */
export function turnDone(board: Board, ended: Question): { at: number; questions: string[] } | undefined {
  const ask = question(board);
  // Not one that a later turn has put since: that is shown when its own turn ends.
  if (!ask || ask.shown || (ask.at !== ended.at && ask.at !== ended.again)) return;
  change(board, (s) => { if (s.ask?.at === ask.at) s.ask.shown = true; });
  return ask;
}

/** The member a part of the question is about. */
function memberOf(board: Board, id: string) {
  return isWork(id) ? board.rows().find((r) => r.id === id)?.seat : readStore(dirname(board.team)).events.find((e) => e.n === eventOf(id))?.member;
}
const membersOf = (board: Board, ask: Question) => [...new Set(openOf(board, ask.for).flatMap((id) => memberOf(board, id) ?? []))];

/** When the user last wrote to the supervisor, or to a member named in the question. */
async function lastWrote(paseo: PaseoApi, board: Board, ask: Question) {
  const { supervisor, seats } = board.local();
  let last = 0;
  for (const agentId of [supervisor, ...membersOf(board, ask).map((n) => seats?.[n])]) if (agentId) last = Math.max(last, await userWrote(paseo, agentId));
  return last;
}

/** Removes a question the user has answered or that has nothing left to be about. */
export async function lookAtQuestion(paseo: PaseoApi, board: Board) {
  const { ask } = read(board);
  if (!ask) return;
  const wrote = await lastWrote(paseo, board, ask), gone = !question(board);
  change(board, (s) => {
    if (s.ask?.at !== ask.at || s.ask.again !== ask.again) return;
    const { again, ...card } = s.ask;
    if (gone || wrote > (again ?? card.at)) delete s.ask;
    // He had answered before it was asked again: a new question, with its own notification.
    else s.ask = again && wrote > card.at ? { questions: card.questions, for: card.for, at: again } : card;
  });
}

/** For the roster: what to show of the question, and of a standstill. */
export async function forRoster(paseo: PaseoApi, board: Board): Promise<{ question: { lines: string[]; members: string[] } | null; still: { text: string; since: number } | null }> {
  const ask = question(board);
  if (ask?.shown && (await lastWrote(paseo, board, ask)) <= ask.at) return { question: { lines: ask.questions, members: membersOf(board, ask) }, still: null };
  const { still } = read(board);
  const supervisor = board.local().supervisor;
  if (!still?.text || (supervisor && (await userWrote(paseo, supervisor)) > still.since)) return { question: null, still: null };
  return { question: null, still: { text: still.text, since: still.since } };
}

/** How many cards stand under "Needs you" in the Team view (client/roster.tsx): what the counts beside a team and on "Team" say. */
export async function needsUser(paseo: PaseoApi, root: string, board: Board, o: { approvals: number; skips: number; asks: number; watch: Pick<Watch, "interrupted">; compactor: Pick<Compactor, "view"> }) {
  const local = board.local(), found: { agent: PaseoAgent; me: Identity }[] = [];
  const inactive = new Set(board.seats().filter(isInactive).map((s) => s.name));
  for (const seat of ["supervisor", ...board.seats().map((s) => s.name)]) {
    const agent = await agentOf(paseo, seat === "supervisor" ? local.supervisor : local.seats?.[seat]);
    if (agent) found.push({ agent, me: { root, role: seat === "supervisor" ? "supervisor" : "seat", seat } });
  }
  const waits = await forRoster(paseo, board), asked = ["supervisor", ...board.seats().map((s) => s.name)].filter((n) => !inactive.has(n) && entryOf(root, n).ask).length;
  const first = o.approvals + o.skips + o.asks + asked + (staffState(board).card?.length ? 1 : 0);
  const cards = first + (o.watch.interrupted(board, root, found) ? 1 : 0) + (!first && waits.question ? 1 : 0);
  if (cards || !waits.still) return cards;
  const moving = found.some(({ agent, me }) => !inactive.has(me.seat) && (agent.status === "running" || agent.status === "initializing" || !!o.compactor.view(root, agent.id).compacting));
  return moving ? 0 : 1;
}

/** What is open and waits for somebody to do something, a sentence each. Empty if nothing is. */
export function standing(board: Board): string[] {
  const copies = board.seats().map((s) => ({ name: s.name, ...(s.copyOf ? { copy: { of: s.copyOf, assignment: "" } } : {}) }));
  const who = (seat: string) => shownName(seat, copies), title = (text: string) => `"${line(text, TITLE)}"`;
  const work = board.open().filter((r) => r.type !== "fyi").map((r) => {
    const name = who(r.seat), what = title(r.summary || r.id);
    return r.status === "reported" ? `${name} finished ${what}, and the supervisor has not checked it.`
      : r.status === "needs input" ? `${name} asked the supervisor something about ${what}.`
      : r.status === "blocked" ? `${name} is blocked on ${what}.`
      : r.status === "error" ? `${name} hit an error on ${what}.`
      : isWaiting(r.status) ? `${what} for ${name} has not started.`
      : `${name} stopped without a result on ${what}.`;
  });
  const requests = readStore(dirname(board.team)).events
    .filter((e) => e.member && !e.parked && !e.assignment && (e.status === "new" || e.status === "passed"))
    .map((e) => `${who(e.member!)} asked for ${title(e.title)}, and the supervisor has not decided.`);
  return [...work, ...requests];
}

const stillText = (what: readonly string[]) => `Nothing is moving. ${what.slice(0, 2).join(" ")}${what.length > 2 ? ` And ${what.length - 2} more.` : ""} Ask the supervisor what it waits for.`;

/** One look. `quiet`: nothing is under way and nothing else waits for the user. True when the user is to be notified. */
export async function lookAtStill(paseo: PaseoApi, board: Board, quiet: boolean, limit: number, now = Date.now()): Promise<string | undefined> {
  const what = quiet && !question(board) ? standing(board) : [];
  if (!what.length) return void change(board, (s) => void delete s.still);
  const supervisor = board.local().supervisor, wrote = supervisor ? await userWrote(paseo, supervisor) : 0;
  let notify: string | undefined;
  change(board, (s) => {
    if (s.told && wrote > s.told) delete s.told;
    const old = s.still && wrote <= s.still.since ? s.still : undefined;
    const still: Still = old ? { ...old, ms: old.ms + Math.min(Math.max(0, now - old.last), GAP), last: now } : { ms: 0, last: now, since: now };
    if (still.ms >= limit) {
      still.text = stillText(what);
      if (!s.told) {
        s.told = now;
        notify = still.text;
      }
    }
    s.still = still;
  });
  return notify;
}
