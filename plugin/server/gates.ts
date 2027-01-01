// Review and check gates. The supervisor names a reviewer and/or a check seat when it assigns work. When the author reports done, the report is held, the plugin
// sends the commit to both at once, the author hears once when all have answered, and the supervisor gets one message at the end. Only the user can skip a review or
// check that never took place. A gate stopped after two rounds is the supervisor's: it settles the open findings when it closes.
// State: .team/run/gates.json, optional. A team may have none. Findings go to .team/out; messages carry the path, never the findings.
// Epoch: every assignment that has a gate has a counter in the run state. It goes up when what is asked changes (assign, follow-up, findings, cancel, close). A step that
// waits captures it first and asks `live` again inside `edit` before it changes state or sends. Every change of state goes through `edit` (read, change, write in one go, never across an await) and the steps that send run one at a time per team.
import type { PaseoApi } from "@getpaseo/client";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { noteForSeat } from "./awareness.ts";
import type { Compactor } from "./compaction.ts";
import { causeEntries } from "./causes.ts";
import { isClosedStatus, type Board, type Row } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { FOUND_PROBLEMS } from "./core/ledger.ts";
import { leaks } from "./knowledge.ts";
import { readJson } from "./files.ts";
import { filesOf, gitIn, headOf, onlyDocs, ownCommits } from "./git.ts";
import { putOff } from "./backlog.ts";
import { envelope, gateNotice } from "./instructions.ts";
import { seatTool, toolPrefix } from "./tool-name.ts";
import { carried } from "./origin.ts";
import { skillLine } from "./skills.ts";
import { offDuty } from "./staff.ts";
import { onlyAbout } from "./stop.ts";
import { queuedAs } from "./told.ts";
import type { GateLine, SkipRequest } from "../shared/team.ts";
import { stoppedByUser } from "./watch.ts";
import { deliver, paseoLocal, setWork, tellNew, workOf } from "./team.ts";
import { mergingNow } from "./trees.ts";
import { mayWrite } from "./write-gate.ts";

export type Kind = "review" | "check";
type Stage = "work" | Kind | "passed";
/** A message that must still be sent, kept so that a retry sends exactly this. `sub`: the review row it belongs to. `rel`: sending it ends the gate. */
type Pend = { sub: string; to: "author" | "supervisor"; text: string; rel?: true; ep?: number };
/** `what`: the ask, for the reviewer. `cur`: the open review or check row. `held`: the author's report, for the supervisor. `at`: when the stage began.
 * `commits`: all commits of the author for this assignment, fixed when it reported; `commit` is the newest. `found`: findings files not answered yet. `answer`: the author's last report. `skipped`/`ask`: bound to the revision they were made for. */
export type Gate = {
  review?: string; check?: string; what: string; stage: Stage; round: number; at: number;
  /** A report or verdict came from a turn that passes on text of a locked one: what the gate sends to members says so. */ locked?: true;
  commit?: string; commits?: string[]; reviewed?: string; cur?: string; held?: string; stalled?: boolean; told?: boolean;
  found?: string[]; unans?: string[]; by?: "review" | "check"; answer?: string; pend?: Pend[];
  /** Which of `found` came from the check seat. Optional, absent in old files. */
  checks?: string[];
  /** `stop`: two rounds found blocking problems again and nothing more goes to the author; the supervisor decides. "user" says that its one extra round (`more`)
   * is used; the name is from when only the user could decide then. */
  stop?: "supervisor" | "user"; more?: true; notes?: string[]; said?: string[];
  /** How often a round has stopped this gate. Kept when a follow-up starts it over. Optional, absent in old files. */
  stops?: number;
  ask?: { why: string; at: string; rev: number; id: string; ep?: number }; skipped?: { at: string; rev: number };
  /** What the supervisor did with the open findings of a stopped gate. Optional, absent in old files. */
  /** `unreviewed`: the check's findings were settled while the review of newer work had not passed. Optional. */
  settled?: { at: string; items: Settled[]; unreviewed?: true };
  /** Findings files of the latest round that found something: all of them count as the latest. Optional, absent in old files. */
  last?: string[];
  /** Only a gate with a review and a check: what was sent side by side for one report. Optional, absent in old files. */
  sent?: Sent;
  /** The next report of the author answers findings, so its size of the fix counts. Optional, absent in old files. */
  answering?: true;
  /** A passed gate: what was not asked again, as the author called the fix wording only. Optional, absent in old files. */
  waived?: Kind[];
};
/** `done`: answered, with `findings` if something must change, else passed. `saved`: a findings file written before the answer is recorded.
 * `waived`: not asked again, as the author called the fix wording only. */
export type Step = { kind: Kind; seat: string; done?: true; findings?: string; saved?: string; waived?: true };
/** What the author says its fix of the findings changes. */
export type FixSize = "small" | "wording" | "large";
/** `steps`: by review row, so a kind can come twice. `ep`: not valid under another epoch. `told`: the round ended and the author got its findings;
 * then only the passes in it matter, for the same commits. */
type Sent = { ep: number; commits: string[]; steps: Record<string, Step>; told?: true };
export type Settled = { key: string; step: Kind; as: "fixed" | "backlog" | "risk" | "rejected"; in?: string; why: string };
/** The stored commit as a text may name it: "" when the author had none, which is stored as "none". */
const named = (commit: string | undefined) => (commit && commit !== "none" ? commit : "");
/** `rev` and `seat`: the work revision and the seat it was sent for; a row that no longer matches is outdated. */
type Sub = { of: string; kind: Kind; commit: string; rev?: number; seat?: string; ep?: number };
/** `epochs`: optional run state, absent in old files. */
type State = { gates: Record<string, Gate>; subs: Record<string, Sub>; epochs: Record<string, number>; rels?: Record<string, string[]> };
export type Hand = { paseo: PaseoApi; reported: Set<string>; compactor: Compactor };

/** A release is Capsule's own notice of `id` or the author's report of `id`; nothing else is ever withdrawn as one. */
const isRelease = (id: string, text: string) => text.startsWith(`[notice: ${id}]`) || text.startsWith(`[assignment: ${id} r`);

const file = (board: Board) => join(board.team, "run", "gates.json");
const str = (v: unknown): v is string => typeof v === "string";
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const STAGES = ["work", "review", "check", "passed"];
const num = (v: unknown) => typeof v === "number" ? v : undefined;
const KINDS: Kind[] = ["review", "check"];
function cleanSent(v: unknown): Sent | undefined {
  if (!obj(v) || typeof v.ep !== "number" || !Array.isArray(v.commits) || !obj(v.steps)) return undefined;
  const steps = Object.entries(v.steps).flatMap(([sub, p]) => (obj(p) && KINDS.includes(p.kind as Kind) && str(p.seat)
    ? [[sub, { kind: p.kind as Kind, seat: p.seat, ...(p.done === true ? { done: true as const } : {}), ...(str(p.findings) ? { findings: p.findings } : {}), ...(str(p.saved) ? { saved: p.saved } : {}), ...(p.waived === true ? { waived: true as const } : {}) }] as const] : []));
  return { ep: v.ep, commits: v.commits.filter(str), steps: Object.fromEntries(steps), ...(v.told === true ? { told: true as const } : {}) };
}
/** Parsed JSON is not trusted: a damaged entry is dropped, and nothing here throws. */
function clean(raw: unknown): State {
  const out: State = { gates: {}, subs: {}, epochs: {} };
  if (!obj(raw)) return out;
  for (const [id, l] of Object.entries(obj(raw.rels) ? raw.rels : {})) if (Array.isArray(l) && l.some((t) => str(t) && isRelease(id, t))) (out.rels ??= {})[id] = l.filter((t): t is string => str(t) && isRelease(id, t));
  for (const [id, n] of Object.entries(obj(raw.epochs) ? raw.epochs : {})) if (typeof n === "number") out.epochs[id] = n;
  for (const [id, g] of Object.entries(obj(raw.gates) ? raw.gates : {})) {
    if (!obj(g) || !STAGES.includes(g.stage as string) || !(str(g.review) || str(g.check))) continue;
    const gate = { ...(g as Gate), what: str(g.what) ? g.what : "", round: num(g.round) ?? 0, at: num(g.at) ?? Date.now() };
    gate.pend = Array.isArray(g.pend) ? (g.pend as unknown[]).filter((p): p is Pend => obj(p) && str(p.sub) && str(p.text) && (p.to === "author" || p.to === "supervisor")) : undefined;
    gate.notes = Array.isArray(g.notes) ? g.notes.filter(str) : undefined;
    gate.commits = Array.isArray(g.commits) ? g.commits.filter(str) : undefined;
    gate.found = Array.isArray(g.found) ? g.found.filter(str) : undefined;
    gate.unans = Array.isArray(g.unans) ? g.unans.filter(str) : undefined;
    gate.checks = Array.isArray(g.checks) ? g.checks.filter(str) : undefined;
    gate.stops = num(g.stops);
    gate.ask = obj(g.ask) && str(g.ask.why) && str(g.ask.at) ? { why: g.ask.why, at: g.ask.at, rev: num(g.ask.rev) ?? 0, id: str(g.ask.id) ? g.ask.id : "", ep: num(g.ask.ep) } : undefined;
    gate.skipped = obj(g.skipped) && str(g.skipped.at) ? { at: g.skipped.at, rev: num(g.skipped.rev) ?? 0 } : undefined;
    gate.settled = obj(g.settled) && str(g.settled.at) && Array.isArray(g.settled.items) ? { at: g.settled.at, items: (g.settled.items as unknown[]).filter((i): i is Settled => obj(i) && str(i.key) && str(i.why) && (i.step === "review" || i.step === "check") && ["fixed", "backlog", "risk", "rejected"].includes(i.as as string)), ...(g.settled.unreviewed === true ? { unreviewed: true as const } : {}) } : undefined;
    gate.last = Array.isArray(g.last) ? g.last.filter(str) : undefined;
    gate.waived = Array.isArray(g.waived) ? KINDS.filter((k) => (g.waived as unknown[]).includes(k)) : undefined;
    // An older Capsule keeps the field and goes on without it: then it names another row, or the epoch has moved.
    const sent = cleanSent(g.sent);
    gate.sent = sent && sent.ep === (out.epochs[id] ?? 0) && (!str(g.cur) || sent.steps[g.cur]) ? sent : undefined;
    out.gates[id] = gate;
  }
  for (const [id, s] of Object.entries(obj(raw.subs) ? raw.subs : {})) if (obj(s) && str(s.of) && (s.kind === "review" || s.kind === "check") && str(s.commit)) out.subs[id] = { of: s.of, kind: s.kind, commit: s.commit, rev: num(s.rev), seat: str(s.seat) ? s.seat : undefined, ep: num(s.ep) };
  return out;
}
const read = (board: Board) => clean(readJson<unknown>(file(board), {}));
/** For the team page, read only. */
export const gateState = read;
const write = (board: Board, s: State) => { mkdirSync(dirname(file(board)), { recursive: true }); writeTextAtomic(file(board), JSON.stringify(s, null, 1)); };
/** Reads, changes and saves in one go; `change` must not wait. */
const edit = <T>(board: Board, change: (s: State) => T): T => { const s = read(board); const r = change(s); write(board, s); return r; };
const chains = new Map<string, Promise<unknown>>();
/** Steps that send run one after the other per team, so two reports at once cannot undo each other. */
function locked<T>(board: Board, run: () => Promise<T>): Promise<T> {
  const next = (chains.get(board.team) ?? Promise.resolve()).then(run, run);
  chains.set(board.team, next.catch(() => undefined));
  return next;
}

export const gateOf = (board: Board, id: string): Gate | undefined => read(board).gates[id];
export const subOf = (board: Board, id: string): Sub | undefined => read(board).subs[id];
export const askedOf = (board: Board, seat: string) => Object.entries(read(board).subs).flatMap(([sub, v]) => (v.seat === seat ? [sub] : []));
const rowOf = (board: Board, id: string) => board.rows().find((r) => r.id === id);
const marked = (board: Board, id: string) => !!paseoLocal(board)?.gated?.[id];
const skippedNow = (board: Board, id: string, g: Gate) => !!g.skipped && g.skipped.rev === workOf(board, id).revision;
/** Whether the author's report on `id` is held for a gate: it has one that was not skipped, or had one whose state cannot be read now. */
export const gatedNow = (board: Board, id: string) => { const g = gateOf(board, id); return g ? !skippedNow(board, id, g) : marked(board, id); };
/** For the author's message. */
export const gateLine = (g: Gate) => `Then ${[g.review && `reviewed by ${g.review}`, g.check && `checked by ${g.check}`].filter(Boolean).join(" and ")}: report done holds until then.`;
const settledStep = (g: Gate, step: Kind) => !!g.settled?.items.some((i) => i.step === step);
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const steps = (g: Gate) => Object.entries(g.sent?.steps ?? {}).map(([sub, p]) => ({ sub, ...p }));
/** The reviews and checks sent side by side that have not answered. */
export const waiting = (g: Gate) => steps(g).filter((p) => !p.done);
/** The message with a round's findings that has not gone out yet. */
const owedToAuthor = (g: Gate) => { const l = g.pend?.filter((p) => p.to === "author"); return l?.length ? l : undefined; };
/** The findings files that are in and that the author has not been sent. */
export const untold = (g: Gate | undefined) => (!g?.sent || (g.sent.told && !owedToAuthor(g)) ? [] : steps(g).flatMap((p) => p.findings ?? []));
/** A pass of this step on the work that the gate has now. After a round that found something it counts only once the findings are settled. */
const passedIn = (g: Gate, kind: Kind) => !!g.sent && (!g.sent.told || !!g.settled) && sameList(g.sent.commits, g.commits ?? []) && steps(g).some((p) => p.kind === kind && p.done && !p.findings);
/** What has not taken place yet: a review whose findings were settled did. */
const needs = (g: Gate) => [g.review && !settledStep(g, "review") && !passedIn(g, "review") && `review by ${g.review}`, g.check && !passedIn(g, "check") && `check by ${g.check}`].filter(Boolean).join(" and ");
/** Whether this step ever found something that blocks. */
const hasFound = (g: Gate, step: Kind) => (step === "check" ? g.by === "check" || !!g.checks?.length : g.by === "review" || !!g.found?.some((f) => !g.checks?.includes(f)));
/** Whether the user can be asked: once two rounds are used, only to skip what never took place (a review that passed this round, or was settled, needs no skip). */
const skippable = (g: Gate) => !findingsIn(g) && (!(g.more || g.stop || g.settled)
  // While a round runs, a skip releases only those that have not answered.
  || (waiting(g).length ? !waiting(g).some((p) => hasFound(g, p.kind))
    : !((g.review && !settledStep(g, "review") && !g.reviewed && hasFound(g, "review")) || (g.check && !settledStep(g, "check") && hasFound(g, "check")))));
/** A round that still runs has findings in. */
const findingsIn = (g: Gate) => waiting(g).length > 0 && untold(g).length > 0;
/** A check that found problems before is not sent again after a settlement: it could not be skipped, so an unreachable one would hold the assignment for good. */
const checkDone = (g: Gate) => !g.check || settledStep(g, "check") || hasFound(g, "check") || passedIn(g, "check");
/** Settled, and no step is left to run. */
const closable = (g: Gate) => !!g.settled && !g.stop && g.stage === "work" && checkDone(g);
const WAYS = { fixed: "fixed", backlog: "backlog", risk: "accepted risk", rejected: "rejected" } as const;
const way = (i: Settled) => (i.as === "fixed" ? `fixed in ${i.in}` : WAYS[i.as]);
export const unseenBy = (g: Gate) => (!(g.check && checkDone(g)) || (passedIn(g, "check") && !settledStep(g, "check")) ? "reviewer" : settledStep(g, "review") || g.settled?.unreviewed ? "reviewer or the check seat" : "check seat");
/** For the board and the messages: what became of each finding, and that nobody looked at the result. "" if nothing was settled. */
export const settledLine = (g: Gate | undefined) => (g?.settled ? `findings settled by the supervisor (${g.settled.items.map((i) => `${i.key} ${way(i)}`).join(", ")}), the result not seen by the ${unseenBy(g)}` : "");
/** The next findings path of this step that no earlier attempt used, whatever the round counter says. */
/** The ask the reviewer gets, in full up to this many characters (it was 600). The acceptance checks are never cut. */
export const ASK_LIMIT = 4000;
export const askOf = (ask: string, acceptance: readonly string[]) =>
  `${ask.length > ASK_LIMIT ? `${ask.slice(0, ASK_LIMIT)} … (ask cut at ${ASK_LIMIT} characters; the assignment message has all of it)` : ask}${acceptance.length ? ` Acceptance: ${acceptance.join("; ")}` : ""}`;
const UNREADABLE = "its gate state (.team/run/gates.json) cannot be read, so it cannot pass. Restore the file, or the user decides.";
/** Files that are read, not run. */
const DOCUMENT = /\.(md|mdx|markdown|txt|rst|adoc|org|tex|docx?|odt|pdf|pptx?)$/i;

/** Without commits Capsule cannot tell what there is to review, and both lines are given. */
export function reviewSkills(board: Board, files: readonly string[]) {
  const jobs = !files.length ? ["review-code", "review-document"] : [files.every((f) => DOCUMENT.test(f)) ? "review-document" : "review-code"];
  const lines = jobs.map((j) => skillLine(board, j) || skillLine(board, "review"));
  if (new Set(lines).size === 1) return lines.slice(0, 1).filter(Boolean);
  return lines.flatMap((line, i) => (line ? [`For ${jobs[i] === "review-code" ? "code or configuration" : "a text"}: ${line}`] : []));
}

/** Names the reviewer and/or check seat of an assignment. A gate can be added to, never taken away, and a follow-up starts it over. */
export function checkSeats(board: Board, author: string, o: { review?: string; check?: string }) {
  const seats = board.seats(), names = board.members().map((s) => s.name);
  for (const [kind, seat] of [["review", o.review], ["check", o.check]] as const) {
    if (!seat) continue;
    if (board.copies()[seat]) throw new Error(`${seat} is a clone and takes only its own assignment. Name a member for the ${kind}.`);
    if (!names.includes(seat)) throw new Error(`There is no member '${seat}' for the ${kind}. Members: ${names.join(", ")}.`);
    if (seat === author) throw new Error(`The ${kind} cannot be done by the author, ${author}.`);
    const off = offDuty(seats.find((s) => s.name === seat)!);
    if (off) throw new Error(`${seat} is ${off}: it takes no ${kind}.`);
  }
}
const ENDED = /^(closed|done|cancelled)/;
const epochOf = (s: State, id: string) => s.epochs[id] ?? 0;
const bump = (s: State, id: string) => { s.epochs[id] = epochOf(s, id) + 1; };
const tracked = (s: State, id: string) => !!s.gates[id] || s.epochs[id] !== undefined;
/** The epoch of `id`. A step that waits captures it before the first wait. */
export const epoch = (board: Board, id: string) => epochOf(read(board), id);
/** The one guard of every step that resumes after an await or the team lock. It gives the gate of `id` only if that is still what the step was started for:
 * the epoch is the one captured, the assignment is not ended and, when `seat` is given, that seat is still the reviewer or check seat. Ask it inside `edit`, before changing state or sending. */
function live(board: Board, s: State, id: string, ep: number, seat?: { kind: Kind; name: string }): Gate | undefined {
  const g = s.gates[id], r = rowOf(board, id);
  if (!g || !r || ENDED.test(r.status) || epochOf(s, id) !== ep) return;
  if (seat && (seat.kind === "review" ? g.review : g.check) !== seat.name) return;
  return g;
}
/** What an outdated gate leaves behind: review rows, and messages that may still wait in a queue. */
type Gone = { subs: string[]; sends: { to: "author" | "supervisor"; text: string; seat: string }[]; /** Findings in that the author was never sent. */ found?: string[] };
const NONE: Gone = { subs: [], sends: [] };
const gather = (board: Board, s: State, id: string, why: string): Gone => { const g: Gone = gather0(board, s, id, why); if (s.rels) delete s.rels[id]; return g; };
const gather0 = (board: Board, s: State, id: string, why: string): Gone => ({
  subs: retireAll(board, s, id, why),
  sends: [...(s.gates[id]?.pend ?? []).map((p) => ({ to: p.to, text: p.text, seat: rowOf(board, id)?.seat ?? "" })),
    ...(s.rels?.[id] ?? []).map((text) => ({ to: "supervisor" as const, text, seat: "" }))], // releases already handed to the supervisor's queue
});
/** The assignment is cancelled (or could not be started): its gate is gone and the epoch moved on, at once and without the lock, so nothing still being sent can bring it back. */
export async function cancelGate(hand: Hand, board: Board, id: string) {
  const s0 = read(board);
  if (!tracked(s0, id)) return;
  const gone = edit(board, (s) => { const l = gather(board, s, id, "superseded"); delete s.gates[id]; bump(s, id); return l; });
  await withdraw(hand, board, gone);
}
/** A follow-up could not be delivered (`marked0`: whether the assignment was marked as gated before): the gate goes back to what it asked (`g0`, or none), with the epoch moved on so that nothing sent for the replacement is current.
 * A pass stays a pass; a review or check that was under way has to run again. */
export async function revert(hand: Hand, board: Board, id: string, g0: Gate | undefined, marked0 = !!g0) {
  if (!marked0 && marked(board, id)) board.updateLocal((l) => { delete (l.paseo as { gated?: Record<string, true> }).gated?.[id]; });
  if (!g0 && !tracked(read(board), id)) return;
  const gone = edit(board, (s) => {
    const l = gather(board, s, id, "superseded");
    bump(s, id);
    if (g0?.stage === "passed") s.gates[id] = { ...g0, pend: g0.pend?.map((p) => ({ ...p, ep: epochOf(s, id) })) };
    // Findings that were in stay with it: the next report gets them. A message with findings that did not go out is still owed.
    else if (g0) s.gates[id] = { ...g0, stage: "work", cur: undefined, held: undefined, pend: g0.sent?.told ? owedToAuthor(g0)?.map((p) => ({ ...p, ep: epochOf(s, id) })) : undefined, at: Date.now(), stalled: false,
      sent: g0.sent && { ...g0.sent, ep: epochOf(s, id), steps: Object.fromEntries(Object.entries(g0.sent.steps).filter(([, p]) => p.done)) } };
    else delete s.gates[id];
    return l;
  });
  await withdraw(hand, board, gone);
}
/** The assignment was closed: the epoch moves on. */
export const settle = (board: Board, id: string) => { if (tracked(read(board), id)) edit(board, (s) => { bump(s, id); const sent = s.gates[id]?.sent; if (sent) sent.ep = epochOf(s, id); if (s.rels) delete s.rels[id]; }); };
/** The reviews and checks of `id` that are under way. */
export const reviewsOf = (board: Board, id: string) => Object.entries(read(board).subs).flatMap(([sub, v]) => (v.of === id ? [{ id: sub, seat: rowOf(board, sub)?.seat ?? "" }] : []));
/** Review and check rows of `id` that are outdated: closed here, and their messages taken back where they wait. */
function retireAll(board: Board, s: State, id: string, why: string): string[] {
  const gone: string[] = [];
  for (const [sub, v] of Object.entries(s.subs)) if (v.of === id) { retire(board, s, sub, why); gone.push(sub); }
  return gone;
}
function retire(board: Board, s: State, sub: string, why: string) {
  delete s.subs[sub];
  const r = rowOf(board, sub);
  if (r && !/^(closed|done|cancelled)/.test(r.status)) board.close(sub, `cancelled: ${why}`);
}
export async function withdraw(hand: Hand, board: Board, gone: Gone) {
  for (const sub of gone.subs) {
    const agent = board.local().seats?.[rowOf(board, sub)?.seat ?? ""];
    if (agent) await hand.compactor.drop(hand.paseo, agent, onlyAbout(sub));
  }
  // Not awaited: one of these may be the send in flight, which holds that recipient's lane. `flush` takes it back itself once it went.
  for (const m of gone.sends) {
    const agent = m.to === "supervisor" ? board.local().supervisor : board.local().seats?.[m.seat];
    if (agent) void hand.compactor.drop(hand.paseo, agent, queuedAs(m.text)).catch(() => {});
  }
}
const mark = (board: Board, id: string) => board.updateLocal((l) => { (((l.paseo as { gated?: Record<string, true> }).gated) ??= {})[id] = true; });

/** One policy for every follow-up, plain or with gate options: what the new ask does to the round count and the stop. Throws when the extra round is used. */
function carry(id: string, g: Gate | undefined, board: Board, what: string): Partial<Gate> {
  if (!g) return {};
  const same = !!g.found?.length && names(board, g.found, what);
  if (same && g.stop === "user") throw new Error(`${id} has blocking findings and the extra round was used. You decide: settle them when you close (close with settle), change the request (a follow-up that does so starts over) or cancel.`);
  // Notes stay with the open gate: their numbers are taken.
  return { ...(g.stops ? { stops: g.stops } : {}), ...(g.notes ? { notes: g.notes } : {}), round: same ? g.round : 0, ...(same && (g.more || g.stop) ? { more: true as const } : {}), ...(g.found ? { found: g.found, ...(g.by ? { by: g.by } : {}), ...(g.checks ? { checks: g.checks } : {}), ...(g.last ? { last: g.last } : {}), ...(g.unans ? { unans: g.unans } : {}) } : {}) };
}
export function setGate(board: Board, id: string, author: string, o: { review?: string; check?: string; what: string }): Gone {
  checkSeats(board, author, o);
  if (!o.review && !o.check) return NONE;
  mark(board, id);
  return edit(board, (s) => {
    const g = s.gates[id], kept = carry(id, g, board, o.what);
    const gone = gather(board, s, id, "superseded");
    s.gates[id] = { review: o.review ?? g?.review, check: o.check ?? g?.check, what: o.what, stage: "work", round: 0, at: Date.now(), ...kept };
    bump(s, id);
    return { ...gone, found: untold(g) };
  });
}
/** A follow-up of the supervisor starts the gate over with the new ask: what was in review is outdated, and so are a skip and a request to skip. */
export function restart(board: Board, id: string, what: string): Gone {
  if (!gateOf(board, id)) return NONE;
  return edit(board, (s) => {
    const g = s.gates[id];
    if (!g) return NONE;
    const kept = carry(id, g, board, what);
    const gone = gather(board, s, id, "superseded");
    s.gates[id] = { review: g.review, check: g.check, what, stage: "work", round: 0, at: Date.now(), ...kept };
    bump(s, id);
    return { ...gone, found: untold(g) };
  });
}

/** The steps to send, side by side: the commit goes to the seat of each as a new row of type review. `also` changes the state together with the steps. */
/** `ep`: the epoch this step started in. Returns false when it, the assignment or a seat changed before or while they were sent: nothing is sent, or the rows are closed and taken back.
 * When one cannot be delivered, the others are withdrawn too. */
async function ask(hand: Hand, board: Board, root: string, id: string, kinds: Kind[], commits: string[], ep: number, also?: (g: Gate, s: State, sent: Record<string, Step>) => void, links?: string, only?: Partial<Record<Kind, { commits: string[]; disputed: string[] }>>): Promise<boolean> {
  const g = gateOf(board, id);
  const seatOf = (kind: Kind) => (kind === "review" ? g!.review : g!.check)!;
  const current = () => kinds.every((kind) => live(board, read(board), id, ep, { kind, name: seatOf(kind) }));
  if (!g || !current()) return false;
  // The gate is open again: a pass sent earlier is outdated.
  const old = edit(board, (s) => { const l = s.rels?.[id] ?? []; if (s.rels) delete s.rels[id]; return l; });
  await withdraw(hand, board, { subs: [], sends: old.map((text) => ({ to: "supervisor" as const, text, seat: "" })) });
  const author = rowOf(board, id)!.seat, commit = commits.at(-1) ?? "none";
  const branch = board.copies()[author]?.branch;
  // The work is in the shared repository, not in the folder that reviewers and checkers work in.
  const apart = branch && commits.length ? `\nThe commits are on branch ${branch}, not in your folder: read them with git, test in a scratch folder (git archive ${commit} | tar -x -C <folder>). All the branch changes, also in commits not named here: git diff ${board.copies()[author].into}...${commit}. .team is ${resolve(board.team)}.` : "";
  const earlier = g.settled ? `\nThe supervisor settled these findings, do not report them again: ${g.settled.items.map((i) => `${i.key} ${way(i)}`).join(", ")}.`
    : g.found?.length ? `\nEarlier findings: ${g.found.join(", ")}. ${g.unans?.length ? `${author} gave no answer to: ${g.unans.join(", ")}.` : `${author} answered each (fixed or disputed) in its report${g.answer ? ` ${g.answer}` : ""}; check that.`}` : "";
  const made: { sub: string; kind: Kind; seat: string }[] = [], stopped: typeof made = [];
  unsaved(board, id).length = 0;
  const record = (s: State, m: (typeof made)[number]) => { s.subs[m.sub] = { of: id, kind: m.kind, commit, rev: workOf(board, id).revision, seat: m.seat, ep }; };
  const drop = async (why: string) => {
    edit(board, (s) => { for (const m of made) delete s.subs[m.sub]; });
    for (const m of made) if (!/^(closed|done|cancelled)/.test(rowOf(board, m.sub)!.status)) board.close(m.sub, why);
    await withdraw(hand, board, { subs: made.map((m) => m.sub), sends: [] });
  };
  for (const kind of kinds) {
    if (!current()) break;
    const seat = board.seats().find((x) => x.name === seatOf(kind))!;
    const sub = board.assign({ type: "review", seat: seat.name, summary: `${kind} ${id}${commits.length ? ` at ${commit}` : ""}` });
    setWork(board, sub, { revision: 1, depth: "quick", base: headOf(root) });
    const verb = kind === "review" ? "Review" : "Check, by running what can show it works,";
    // Which review skill depends on what changed. A check gets none: it runs what it checks.
    const narrow = only?.[kind];
    const skills = kind === "review" ? reviewSkills(board, filesOf(root, narrow ? narrow.commits : commits)) : [];
    const named2 = (list: string[]) => (list.length > 1 ? `commits ${list.join(", ")}` : `commit ${list[0]}`);
    const open = narrow?.disputed.length ? `\n${author} did not answer ${narrow.disputed.join(", ")} as fixed: decide whether it must still be fixed, and if so report it in must_fix.` : "";
    const what = narrow
      ? `${kind === "review" ? "Review" : "Check, by running what can show it,"} only the fix by ${author} for ${id}: ${narrow.commits.length ? named2(narrow.commits) : "what its latest report names"}.${earlier}${open}\nSee that each finding is dealt with and that these changes break nothing. Look at nothing else. If they are more than a fix of the findings, say so in must_fix. The ask was: ${g.what}`
      : `${verb} ${!commits.length ? `the work of ${author} for ${id}: there is nothing to diff; read its report ${g.answer ?? "(not saved)"} and the files it names` : commits.length > 1 ? `commits ${commits.join(", ")} (newest ${commit})` : `commit ${commit}`}${commits.length ? ` ${branch ? `on the branch of ${author}` : `by ${author}`} for ${id}:` : ". The ask was:"} ${g.what}${earlier}`;
    const text = carried(envelope({ id: sub, revision: 1, type: "review", depth: "quick", seat: seat.name, from: "capsule", acceptance: [], skills, tool: toolPrefix(seat.model),
      ask: `${what}${apart}\nReport with must_fix (what must change, each {point, shown}; "none" if nothing must; never leave it empty)${kind === "review" ? ", look_again: true on a point whose fix you must see even if it is only wording," : ""} and notes (everything else, blocks nothing). Capsule numbers the points and writes the file. Change no file.` }), gateOf(board, id)?.locked);
    made.push({ sub, kind, seat: seat.name });
    // An answer can come before the delivery is acknowledged: it must be known as a review by then.
    edit(board, (s) => record(s, made.at(-1)!));
    try {
      // Asked when the message goes out. A round that is over is not sent; a member that the user stopped stays stopped, and the request waits for its next turn.
      const how = await deliver(hand.paseo, board, seat, text, hand.reported, hand.compactor, undefined, undefined, () => (current() ? stoppedByUser(board, seat.name) : "gone"));
      if (how === "kept") stopped.push(made.at(-1)!);
      await tellNew(hand.paseo, board, hand.compactor, sub, how);
    } catch (e) {
      await drop("cancelled: could not be reached");
      throw e;
    }
  }
  const fits = made.length > 0 && edit(board, (s) => {
    if (!made.every((m) => live(board, s, id, ep, { kind: m.kind, name: m.seat }))) return false;
    const mine = s.gates[id];
    mine.cur = made[0].sub; mine.stage = made[0].kind; mine.commit = commit; mine.at = Date.now(); mine.stalled = false; delete mine.sent;
    for (const m of made) record(s, m);
    also?.(mine, s, Object.fromEntries(made.map((m) => [m.sub, { kind: m.kind, seat: m.seat }])));
    // An answer can have saved its file while the others were still being sent.
    for (const p of Object.values((mine as Gate).sent?.steps ?? {})) p.saved = unsaved(board, id).find((f) => f.startsWith(`.team/out/${id}-${p.kind}-${p.seat}-text`)) ?? p.saved;
    board.close(id, `in ${made[0].kind}`, links ? { links } : undefined);
    return true;
  });
  if (!fits) await drop("cancelled: superseded");
  const supervisor = board.local().supervisor;
  if (fits && stopped.length && supervisor) {
    const who = stopped.map((m) => `${m.seat} (${m.kind})`).join(" and ");
    await hand.compactor.wake(hand.paseo, supervisor, gateNotice(id, `${id} waits for ${who}, which the user stopped, so it was not started. The request goes out once the user lets it go on; tell the user.`))
      .catch((e) => console.error("[capsule] the supervisor was not told of a stopped seat:", e));
  }
  return fits;
}
const MOVED = "This is not needed any more: the assignment moved on. End your turn.";

/** The review marked a finding that it must see fixed, whatever the author calls the fix. */
const lookAgain = (board: Board, g: Gate) => (g.found ?? []).some((f) => !g.checks?.includes(f) && /^ {4}\(look again\)$/m.test(read2(board, f)));
/** What this kind answered in the round that found something: nothing if it has not looked at those commits. A gate with one step has one answer. */
const looked = (g: Gate, kind: Kind) => (g.sent ? steps(g).find((p) => p.kind === kind && p.done && !p.waived) : g.review && g.check ? undefined : { findings: "found" });

/** The author reported done on a gated assignment. Returns what to tell the author. */
export function authorDone(hand: Hand, board: Board, root: string, id: string, held: string, links: string, ep: number, unans: string[] = [], fixSize?: FixSize, disputes: Disputed[] = [], taint = false): Promise<string> {
  return locked(board, async () => {
    // A close may have begun its merge since the report was taken: new work must not open a review that the close then ends.
    if (mergingNow(board) === id) throw new Error(`Not taken: git is still merging the work of ${id} into the main folder. Report again once that has ended, if it is still open.`);
    const g0 = gateOf(board, id);
    if (!g0) throw new Error(`Not sent: ${UNREADABLE}`);
    if (skippedNow(board, id, g0) && live(board, read(board), id, ep)) { // the user skipped the gate while this report waited: it goes straight on
      board.close(id, "reported", { links });
      const supervisor = board.local().supervisor;
      if (supervisor) await hand.compactor.wake(hand.paseo, supervisor, held);
      return `Reported ${id}; the user skipped its gate.`;
    }
    if (!live(board, read(board), id, ep)) return `Not sent: ${id} changed or was ended while this was waiting. Do what its latest message asks, then report on that.`;
    if (taint) edit(board, (s) => { s.gates[id].locked = true; });
    if (untold(g0).length) { // this report was written without them
      // The round has ended and its message only did not go out: it goes now, and the round is not counted again.
      if (g0.sent!.told) await flush(hand, board, id);
      else await failRound(hand, board, id, waiting(g0)[0]?.sub ?? "");
      const now = gateOf(board, id);
      if (!now) return `Not sent: ${id} changed or was ended while this was waiting. Do what its latest message asks, then report on that.`;
      return `Not held yet: findings on ${id} came in while you worked. ${now.stop ? "The supervisor decides now. End your turn." : "They are in your next message: end your turn, answer them, then report again."}`;
    }
    const row = rowOf(board, id)!;
    const commits = authorCommits(board, root, row.seat, workOf(board, id).base);
    const gone = edit(board, (s) => {
      const g = s.gates[id], cur = g.cur;
      g.answer = links; g.unans = unans.length ? unans : undefined; delete g.settled; delete g.waived; // new work: it is reviewed as a whole
      const retired = [...new Set([...(cur ? [cur] : []), ...waiting(g).map((p) => p.sub)])];
      for (const sub of retired) retire(board, s, sub, "superseded");
      if (g.sent) {
        for (const p of waiting(g)) delete g.sent.steps[p.sub];
        g.cur = undefined; g.stage = "work";
      }
      return retired;
    });
    await withdraw(hand, board, { subs: gone, sends: [] });
    const first = gateOf(board, id);
    if (!first) return MOVED;
    // After a round that found something, a pass stands for the same commits: whoever asked for a change runs again, all of them after a new commit.
    // Without a commit a change cannot be seen, so everything runs.
    const passed = Object.entries(first.sent?.told && !g0.settled && commits.length && sameList(first.sent.commits, commits) ? first.sent.steps : {})
      .filter(([, p]) => !p.findings && (p.kind === "review" ? first.review : first.check) === p.seat);
    const both = !!(first.review && first.check);
    const due: Kind[] = both ? KINDS.filter((k) => !passed.some(([, p]) => p.kind === k)) : [first.review ? "review" : "check"];
    // The size of the fix counts only for a report that answers every finding and, where commits show it, changed something.
    const fixed = commits.filter((c) => !g0.commits?.includes(c));
    const size = g0.answering && !unans.length && (!commits.length || fixed.length) && fixSize !== "large" && !unnamedIn(board, row.seat, g0.commit, fixed) ? fixSize : undefined;
    const disputed = (kind: Kind) => [...new Set(disputes.filter((d) => !both || (g0.checks?.includes(d.file) ? "check" : "review") === kind).map((d) => d.key))];
    // "wording" is the author's word; only commits that touch nothing but documentation bear it out.
    // A worktree clone's passed commit is merged, so each new one is looked at: no waiver there.
    const docs = size === "wording" && !board.copies()[row.seat]?.worktree && onlyDocs(root, fixed);
    const waived = due.filter((k) => docs && !disputed(k).length && !!looked(g0, k) && (k === "review" ? !lookAgain(board, g0) : !looked(g0, k)!.findings));
    const kinds = due.filter((k) => !waived.includes(k));
    const skip = Object.fromEntries(waived.map((k) => [`wording-${k}`, { kind: k, seat: (k === "review" ? first.review : first.check)!, done: true as const, waived: true as const }]));
    const keep = (g: Gate, asked: Record<string, Step>) => {
      g.reviewed = passed.some(([, p]) => p.kind === "review") ? g.commit : undefined; g.held = held; g.commits = commits; delete g.answering;
      if (!both && !waived.length) return;
      g.said = g.said?.filter((x) => passed.some(([, p]) => x.startsWith(`The ${p.kind} says:`)));
      g.sent = { ep, commits, steps: { ...Object.fromEntries(passed), ...skip, ...asked } };
    };
    if (!kinds.length) {
      const commit = commits.at(-1) ?? "none";
      const open = edit(board, (s) => {
        const g = live(board, s, id, ep);
        if (!g) return false;
        g.commit = commit; keep(g, {});
        board.close(id, "open", { links });
        return true;
      });
      if (!open) return MOVED;
      await pass(hand, board, root, row.seat, id, "", commit, undefined, "");
      return `Reported ${id}. No second look, as you call the fix wording only. Write nothing more.`;
    }
    // Only a member that has seen the work is kept to the fix. A check that failed runs as before, unless it is asked only because the author would have skipped it.
    const only = size ? Object.fromEntries(kinds.filter((k) => looked(g0, k) && (k === "review" || (size === "wording" && disputed(k).length)))
      .map((k) => [k, { commits: fixed, disputed: disputed(k) }])) : undefined;
    const sent = await ask(hand, board, root, id, kinds, commits, ep, (g, _s, asked) => keep(g, asked), links, only);
    if (!sent) return MOVED;
    const g = gateOf(board, id) ?? first;
    return `Reported ${id}, held for ${needs(g)}${commits.length ? ` at ${commits.at(-1)}` : " (the reviewer reads your report)"}. You hear from Capsule if something must change; otherwise end your turn now.`;
  });
}

/** How many messages gates hold back. */
export const held = (board: Board) => Object.keys(read(board).gates).reduce((n, id) => n + (gateOf(board, id)?.pend?.length ?? 0), 0);

/** When the oldest gate with a held message began its stage; Infinity if none. */
export const heldSince = (board: Board) => Math.min(Infinity, ...Object.keys(read(board).gates).flatMap((id) => { const g = gateOf(board, id); return g?.pend?.length ? [g.at] : []; }));

/** At startup: what a gate was holding (a verdict or report whose send failed) goes out once. */
export async function flushAll(hand: Hand, board: Board) {
  for (const id of Object.keys(read(board).gates)) if (gateOf(board, id)?.pend?.length) await locked(board, () => flush(hand, board, id)).catch((e) => console.error(`[capsule] held message of ${id} not sent:`, e));
}

/** Sends what is pending, in order, each once it went; what fails stays for the next try. */
async function flush(hand: Hand, board: Board, id: string) {
  const same = (g: Gate | undefined, p: Pend) => !!g?.pend && g.pend[0]?.sub === p.sub && g.pend[0].text === p.text; // the gate was replaced while this was sent
  const shift = (p: Pend) => edit(board, (s) => {
    const g = s.gates[id];
    if (!same(g, p)) return;
    g.pend!.shift();
    if (p.rel && p.to === "supervisor") ((s.rels ??= {})[id] ??= []).push(p.text);
    if (!g.pend!.length) { delete g.pend; if (p.sub) delete s.subs[p.sub]; }
  });
  for (;;) {
    const p = gateOf(board, id)?.pend?.[0];
    if (!p) return;
    const ep = p.ep ?? epoch(board, id);
    const now = () => !!live(board, read(board), id, ep);
    if (!now()) { shift(p); continue; } // ended or changed: this message is outdated and is not sent
    const seat = rowOf(board, id)!.seat;
    if (p.to === "author") {
      await tellNew(hand.paseo, board, hand.compactor, id, await deliver(hand.paseo, board, board.seats().find((x) => x.name === seat)!, p.text, hand.reported, hand.compactor, undefined, undefined, () => (now() ? false : "gone")));
    } else {
      const supervisor = board.local().supervisor;
      if (supervisor) await hand.compactor.wake(hand.paseo, supervisor, p.text);
    }
    if (!now()) { // it became outdated while it was sent: take it back where it waits
      shift(p);
      const agent = p.to === "supervisor" ? board.local().supervisor : board.local().seats?.[seat];
      if (agent) await hand.compactor.drop(hand.paseo, agent, queuedAs(p.text));
      continue;
    }
    shift(p);
    if (p.rel && /^(in |open)/.test(rowOf(board, id)?.status ?? "")) board.close(id, "reported");
  }
}

/** A review or check seat reported done. `findings`: a path under .team/out, if anything must change. Returns what to tell that seat. */
export function verdict(hand: Hand, board: Board, root: string, sub: string, findings: string | undefined, shown = "", taint = false): Promise<string> {
  return locked(board, async () => {
    const s = read(board), v = s.subs[sub];
    const g = v && s.gates[v.of];
    if (taint && g) edit(board, (t) => { t.gates[v.of].locked = true; });
    if (g?.pend?.[0]?.sub === sub) { // a send failed after the verdict was recorded: this is the retry
      await flush(hand, board, v.of);
      return "Sent. Write nothing more.";
    }
    if (rowOf(board, sub) && !/^(closed|done|cancelled)/.test(rowOf(board, sub)!.status)) board.close(sub, `closed: ${!findings ? "passed" : blocking(board, findings) ? `findings in ${findings}` : `passed, with notes in ${findings}`}`);
    const step = g?.sent?.steps[sub]; // set when review and check run side by side
    const outdated = !v || !g || (step ? !!step.done : g.cur !== sub || g.stage !== v.kind) || !live(board, s, v.of, v.ep ?? epochOf(s, v.of), { kind: v.kind, name: v.seat ?? (v.kind === "review" ? g.review : g.check)! });
    if (outdated) { edit(board, (t) => { delete t.subs[sub]; }); return MOVED; }
    const id = v.of, row = rowOf(board, id)!;
    const open = findings && blocking(board, findings);
    if (step) return collect(hand, board, root, id, sub, v.commit, open ? findings : undefined, !open ? findings : undefined, shown);
    if (findings && open) return failRound(hand, board, id, sub, { kind: v.kind, findings, commit: v.commit });
    if (v.kind === "review" && g.check) {
      if (!(await ask(hand, board, root, id, ["check"], g.commits ?? (v.commit === "none" ? [] : [v.commit]), epochOf(s, id), (m, t) => { m.reviewed = v.commit; if (shown) m.said = [`The review says: ${shown}`]; delete t.subs[sub]; if (findings) m.notes = [...(m.notes ?? []), findings]; }))) return MOVED; // the same commit that passed review
      return `Passed. ${g.check} checks the same ${named(v.commit) ? "commit" : "work"} next. Write nothing more.`;
    }
    return pass(hand, board, root, row.seat, id, sub, v.commit, findings, shown ? `The ${v.kind} says: ${shown}` : "");
  });
}

/** One answer of a review and check that run side by side. The author hears once, when all have answered. */
async function collect(hand: Hand, board: Board, root: string, id: string, sub: string, commit: string, findings: string | undefined, note: string | undefined, shown: string): Promise<string> {
  const row = rowOf(board, id)!;
  const next = edit(board, (t) => {
    const m = t.gates[id], step = m.sent!.steps[sub], first = !steps(m).some((p) => p.findings);
    step.done = true;
    if (note) m.notes = [...(m.notes ?? []), note];
    if (shown) m.said = [...(m.said ?? []), `The ${step.kind} says: ${shown}`];
    if (findings) {
      step.findings = findings;
      if (first) m.round++; // one round, however many find something
      m.found = [...new Set([...(m.found ?? []), findings])];
      m.last = first ? [findings] : [...(m.last ?? []), findings];
      m.by = step.kind;
      if (step.kind === "check") m.checks = [...new Set([...(m.checks ?? []), findings])];
    }
    const other = waiting(m)[0];
    if (other) {
      delete t.subs[sub]; // the last one keeps its entry: a send that fails is retried through it
      m.at = Date.now(); m.stalled = false;
      // With findings in, no result may pass the gate, also for a reader of `cur` alone, which knows nothing of the round.
      if (steps(m).some((p) => p.findings)) { m.stage = "work"; m.cur = undefined; m.reviewed = undefined; }
      else { m.cur = other.sub; m.stage = other.kind; if (step.kind === "review") m.reviewed = commit; }
    }
    return other;
  });
  if (next) {
    board.close(id, `in ${next.kind}`);
    // A user's answer to this request must never skip the gate past the findings: the request is taken back.
    const g = gateOf(board, id)!;
    if (g.ask && untold(g).length) {
      edit(board, (t) => { delete t.gates[id].ask; });
      const supervisor = board.local().supervisor;
      if (supervisor) await hand.compactor.wake(hand.paseo, supervisor, gateNotice(id, `The request to skip ${id} is withdrawn: findings came in (${untold(g).join(", ")}). They reach ${row.seat} once the ${next.kind} has answered; ask again then if it is still needed.`))
        .catch((e) => console.error("[capsule] the supervisor was not told that a skip request was withdrawn:", e));
    }
    return `Recorded. The ${next.kind} is still running; ${row.seat} hears from Capsule once it is in. Write nothing more.`;
  }
  if (gateOf(board, id)!.sent && untold(gateOf(board, id)!).length) return failRound(hand, board, id, sub);
  return pass(hand, board, root, row.seat, id, sub, commit, undefined, "");
}

/** Where the points are that do not block because they were not shown, as a sentence for author or supervisor, or "". */
function unshownIn(board: Board, files: readonly string[]) {
  const found = [...new Set(files)].filter((f) => entriesOf(board, f).some((e) => e.text.startsWith(`NOTE: ${NOT_SHOWN}`)));
  return found.length ? ` Points counted as notes, not blocking, because they were not shown: see ${found.join(", ")}.` : "";
}

/** Something must change: one message with every finding, to the author or, when the rounds are used, to the supervisor. */
async function failRound(hand: Hand, board: Board, id: string, sub: string, one?: { kind: Kind; findings: string; commit: string }): Promise<string> {
  const g = gateOf(board, id)!, row = rowOf(board, id)!;
  const found = one ? [one] : steps(g).flatMap((p) => (p.findings ? [{ kind: p.kind, findings: p.findings }] : []));
  const commit = one?.commit ?? g.commit ?? "none";
  const { revision, depth } = workOf(board, id);
  const stops = g.round + (one ? 1 : 0) >= (g.more ? 3 : 2);
  const files = found.map((p) => p.findings), kinds = found.map((p) => p.kind);
  const unshown = unshownIn(board, [...(g.notes ?? []), ...files]);
  const text = carried(envelope({ id, revision: revision + 1, type: row.type, depth, seat: row.seat, from: "capsule", acceptance: [], extraFiles: paseoLocal(board)?.extra_files?.[id], tool: seatTool(board, row.seat),
    ask: `The ${kinds.join(" and the ")} of ${named(commit) ? `commit ${commit}` : "your report"} ${FOUND_PROBLEMS}${files.join(" and ")}. Fix what is right,${named(commit) ? " commit," : ""} and report again; ${one ? "review and check then start over" : "what is needed then runs again"}. Answer each finding in result, one line each: "ID: fixed — what" or "ID: disputed — why". Give fix_size: small, wording (no change of behaviour) or large. If you disagree, report needs_input and say why.${unshown}` }), g.locked);
  const late = edit(board, (t) => {
    const m = t.gates[id];
    const unanswered = waiting(m);
    for (const p of unanswered) retire(board, t, p.sub, "superseded");
    bump(t, id);
    const ep = epochOf(t, id);
    m.stage = "work"; m.reviewed = undefined; m.cur = undefined; m.at = Date.now(); m.stalled = false;
    if (m.sent) {
      m.sent.ep = ep; m.sent.told = true;
      for (const p of unanswered) delete m.sent.steps[p.sub];
    }
    if (one) {
      m.round++;
      m.found = [...new Set([...(m.found ?? []), one.findings])];
      m.by = one.kind;
      if (one.kind === "check") m.checks = [...new Set([...(m.checks ?? []), one.findings])];
    }
    if (stops) delete m.answering;
    else m.answering = true;
    if (stops) {
      m.stops = (m.stops ?? 0) + 1;
      m.stop = m.more ? "user" : "supervisor";
      const by = kinds.map((k) => `${k} by ${k === "review" ? m.review : m.check}`).join(" and "), where = files.join(", ");
      const decide = skillLine(board, "decide-after-review");
      m.pend = [{ sub, to: "supervisor", ep, text: gateNotice(id, m.more
        ? `${id} still has blocking findings after the extra round (${by}, ${where}). Nothing more goes to the author. You decide, not the user: close with settle (fixed elsewhere, backlog, accepted risk or rejected), change the request (follow_up) or cancel.${unshown} ${decide}`
        : `${id} still has blocking findings after two rounds (${by}, ${where}). Nothing more goes to the author. You decide, not the user: one more round (a follow_up that names the findings to fix), or close with settle (fixed elsewhere, backlog, accepted risk or rejected), or cancel.${unshown} ${decide}`) }];
    } else m.pend = [{ sub, to: "author", text, ep }];
    return unanswered.map((p) => p.sub);
  });
  if (stops && unshown) noteForSeat(board, row.seat, id, unshown.trim()); // nothing else reaches the author of a stopped gate
  // Before anything is awaited: a cancel may come meanwhile, and nothing of this round is written over it.
  if (!stops) {
    setWork(board, id, { ...workOf(board, id), revision: revision + 1 });
    board.close(id, "open");
  }
  await withdraw(hand, board, { subs: late, sends: [] });
  await flush(hand, board, id);
  return stops ? `Findings recorded; the supervisor decides. Write nothing more.` : `Findings sent to ${row.seat}. Write nothing more.`;
}

/** Every step passed: the held report goes to the supervisor. */
async function pass(hand: Hand, board: Board, root: string, author: string, id: string, sub: string, commit: string, note: string | undefined, last: string): Promise<string> {
  const g = gateOf(board, id)!, ep = epochOf(read(board), id);
  const notes = [...(g.notes ?? []), ...(note ? [note] : [])], later = laterCommits(root, author, board, id, g);
  const said = [...(g.said ?? []), ...(last ? [last] : [])].sort((a, b) => Number(a.startsWith("The check ")) - Number(b.startsWith("The check ")));
  const waived = steps(g).filter((p) => p.waived).map((p) => p.kind);
  const ran = [g.review && !waived.includes("review") && "review", g.check && !waived.includes("check") && "check"].filter(Boolean).join(" and ");
  const passed = g.settled ? `The check passed${named(commit) ? ` on ${commit}` : ""}. Besides, ${settledLine(g)}.` : `Gate passed${named(commit) ? ` on ${commit}` : ""}${ran ? `: ${ran}.` : " without a second look."}`;
  const who = waived.map((k) => (k === "review" ? g.review : g.check));
  const not = waived.length ? ` Not asked again: ${waived.map((k, i) => `${k} by ${who[i]}`).join(" and ")}, as ${author} calls the fix wording only and it changed only documentation. For a look anyway, assign ${[...new Set(who)].join(" and ")} a review (type review) of ${g.commits?.length ? `commits ${g.commits.join(", ")}` : "the fix"}.` : "";
  const unshown = unshownIn(board, [...(g.found ?? []), ...notes]);
  if (unshown) noteForSeat(board, author, id, unshown.trim());
  const line = `${passed}${not}${unshown}${notes.length ? ` Notes, none blocking: ${notes.join(", ")}.` : ""}${later ? ` Not reviewed: later commits ${later}.` : ""}${said.map((x) => ` ${x}`).join("")}`;
  edit(board, (t) => {
    const m = t.gates[id];
    m.stage = "passed"; m.waived = waived.length ? waived : undefined; m.cur = undefined; delete m.ask; delete m.sent; delete m.last; m.commit = commit; m.found = undefined; m.checks = undefined; m.notes = undefined; m.said = undefined;
    m.pend = [{ sub, to: "supervisor", rel: true, ep, text: m.held ? `${m.held}\n${line} Check it, then close.` : gateNotice(id, `${line} Check it, then close.`) }];
    m.held = undefined;
  });
  await flush(hand, board, id);
  return "Passed. Write nothing more.";
}

/** A member's commits since `base`. A clone in its own worktree has them there, and a branch tip that moved is at the end, marked as the clone's or not:
 * a merge of the main branch carries no mark, and what is reviewed is what the branch holds. */
function authorCommits(board: Board, root: string, seat: string, base: string | undefined): string[] {
  const tree = board.copies()[seat]?.worktree, own = ownCommits(tree ?? root, seat, base);
  const tip = tree ? headOf(tree)?.slice(0, 7) : undefined;
  // The tip is last: the newest of the list is what a pass stands for and what is merged.
  return tip && tip !== base?.slice(0, 7) ? [...own.filter((c) => c !== tip), tip] : own;
}
/** In a worktree: a commit since `from`, not the main branch's, that the round does not name. A fix is then not reviewed alone or waived. */
function unnamedIn(board: Board, seat: string, from: string | undefined, named: string[]): boolean {
  const c = board.copies()[seat];
  if (!c?.worktree) return false;
  const since = gitIn(c.worktree, "rev-list", `${from}..HEAD`, `^refs/heads/${c.into}`);
  return since === undefined || since.split("\n").some((s) => s && !named.includes(s.slice(0, 7)));
}
/** The author's commits after the ones the gate saw, as text, or "". The review stays with what was reported; only a new report starts it again. */
const laterCommits = (root: string, seat: string, board: Board, id: string, g: Gate) =>
  authorCommits(board, root, seat, workOf(board, id).base).filter((c) => !(g.commits?.length ? g.commits : [g.commit ?? ""]).includes(c)).join(", ");
/** For the close of a passed assignment: what the author committed after its report and nobody reviewed, or "". */
export const notReviewed = (board: Board, root: string, id: string) => { const g = gateOf(board, id); return g && g.stage === "passed" ? laterCommits(root, rowOf(board, id)?.seat ?? "", board, id, g) : ""; };
/** For closing a worktree clone's assignment as done: the commit that may be merged, "" if there is none. `without`: no review or check passed it,
 * so only the supervisor's word merges it. Undefined: none was assigned. `reported`: the branch tip at the clone's last report. */
export function toLand(board: Board, id: string, reported?: string): { commit: string; without?: "skipped" | "settled" } | undefined {
  const g = gateOf(board, id);
  if (!g) return undefined;
  if (skippedNow(board, id, g)) return { commit: reported || named(g.commit), without: "skipped" };
  if (g.settled) return { commit: named(g.commit) || reported || "", without: "settled" };
  return { commit: named(g.commit) };
}
const stoppedOn = (g: Gate) => g.stop && g.stage === "work";
const stepOf = (g: Gate): Kind => g.by ?? (g.reviewed ? "check" : "review");
/** Once two rounds are used: a stopped gate, or its extra round at any stage. A settled one is done unless it stopped again. */
const settleable = (g: Gate) => !!(g.stop || g.more) && g.stage !== "passed" && !(g.settled && !g.stop);
const EXAMPLE = '"F1: fixed A-002, why" (another assignment closed as done), "F1: backlog, why", "F1: risk, why" or "F1: rejected, why" (the finding is wrong)';
const howToSettle = (board: Board, id: string, g: Gate) => {
  const open = openFindings(board, id, g), keys = [...open.keys()];
  const shown = (k: string) => {
    if (fileOf(g, k)) return fileOf(g, k);
    const same = keys.filter((o) => unnumbered(o) === unnumbered(k));
    if (same.length < 2 && k === unnumbered(k)) return undefined;
    const { file, text } = open.get(k)!;
    return text && same.some((o) => o !== k && open.get(o)!.file === file) ? `${file}: "${text}"` : file;
  };
  return `Settle with close: settle, one entry for each of ${keys.map((k) => (shown(k) ? `${k} (${shown(k)})` : k)).join(", ")}: ${EXAMPLE}.${g.more ? "" : " Or send one more round with a follow_up that names them."}`;
};

/** Why a supervisor's close of `id` must wait, or undefined. Commits of the author after its report do not block it. */
export function closeBlock(hand: Hand, board: Board, root: string, id: string): Promise<{ text: string; stopped?: true; noSkip?: boolean; findings?: boolean } | undefined> {
  return locked(board, async () => {
    let g = gateOf(board, id);
    if (g?.pend?.length) { await flush(hand, board, id); g = gateOf(board, id); } // also after a skip: a report that was not sent goes first
    if (!g) return marked(board, id) ? { text: `${id}: ${UNREADABLE}` } : undefined;
    if (skippedNow(board, id, g)) return;
    if (g.stage === "passed" || closable(g)) return;
    if (stoppedOn(g)) return { text: `${id} has blocking findings and waits for the supervisor's decision. ${howToSettle(board, id, g)}`, stopped: true };
    if (g.settled && g.stage === "work") {
      // The check could not be sent when the review was settled: once more.
      const sent = await startCheck(hand, board, root, id).catch((e) => (e as Error).message);
      return { text: sent === true ? `${id}: the check by ${g.check} runs now.` : `${id}: the check by ${g.check} did not take place${typeof sent === "string" ? ` (${sent})` : ""}.`, noSkip: !skippable(gateOf(board, id) ?? g) };
    }
    const out = waiting(g).map((p) => p.kind);
    return { text: `${id} is ${out.length ? `in ${out.join(" and ")}` : g.stage === "work" ? "not reported yet" : `in ${g.stage}`}: it needs ${needs(g)}.${settleable(g) ? ` Or do not wait. ${howToSettle(board, id, g)}` : ""}`, noSkip: !skippable(g), ...(findingsIn(g) ? { findings: true } : {}) };
  });
}
/** After the review's findings were settled, the check still looks at the work. */
async function startCheck(hand: Hand, board: Board, root: string, id: string) {
  const g = gateOf(board, id)!;
  return ask(hand, board, root, id, ["check"], g.commits ?? (named(g.commit) ? [g.commit!] : []), epoch(board, id), (m, t) => { m.reviewed = m.commit; });
}

/** The open blocking findings of a stopped gate: those of the file that stopped it, and earlier ones the author's last report did not answer. A review that passed
 * before the check stopped has judged its own. Ids as "<id>-F2"; a number used again for what may be another point is "<id>-F2#2". A gate may hold names a
 * reviewer chose, which can be used again, so it does not say which file stopped it: there every file counts, and one without numbers is "<id>-file2".
 * Each id comes with the file it was last raised in and what it says there. */
function openFindings(board: Board, id: string, g: Gate): Map<string, { file: string; text: string }> {
  const full = (k: string) => (/^F\d+$/.test(k) ? `${id}-${k}` : k);
  const open = new Map<string, { file: string; text: string }>();
  if (!g.found?.length) return open.set(id, { file: "", text: "" });
  const old = g.found.some((f) => !OWN.test(f)), latest = latestOf(g);
  const unans = new Set((g.unans ?? []).map(full));
  const settled = new Set(g.settled?.items.map((i) => i.key));
  const raised = new Map<string, string[]>(); // the points seen under each id, over all files so that a name stays the same
  g.found.forEach((f, at) => {
    // Side by side, the check can answer first: the review's findings stay until the review has passed.
    const counts = latest.has(f) || stepOf(g) !== "check" || !g.checks || g.checks.includes(f) || (!!g.sent && !steps(g).some((p) => p.kind === "review" && p.done && !p.findings));
    for (const e of entriesOf(board, f)) {
      if (e.note) continue;
      // Without a number, all a file says is one finding.
      const name = e.id ? full(e.id) : `${id}-file${at + 1}`, text = e.id ? e.text : "";
      const points = raised.get(name) ?? [];
      raised.set(name, points);
      let n = points.indexOf(text);
      if (n < 0) n = points.push(text) - 1;
      const k = n ? `${name}#${n + 1}` : name;
      if (counts && (old || latest.has(f) || unans.has(name)) && !settled.has(k)) open.set(k, { file: f, text: shortPoint(text) });
    }
  });
  return open;
}
/** The findings files of the latest round that found something: two when review and check both did. */
const latestOf = (g: Gate) => new Set(g.last?.includes(g.found!.at(-1)!) ? g.last : [g.found!.at(-1)!]);
/** The file behind an "<id>-file2". */
const fileOf = (g: Gate, key: string) => g.found?.[Number(/-file(\d+)$/.exec(key)?.[1]) - 1];
const unnumbered = (key: string) => key.replace(/#\d+$/, "");

/** The status of the latest report on a row, as its report file has it, and for which revision. */
export function lastReport(board: Board, row: Row): { revision: number; status: string } | undefined {
  const last = [...read2(board, `.team/out/${row.id}-${row.seat}.md`).matchAll(new RegExp(`^# ${row.id} r(\\d+) ${row.seat}: (\\w+) \\(`, "gm"))].at(-1);
  return last && { revision: Number(last[1]), status: last[2] };
}

const ENTRY = /^\s*([^:]+):\s*(?:(fixed)(?:\s+(?:in|by))?\s+(A-\d+)|(backlog)|(?:accept(?:ed)?\s+(?:as\s+(?:a\s+)?)?)?(risk)|(rejected))(?![\w-])[\s,;.\u2013\u2014-]*(.*)$/is;
/** "F1: fixed <assignment>, why", "F2, F3: backlog, why", "F4: risk, why" or "F5: rejected, why", against the findings `open` of `id`. */
function parseSettle(board: Board, id: string, entries: readonly string[], open: readonly string[]): Omit<Settled, "step">[] {
  const out: Omit<Settled, "step">[] = [];
  for (const entry of entries) {
    const m = ENTRY.exec(entry), why = m?.[7].trim().slice(0, 200) ?? "";
    if (!m || !why) throw new Error(`Not closed: settle entry "${entry.slice(0, 100)}" is not ${EXAMPLE}. Each needs a short reason.`);
    const leak = leaks(entry)[0];
    if (leak) throw new Error(`Not closed: a settle entry looks like it contains a secret (${leak[0]}).`);
    const as = m[2] ? "fixed" as const : m[4] ? "backlog" as const : m[5] ? "risk" as const : "rejected" as const, fixer = m[3]?.toUpperCase();
    if (fixer) {
      const row = rowOf(board, fixer);
      if (!row) throw new Error(`Not closed: there is no assignment ${fixer}.`);
      if (fixer === id) throw new Error(`Not closed: 'fixed' names another assignment, not ${id} itself.`);
      if (/^cancelled/.test(row.status)) throw new Error(`Not closed: ${fixer} was cancelled, so it fixed nothing.`);
      // An open assignment can still be cancelled, and the finding would be lost with it.
      if (!/^done\b/.test(row.status)) throw new Error(`Not closed: ${fixer} is not closed as done (${row.status}). Close it first, or put the finding in the backlog.`);
    }
    for (const name of m[1].split(/[,\s]+/).filter((n) => n && n !== "and")) {
      const want = name.toUpperCase();
      const is = (k: string) => k.toUpperCase() === want || k.toUpperCase().endsWith(`-${want}`);
      const key = open.find(is) ?? open.find((k) => is(k.replace(/#\d+$/, "")));
      if (!key) throw new Error(`Not closed: ${name} is not an open finding of ${id}. Open: ${open.join(", ") || "none"}.`);
      if (out.some((o) => o.key === key)) throw new Error(`Not closed: ${key} is settled twice.`);
      out.push({ key, as, ...(fixer ? { in: fixer } : {}), why });
    }
  }
  return out;
}

/** A finding's text as a row or a message shows it; "" if it looks like it holds a secret. */
function shortPoint(line: string) {
  const text = line.trim();
  return leaks(text).length ? "" : text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

const row2 = (kind: "Backlog" | "Accepted risk" | "Rejected", key: string, text: string) => `${kind}: ${key}${text ? ` ${text}` : ""}`;
/** The name of an entry on the board: it says whose it is and was never used before (numbers start again once a gate has passed). A finding's own name,
 * "F1#2" included, is its own on the board too, whatever the order of the entries: `others` are the names still to be given out. */
function entryKey(board: Board, id: string, finding: string, others: readonly string[]): string {
  const full = (f: string) => (f === id || f.startsWith(`${id}-`) ? f : `${id}-${f}`);
  const used = new Set(board.decisions().flatMap((d) => /^(?:Backlog|Accepted risk): (\S+)/.exec(d.decision)?.[1] ?? []));
  let key = full(finding);
  if (!used.has(key)) return key;
  const taken = new Set([...used, ...others.map(full)]);
  for (let n = 2; taken.has(key); n++) key = `${full(unnumbered(finding))}#${n}`;
  return key;
}

/** On a closed assignment: takes its backlog entries off the list once their work is done (or makes them accepted risks). The rows stay on the board. */
export function backlogDone(board: Board, id: string, entries: readonly string[]): string {
  const open = putOff(board).filter((p) => p.kind === "backlog" && (p.key === id || p.key.startsWith(`${id}-`) || p.key.startsWith(`${id}#`)));
  const items = parseSettle(board, id, entries, open.map((p) => p.key));
  if (items.some((i) => i.as === "backlog")) throw new Error(`Not changed: ${id} is closed; a backlog entry can only become fixed or an accepted risk.`);
  for (const i of items) {
    board.decision(`Backlog done: ${i.key} (${way({ ...i, step: "review" })})`, i.why);
    if (i.as === "risk") board.decision(row2("Accepted risk", i.key, open.find((p) => p.key === i.key)!.text), i.why);
  }
  return `Off the backlog: ${items.map((i) => `${i.key} ${way({ ...i, step: "review" })}`).join(", ")}.`;
}

/** The supervisor settles the open findings once two rounds are used. Returns why the close must still wait (the check runs), or undefined. */
export function settleGate(hand: Hand, board: Board, root: string, id: string, entries: readonly string[]): Promise<string | undefined> {
  return locked(board, async () => {
    // What cannot be sent now must not stand in the way; settling makes it outdated.
    if (gateOf(board, id)?.pend?.length) await flush(hand, board, id).catch((e) => console.error(`[capsule] held message of ${id} not sent:`, e));
    const g = gateOf(board, id), r = rowOf(board, id);
    if (g?.settled && !g.stop && g.stage === "work") return; // settled, and the check could not be sent: the close tries that again
    if (!g || !r || ENDED.test(r.status) || !settleable(g) || skippedNow(board, id, g)) throw new Error(`Not closed: ${id} has no gate that stopped after two rounds, or is in the round after that, so there is nothing to settle.`);
    // While a check that found problems before looks again, it is the check's findings that wait.
    const step = g.stage === "check" && g.checks?.length ? "check" : stepOf(g);
    const found = openFindings(board, id, g), open = [...found.keys()];
    const items = parseSettle(board, id, entries, open);
    const missing = open.filter((k) => !items.some((i) => i.key === k));
    if (missing.length) throw new Error(`Not closed: nothing is said about ${missing.join(", ")}. ${howToSettle(board, id, g)}`);
    for (const i of items) if (i.as !== "fixed") {
      const text = fileOf(g, i.key) ? `see ${fileOf(g, i.key)!.replace(/\|/g, "/")}` : shortPoint(found.get(i.key)!.text);
      board.decision(row2(i.as === "backlog" ? "Backlog" : i.as === "risk" ? "Accepted risk" : "Rejected", entryKey(board, id, i.key, open), text), i.why);
    }
    const gone = edit(board, (s) => {
      const m = s.gates[id];
      const retired = [...new Set([...(m.cur ? [m.cur] : []), ...waiting(m).map((p) => p.sub)])];
      for (const sub of retired) { retire(board, s, sub, "the supervisor settled"); delete m.sent?.steps[sub]; }
      bump(s, id);
      if (m.sent) m.sent.ep = epochOf(s, id);
      // Side by side, the findings of both may be open: each counts for the step whose file it is in.
      const settledItems = items.map((i) => ({ ...i, step: m.sent ? (m.checks?.includes(found.get(i.key)!.file) ? "check" as const : "review" as const) : step }));
      const unreviewed = !m.stop && step === "check" && !!m.review && !m.reviewed && !settledStep(m, "review") && !passedIn(m, "review") && !settledItems.some((i) => i.step === "review");
      m.settled = { at: new Date().toISOString(), items: [...(m.settled?.items ?? []), ...settledItems], ...(unreviewed ? { unreviewed } : {}) };
      m.stage = "work"; m.cur = undefined; delete m.pend; delete m.stop; delete m.ask; m.at = Date.now(); m.stalled = false;
      return retired;
    });
    const ep = epoch(board, id), moved = `${id} changed while this was done. Look at the board and decide again.`;
    await withdraw(hand, board, { subs: gone, sends: [] });
    const now = gateOf(board, id);
    // A follow-up in the meantime asks for new work, which these findings and this check say nothing about.
    if (!now || epoch(board, id) !== ep) return moved;
    if (checkDone(now)) return;
    if (!(await startCheck(hand, board, root, id))) return moved;
    return `The findings of ${id} are settled. It is not closed yet: ${g.check} never looked at it, so the check runs first; its result arrives as a message. End your turn.`;
  });
}

/** The supervisor asks the user to skip. Nothing changes until the user answers on the Team screen. */
export const askSkip = (board: Board, id: string, why: string) => edit(board, (s) => { if (s.gates[id]) s.gates[id].ask = { why: why.slice(0, 300), at: new Date().toISOString(), rev: workOf(board, id).revision, id: randomUUID().slice(0, 8), ep: epochOf(s, id) }; });

/** The user's answer to the request `request` that was shown, for the revision it was made for. Only the Team screen calls it; no tool does. */
export function answerSkip(hand: Hand, board: Board, id: string, allow: boolean, request: string) {
  return locked(board, async () => {
    const g = gateOf(board, id);
    if (!g?.ask) throw new Error(`${id} has no request to skip its ${g ? needs(g) : "review"}.`);
    if (g.stage === "passed" || g.skipped) { edit(board, (s) => { delete s.gates[id].ask; }); throw new Error(`${id} has nothing left to skip; ask again if it is needed.`); }
    if (g.ask.id !== request) throw new Error(`That request to skip ${id} was replaced by a newer one; answer the one now shown.`);
    if (g.ask.rev !== workOf(board, id).revision || !live(board, read(board), id, g.ask.ep ?? epoch(board, id))) { edit(board, (s) => { delete s.gates[id].ask; }); throw new Error(`${id} has new work since the request; ask again if it is still needed.`); }
    if (!skippable(g)) {
      edit(board, (s) => { delete s.gates[id].ask; });
      throw new Error(findingsIn(g) ? `${id} has findings in, which a skip would drop: they go to the author first.` : `${id} used its two rounds, so there is nothing to ask you: the supervisor settles what still blocks it.`);
    }
    board.decision(`${allow ? "Skipped" : "Kept"}: ${needs(g)} of ${id}`, g.ask.why, "user");
    if (!allow) {
      edit(board, (s) => { const m = s.gates[id]; delete m.ask; (m.pend ??= []).push({ sub: "", to: "supervisor", ep: epochOf(s, id), text: gateNotice(id, [`The user refused to skip the ${needs(m)} of ${id}. It stays required. Wait for it, or cancel.`, skillLine(board, "unblock")].filter(Boolean).join(" ")) }); });
      return flush(hand, board, id);
    }
    const rev = g.ask.rev;
    const ep = g.ask.ep ?? epoch(board, id);
    const gone = edit(board, (s) => {
      const m = s.gates[id], l = [...new Set([...(m.cur ? [m.cur] : []), ...waiting(m).map((p) => p.sub)])], skippedSteps = needs(m);
      for (const sub of l) retire(board, s, sub, "skipped by the user");
      m.skipped = { at: new Date().toISOString(), rev: g.ask!.rev };
      delete m.ask; delete m.sent;
      m.cur = undefined;
      if (m.held) m.pend = [...(m.pend ?? []), { sub: "", to: "supervisor", rel: true, ep: epochOf(s, id), text: `${m.held}\nThe user skipped the ${skippedSteps}.${m.settled ? ` Besides, ${settledLine(m)}.` : ""}${m.notes?.length ? ` Notes, none blocking: ${m.notes.join(", ")}.` : ""}` }];
      m.held = undefined;
      return l;
    });
    await withdraw(hand, board, { subs: gone, sends: [] });
    if (live(board, read(board), id, ep) && rowOf(board, id)?.status.startsWith("in ")) board.close(id, "reported");
    await flush(hand, board, id);
  });
}

/** For the Team view, read only: one line per review or check of an open assignment, and the requests to skip that the user can still answer. */
export function gateView(board: Board): { lines: GateLine[]; skips: SkipRequest[] } {
  const s = read(board), lines: GateLine[] = [], skips: SkipRequest[] = [];
  const links = causeEntries(board);
  for (const [id, g] of Object.entries(s.gates)) {
    const r = rowOf(board, id);
    if (!r || ENDED.test(r.status)) continue;
    const skipped = skippedNow(board, id, g), found = !!g.found?.length;
    for (const kind of ["review", "check"] as const) {
      const seat = g[kind];
      if (!seat) continue;
      const mine = g.settled?.items.filter((i) => i.step === kind) ?? [];
      const notRun = kind === "review" ? !!g.settled?.unreviewed : !!g.settled && !g.stop && g.stage === "work" && checkDone(g) && !mine.length;
      // Side by side, each has its own answer.
      const open = waiting(g).length > 0, step = steps(g).find((p) => p.kind === kind);
      const waived = step?.waived || (g.stage === "passed" && g.waived?.includes(kind));
      const state = mine.length || notRun ? "settled" : skipped ? "skipped" : g.stage === "passed" || waived ? "passed"
        : open && step?.done ? (step.findings ? "findings" : "passed") : open ? "waiting"
        : kind === "review" && (g.stage === "check" || settledStep(g, "check")) ? "passed"
        : g.stage === "work" && found && (g.sent ? !!step?.findings : stepOf(g) === kind) ? (g.stop ? "decide" : "findings") : "waiting";
      let text: string | undefined = open && step?.findings ? `findings in ${step.findings}` : waived ? "not asked again: wording only" : undefined;
      // The step's last round counts: every round has a row of its own.
      const last = state !== "passed" || text ? undefined : board.rows().filter((x) => x.status.startsWith("closed: ") && (x.summary === `${kind} ${id}` || x.summary.startsWith(`${kind} ${id} at `))).at(-1);
      if (last?.status.startsWith("closed: passed, with notes")) text = "passed, with notes";
      if (state === "settled") text = notRun ? "not run on the latest work" : [...new Set(mine.map((i) => (i.as === "fixed" ? `settled in ${i.in}` : i.as === "backlog" ? "put in the backlog" : i.as === "risk" ? "accepted as a risk" : "rejected")))].join(", ");
      if (state === "decide") {
        const about = links.filter((e) => e.of === id && !isClosedStatus(rowOf(board, e.assignment)?.status ?? "done")).map((e) => e.assignment);
        text = `the supervisor decides${about.length ? `, ${[...new Set(about)].join(", ")} ${about.length === 1 ? "is" : "are"} open for it` : ""}`;
      }
      lines.push({ assignment: id, title: r.summary, kind, seat, commit: named(g.commit), state, ...(text ? { text } : {}) });
    }
    if (g.ask && g.ask.id && !skipped && skippable(g) && g.ask.rev === workOf(board, id).revision && live(board, s, id, g.ask.ep ?? epochOf(s, id))) skips.push({ assignment: id, title: r.summary, request: g.ask.id, why: g.ask.why, at: g.ask.at, needs: needs(g) });
  }
  return { lines, skips };
}

/** Gates that have waited longer than `limit` ms at one step without a verdict. Each is named once. */
export function stalled(board: Board, now: number, limit: number, forUser: (seat: string) => string | undefined = () => undefined): { id: string; text: string }[] {
  const s = read(board), found: { id: string; text: string }[] = [];
  for (const [id, g] of Object.entries(s.gates)) {
    if (g.stage === "passed" || g.skipped || g.stalled || g.stop || (g.settled && g.stage === "work") || now - g.at < limit) continue;
    const row = rowOf(board, id);
    if (!row || /^(done|closed|cancelled)/.test(row.status)) continue;
    g.stalled = true;
    const out = waiting(g), inAlready = untold(g);
    const alone = g.stage === "work" ? row.seat : g.stage === "review" ? g.review : g.check;
    const parts = out.length ? out.map((p) => ({ seat: p.seat, to: p.sub })) : [{ seat: alone!, to: g.stage === "work" ? id : g.cur ?? id }];
    const who = out.length ? out.map((p) => `${p.seat} (${p.kind})`).join(" and ") : `${alone} (${g.stage})`;
    const held = parts.flatMap((p) => { const what = forUser(p.seat); return what ? [`${p.seat} waits for the user's approval ${what}.`] : []; });
    const to = parts.find((p) => !forUser(p.seat))?.to;
    const reach = to && `Reach ${held.length ? "the other" : "it"}: assign follow_up ${to}${!held.length && skippable(g) ? ", or close with skip, which goes to the user" : ""}.`;
    found.push({ id, text: `${id} has waited ${Math.round((now - g.at) / 60_000)} minutes for ${who} without a result.${inAlready.length ? ` Findings already in: ${inAlready.join(", ")}.` : ""}${held.length ? ` ${held.join(" ")} Give other work to others; do not interrupt whoever waits for the user.` : ""}${reach ? ` ${reach}` : ""}` });
  }
  if (found.length) write(board, s);
  return found;
}

/** The parts of a report's text that can answer a finding. `ok`: says what became of it. `fixed`: true if it clearly says fixed, false if it says anything else, null if it says nothing. */
function answerParts(text: string) {
  // Any line that names the finding and says what became of it: "F1: fixed", "Fixed F1, F2", "F1-F3 done".
  const lines = text.split(/\n|;\s|\.\s/).map((l) => l.replace(/\bF(\d+)\s*(?:-|\u2013|\u2014|to)\s*F?(\d+)/gi, (m, a, b) => (Number(b) - Number(a) < 30 && Number(b) >= Number(a) ? Array.from({ length: Number(b) - Number(a) + 1 }, (_, i) => `F${Number(a) + i}`).join(" ") : m)));
  const POS = /(?<!\bnot\s+(?:yet\s+)?)(?<!n't\s+)(?<!\bnever\s+)(?<!\bstill\s+)\b(fixed|done|resolved|addressed|handled|solved|changed)\b(?!.*\b(?:still|open|unresolved|pending|outstanding|remains?)\b)|\b(disputed|accepted|declined|rejected|wontfix|not a bug|agree|disagree)\b/i;
  const WORD = /\b(open|unresolved|pending|outstanding|remains?|fixed|done|resolved|addressed|handled|solved|changed|disputed|accepted|declined|rejected|wontfix|not a bug|agree|disagree)\b/i;
  const OTHER = /\b(disputed|accepted|declined|rejected|wontfix|not a bug|agree|disagree|partly|partially|in part)\b/i;
  const NOT_YET = /\b(not|no|never|nothing|cannot|will|would|should|to be)\b|n't\b/i;
  const clear = (p: string) => { const m = POS.exec(p); return !!m && !OTHER.test(p) && !NOT_YET.test(p.slice(0, m.index)); };
  // Each status governs its own part of a clause ("F1 fixed, but F2 is not fixed"); a part without a status takes the one before it, else the one after.
  const near = <T>(st: (T | null)[], i: number) => st[i] ?? st.slice(0, i).reverse().find((x) => x !== null) ?? st.slice(i).find((x) => x !== null) ?? null;
  return lines.flatMap((l) => l.split(/\s(?:but|however|although|while)\s/i).map((c) => {
    const ps = c.split(","), st = ps.map((p) => (WORD.test(p) ? POS.test(p) : null)), sure = ps.map((p) => (WORD.test(p) || OTHER.test(p) ? clear(p) : null));
    // Only a part that is nothing but numbers borrows "fixed": "F2: won't fix" after "F1: fixed" does not.
    const bare = (p: string) => !/[\p{L}\p{N}]/u.test(p.replace(ID, "").replace(/\band\b/gi, ""));
    return ps.map((p, i) => ({ p, ok: near(st, i) ?? false, fixed: bare(p) ? near(sure, i) : sure[i] }));
  })).flat();
}
/** Finds the number or path `key` in a part. */
function mention(key: string) {
  const num = /F\d+$/.test(key) ? key.replace(/^.*-(?=F)/, "") : undefined; // "Fixed F1" answers <id>-F1
  return new RegExp(num ? `(?<![\\w])(?:[A-Z]+-\\d+-)?${num}(?![\\w])` : `(?<![\\w-])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);
}
/** The findings of `id` that a report now has to answer, with the file of each. */
function toAnswer(board: Board, id: string) {
  const g = gateOf(board, id);
  // An earlier file's finding that a report answered and no later review raised again stays answered.
  const full = (k: string) => (/^F\d+$/.test(k) ? `${id}-${k}` : k);
  const before = new Set((g?.unans ?? []).map(full));
  return (g?.found ?? []).flatMap((file) => entriesOf(board, file).map((e) => ({ key: e.id || file, file, note: e.note }))
    .filter((f) => latestOf(g!).has(file) || before.has(full(f.key))));
}

/** The earlier findings of `id` that the author's report `text` does not answer with a line "ID: fixed" or "ID: disputed". A findings file with no numbers F1, <id>-F1 is answered as "<path>: fixed". */
export function unanswered(board: Board, id: string, text: string): string[] {
  const parts = answerParts(text);
  return [...new Set(toAnswer(board, id).map((f) => f.key).filter((k) => !parts.some(({ p, ok }) => ok && mention(k).test(p))))];
}

export type Disputed = { key: string; file: string };
/** The blocking findings that the report `text` does not clearly answer as fixed: the member who raised one is asked again, however small the author calls the fix. */
export function notFixed(board: Board, id: string, text: string): Disputed[] {
  const parts = answerParts(text);
  return toAnswer(board, id).filter((f) => {
    const said = parts.filter(({ p }) => mention(f.key).test(p)).map((x) => x.fixed);
    return !f.note && (said.includes(false) || !said.includes(true));
  }).map(({ key, file }) => ({ key, file }));
}

/** What a reviewer handed in as `findings`, a path or text, as the findings file of this verdict. */
export function keepFindings(board: Board, sub: string, value: string): string {
  const file = findingsPath(board, value);
  return saveFindings(board, sub, file ? read2(board, file) : value, file);
}

/** A findings path as the seat wrote it, if it is an existing file inside .team/out. */
export function findingsPath(board: Board, value: string): string | undefined {
  const base = join(board.team, "out"), full = resolve(board.team, "..", value);
  const inside = full.startsWith(base + sep) && !relative(base, full).startsWith("..");
  return inside && existsSync(full) && statSync(full).isFile() ? relative(resolve(board.team, ".."), full) : undefined;
}

const ID = /\b(?:[A-Z]+-\d+-)?F\d+\b/g;
const key = (id: string) => id.replace(/^.*-(?=F)/, "");
const idsOf = (body: string) => [...new Set((body.match(ID) ?? []).map(key))];
const read2 = (board: Board, path: string) => { try { return readFileSync(resolve(board.team, "..", path), "utf8"); } catch { return ""; } };
/** The first line of a findings file Capsule wrote: a point per line, and below them, indented, what the reviewer wrote if that was not in this form. */
const STRUCTURED = "<!-- capsule: numbered points -->";
/** One entry of a findings file. `id`: its own number as written ("F3" or "<id>-F3"), "" without one. `text`: what it says, white space joined and nothing else changed. */
export type Entry = { id: string; num: string; text: string; note: boolean };
const STARTS = new RegExp(`^[\\s>#*+_\u2022-]*(?:\\d+[.)]\\s*)?[*_\`]*(${ID.source})`);
const ITEM = /^\s*(?:[-*+\u2022]|\d+[.)])(?:\s|$)/;
const HEADING = /^\s*#{1,6}(?:\s|$)/;
/** The one reading of a findings file; the gate, the settlement, the board and the author's answers all go by it. A line that starts with a number begins that
 * entry, and a list item begins its own. All other text that says something is an entry without a number; headings and blank lines are not. A note has its own number and starts with "NOTE:";
 * everything else blocks. A file with nothing to read is one entry that blocks. */
export function readEntries(body: string): Entry[] {
  const own = body.startsWith(STRUCTURED), found: { id: string; lines: string[]; section: boolean; note: boolean }[] = [];
  let cur: (typeof found)[number] | undefined, gap = false;
  for (const line of body.split("\n")) {
    if (line.trim() === STRUCTURED || (own && /^\s/.test(line))) continue;
    const m = STARTS.exec(line);
    if (m) {
      // What separates the number from the text is layout.
      const after = line.slice(m[0].length), rest = after.replace(/^[*_`]*\s*(?:[:\u2014\u2013.)]|-(?=\s))?(?:[*_`]+(?=\s|$))?\s*/, "");
      found.push((cur = { id: m[1], lines: [rest], section: HEADING.test(line), note: /^[*_`]*:\s*[*_`]*NOTE[*_`]*:/.test(after) }));
      gap = false;
    } else if (!line.trim()) gap = true;
    else if (HEADING.test(line)) cur = undefined;
    else {
      // A numbered entry goes on only in indented lines, so that no other text passes or is lost as part of it. A blocking numbered heading has its whole section.
      const item = ITEM.test(line), goesOn = !item && cur && !own && (!cur.id ? !gap : /^\s/.test(line) || (cur.section && !cur.note));
      if (goesOn) cur!.lines.push(line);
      else if (/[\p{L}\p{N}]/u.test(line) && !NO_FINDINGS.test(line.replace(ITEM, "").trim())) { found.push((cur = { id: "", lines: [line], section: false, note: false })); gap = false; }
      else if (item) cur = undefined;
    }
  }
  if (!found.length) return [{ id: "", num: "", text: "", note: false }];
  return found.map((e) => ({ id: e.id, num: e.id && key(e.id), text: e.lines.join(" ").replace(/\s+/g, " ").trim(), note: e.note }));
}
const entriesOf = (board: Board, path: string) => readEntries(read2(board, path));
export const blocking = (board: Board, path: string): boolean => entriesOf(board, path).some((e) => !e.note);
/** Whether what a reviewer handed in blocks although it also said must_fix "none": a phrase such as "Verdict: pass." without a number does not. */
export const blocksDespiteNone = (board: Board, value: string): boolean => {
  const path = findingsPath(board, value);
  return (path ? entriesOf(board, path) : readEntries(value)).some((e) => !e.note && !(!e.id && PASS.test(e.text)));
};
/** Whether a follow-up names one of the open findings, by number or by path. */
function names(board: Board, found: string[], text: string): boolean {
  const mine = idsOf(text);
  return found.some((p) => text.includes(p) || entriesOf(board, p).some((e) => mine.includes(e.num)));
}

const NOTHING = "none|nothing(?: to fix)?|no|n\\/?a|pass(?:es|ed)?|ok|no findings?|no (?:changes|fixes)(?: (?:needed|required))?|no (?:issues|problems)(?: found)?|looks? good|all good|lgtm";
/** Only if the whole text is such a phrase (or phrases joined by punctuation, never by plain spaces); anything more is a finding. */
export const NO_FINDINGS = new RegExp(`^\\W*(?:${NOTHING})(?:\\s*[,;.:\\u2013\\u2014-]+\\s*(?:${NOTHING}))*\\W*$`, "i");
const PASSING = `(?:${NOTHING}|approved?|accepted|ready to (?:merge|ship)|no (?:blocking|must[- ]fix) (?:findings?|issues?|problems?)(?: found)?|no blockers)`;
/** A verdict that says pass, with or without a label. */
const PASS = new RegExp(`^\\W*(?:(?:(?:overall|final)\\s+)?(?:verdict|result|decision|recommendation|overall|status|outcome)\\W*[:\\u2013\\u2014-]\\W*)?${PASSING}(?:\\s*[,;.:\\u2013\\u2014-]+\\s*${PASSING})*\\W*$`, "i");
/** Plain text into points: one per line, or per bullet or number when there are any (then a line without one continues the point before it). */
const points = (v: string | string[] | undefined): string[] => rawPoints(v).map(oneLine);
/** `points` with the line breaks kept, which `SHOWN` reads. A line that begins "Shown:" belongs to the point before it, and so do the lines indented under it. */
const rawPoints = (v: string | string[] | undefined): string[] => {
  const given = (typeof v === "string" ? v.split("\n") : v ?? []).filter((l) => l.trim()), mark = /^(?:[-*\u2022]|\d+[.)])\s+/;
  const lines = given.map((l) => l.trim());
  const out: string[] = [];
  let under: number | undefined; // the indent of the "Shown:" line whose block is open
  for (const [i, l] of lines.entries()) {
    const bare = l.replace(mark, ""), indent = given[i]!.search(/\S/);
    const block = under !== undefined && indent > under && !mark.test(l);
    const evidence = /^[*_]*shown[*_]*\s*:/i.test(bare);
    if (out.length && (block || evidence || (!mark.test(l) && lines.some((x) => mark.test(x))))) out[out.length - 1] += `\n${bare}`;
    else out.push(bare);
    if (!block) under = evidence || /shown[*_]*\s*:[*_]*$/i.test(bare) ? indent : undefined;
  }
  return out.filter((p) => !NO_FINDINGS.test(oneLine(p)));
};
/** How a reviewer may give a point of must_fix. */
export type Must = string | (string | { point: string; shown?: string; look_again?: boolean })[];
export const NOT_SHOWN = "(not shown)";
const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();
/** `inText`: the evidence is part of the point's own text ("Shown: ..."), which stays whole. */
export type Point = { text: string; shown?: string; inText?: true; again?: true };
export const evidenced = (p: Point) => !!(p.shown || p.inText);
/** "Shown:" at the start of a sentence, a line or a bracket, or after a dash or comma; "is not shown: ..." is none. */
const SHOWN = /(?:^|[.;:!?\u3002\uff1a\uff1b]\s*|\n\s*|\s-+\s*|[\u2014\u2013|(\[,]\s*)[*_]*shown[*_]*\s*:[*_\s]*[^\s*_)\]]/i;
const plain = (text: string): Point => ({ text: oneLine(text), ...(SHOWN.test(text) ? { inText: true as const } : {}) });
/** A list or one point handed in as JSON text; undefined if it is none, and then it is read as text, so nothing is lost. */
function fromJson(text: string): Exclude<Must, string> | undefined {
  if (!/^\s*[[{]/.test(text)) return;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  const list: unknown[] = Array.isArray(value) ? value : [value];
  const point = (x: unknown) => typeof x === "string" || (!!x && typeof x === "object" && typeof (x as { point?: unknown }).point === "string" && !!(x as { point: string }).point.trim());
  if (!list.length || !list.every(point)) return;
  type Given = { point: string; shown?: unknown; look_again?: unknown };
  return (list as (string | Given)[]).map((x) => (typeof x === "string" ? x
    : { point: x.point, shown: [x.shown].flat().filter((s) => typeof s === "string").join("; "), look_again: x.look_again === true }));
}
/** The points of must_fix in the order given. Only whether something is shown is looked at, never what. */
export function mustPoints(v: Must | undefined): Point[] {
  if (typeof v === "string") {
    const json = fromJson(v);
    return json ? mustPoints(json) : rawPoints(v).map(plain);
  }
  const list = (v ?? []).flatMap((x) => (typeof x === "string" ? fromJson(x) ?? [x] : [x]));
  if (list.every((x) => typeof x === "string")) return rawPoints(list as string[]).map(plain);
  return list.flatMap((x) => {
    if (typeof x === "string") return rawPoints([x]).map(plain);
    const { text, inText } = plain(x.point), shown = oneLine(x.shown ?? "");
    return !text || NO_FINDINGS.test(text) ? [] : [{ text, ...(shown ? { shown } : inText ? { inText } : {}), ...(x.look_again ? { again: true as const } : {}) }];
  });
}
/** The numbered findings file for what a reviewer gave as must_fix and notes; only shown must_fix points block (notes are written "ID: NOTE: ..."). None if all are empty. */
export function saveMustFix(board: Board, sub: string, mustFix: Must | undefined, notes: string | string[] | undefined, more: string[] = [], moreNotes: string[] = []): { path: string; must: number; notes: number; unshown: number } | undefined {
  const of = subOf(board, sub)?.of ?? sub, given = mustPoints(mustFix), gap = given.filter((p) => !evidenced(p));
  const must: Point[] = [...given.filter(evidenced), ...more.map((text) => ({ text }))];
  const note = [...points(notes), ...gap.map((p) => `${NOT_SHOWN} ${p.text}`), ...moreNotes];
  if (!must.length && !note.length) return undefined;
  const from = lastNumber(board, of);
  // The indented lines are not part of the point: an answer and a settlement go by the point alone.
  const text = [...must.map((p, i) => `${of}-F${from + i + 1}: ${/^[*_`]*NOTE\b/i.test(p.text) ? "Must fix: " : ""}${p.text}${p.shown ? `\n    Shown: ${p.shown}` : ""}${p.again ? "\n    (look again)" : ""}`),
    ...note.map((p, i) => `${of}-F${from + must.length + i + 1}: NOTE: ${p}`)].join("\n");
  return { path: saveFindings(board, sub, `${STRUCTURED}\n${text}`), must: must.length, notes: note.length, unshown: gap.length };
}

/** Numbers go on from the earlier findings of this work, so that an answer "F2: fixed" names one finding. */
const lastNumber = (board: Board, of: string) => {
  const g = gateOf(board, of);
  const files = [...(g?.found ?? []), ...(g ? steps(g).flatMap((p) => p.saved ?? []) : []), ...(g?.review && g.check ? [...(g.notes ?? []), ...unsaved(board, of)] : [])];
  return Math.max(0, ...files.flatMap((f) => entriesOf(board, f).flatMap((e) => numbersIn(`${e.id} ${e.text}`))));
};
/** The findings files written since review and check were last sent. A verdict may not have recorded them yet, and their numbers are taken all the same. */
const written = new Map<string, string[]>();
function unsaved(board: Board, of: string): string[] {
  const key = `${board.team}\n${of}`;
  return written.get(key) ?? written.set(key, []).get(key)!;
}
/** Review and check read the same commit and cannot see each other's numbers: a new point under a number the other one just took, apart from the earlier findings it may name, gets the next free one. */
function apart(board: Board, of: string, sub: string, text: string): string {
  const g = gateOf(board, of);
  if (!g?.review || !g.check) return text;
  // What the other said in the round that runs is not yet an earlier finding, although it is recorded.
  const theirs = g.sent && !g.sent.told ? steps(g).flatMap((p) => (p.sub !== sub && p.saved ? p.saved : [])) : [];
  const numbers = (files: string[], blocking = false) => files.flatMap((f) => entriesOf(board, f).flatMap((e) => (e.num && !(blocking && e.note) ? [e.num] : [])));
  // Only an earlier finding is named again under its number; a number that only a note had is taken.
  const earlier = new Set(numbers((g.found ?? []).filter((f) => !theirs.includes(f)), true));
  const taken = new Set(numbers([...(g.found ?? []), ...(g.notes ?? []), ...theirs, ...unsaved(board, of)]).filter((n) => !earlier.has(n)));
  let next = Math.max(lastNumber(board, of), ...numbersIn(text));
  const renamed = new Map<string, string>();
  return text.split("\n").map((line) => {
    const id = STARTS.exec(line)?.[1];
    if (!id || !taken.has(key(id))) return line;
    if (!renamed.has(key(id))) renamed.set(key(id), `${of}-F${++next}`);
    return line.replace(id, renamed.get(key(id))!);
  }).join("\n");
}
const numbersIn = (text: string) => idsOf(text).map((n) => Number(n.slice(1)));
/** A name of Capsule's own, one per verdict. */
const OWN = /^\.team\/out\/[^/]+-(?:review|check)-[^/]+-text\d+\.md$/;

/** What a reviewer gave, as text or in a file of its own (`source`), kept as a findings file of this verdict. The gate only ever reads these: a name the reviewer
 * chose can be used again, and text without a number gets one, so that every finding can be named. */
export function saveFindings(board: Board, sub: string, text: string, source?: string): string {
  const v = subOf(board, sub), of = v?.of ?? sub, must = (p: string) => (/^[*_`]*NOTE\b/i.test(p) ? "Must fix: " : "");
  const below = (points: string[]) => `${STRUCTURED}\n${points.join("\n")}\n\n${text.replace(/^/gm, "    ")}`;
  if (!text.match(ID)) {
    const first = text.replace(/\s+/g, " ").trim();
    text = below([`${of}-F${lastNumber(board, of) + 1}: ${source ? `See ${source}: ` : must(first)}${first.length > 100 ? `${first.slice(0, 99)}…` : first}`]);
  } else {
    text = apart(board, of, sub, text);
    const entries = readEntries(text);
    let n = Math.max(lastNumber(board, of), ...numbersIn(text));
    if (entries.some((e) => !e.id)) text = below(entries.map((e) => `${e.id || `${of}-F${++n}`}: ${e.note ? "" : must(e.text)}${e.text}`));
  }
  const leak = leaks(text)[0];
  if (leak) throw new Error(`The findings look like they contain a secret (${leak[0]}). Remove it and report again.`);
  for (let n = 1; ; n++) {
    const path = `.team/out/${of}-${v?.kind ?? "review"}-${v?.seat ?? "seat"}-text${n}.md`;
    if (existsSync(resolve(board.team, "..", path))) continue;
    mkdirSync(join(board.team, "out"), { recursive: true });
    mayWrite();
    writeFileSync(resolve(board.team, "..", path), `${text.trim()}\n`);
    unsaved(board, of).push(path);
    if (gateOf(board, of)?.sent?.steps[sub]) edit(board, (s) => { const step = s.gates[of]?.sent?.steps[sub]; if (step) step.saved = path; });
    return path;
  }
}
