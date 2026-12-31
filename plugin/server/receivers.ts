// Who gets a trigger's events in place of the supervisor, and how such a member finishes them. A receiver is a member that
// may bring in work: without that it could not finish a real problem.
import type { PaseoApi } from "@getpaseo/client";
import { resolve } from "node:path";
import { chosen } from "./permissions.ts";
import type { Board } from "./core/board.ts";
import { hasStore, readSettings, readStore, writeStore } from "./event-store.ts";
import { isOpen, line, RULES, type Event, type Store, type Told } from "./events.ts";
import { offDuty } from "./staff.ts";
import { hasRun } from "./switched.ts";
import { agentOf, sightOf } from "./team.ts";

const KINDS = ["product", "operator"] as const;

/** What a trigger stores for `to` as the supervisor wrote it; undefined is the supervisor. Throws for one there is not. */
export function storedReceiver(board: Board, given: string): string | undefined {
  const name = given.trim();
  if (!name || name === "supervisor") return;
  if (board.members().some((s) => s.name === name)) return name;
  if ((KINDS as readonly string[]).includes(name)) return `kind:${name}`;
  throw new Error(`There is no member ${name}. to: a member, product, operator or supervisor.`);
}

/** The member it means today: a kind is its active member, the first in the team's order. Clones never receive. */
export function receiverOf(board: Board, to: string | undefined): { name?: string; none?: string } {
  if (!to) return {};
  const kind = /^kind:(.+)$/.exec(to)?.[1];
  if (!kind) return { name: to };
  const found = board.members().find((s) => s.kind === kind && !offDuty(s));
  return found ? { name: found.name } : { none: `no active ${kind} member` };
}

/** Why this member cannot receive, as far as the team's files say. */
export function notReceiver(board: Board, name: string): string | undefined {
  const seat = board.members().find((s) => s.name === name);
  if (!seat) return `${name} is not in the team any more`;
  const off = offDuty(seat);
  if (off) return `${name} is ${off}`;
  if (seat.brings_work !== true) return `${name} may not bring in work`;
}

/** How a trigger's receiver reads on the screens and in the tool: "ops", or "operator (ops)". */
export function receiverLine(board: Board | undefined, to: string): string {
  const kind = /^kind:(.+)$/.exec(to)?.[1];
  const name = board && receiverOf(board, to).name;
  return kind ? `${kind}${name ? ` (${name})` : ""}` : to;
}

/** Why the events of a trigger with this receiver go to the supervisor now; undefined if the receiver gets them. */
export function goesToSupervisor(board: Board, to: string): string | undefined {
  const r = receiverOf(board, to);
  return r.name ? notReceiver(board, r.name) : r.none;
}

/** Whether text of an event can be anywhere in the team. Where not, no chat need be read for it. */
export const hearsEvents = (root: string) => hasStore(root) || !!readSettings(root)?.triggers.length;

/** Whether events reach this member: its turns are then watched for what started them. */
export function receives(root: string, board: Board, name: string): boolean {
  if (!readSettings(root) && !hasStore(root)) return false;
  const store = readStore(root);
  return !!store.handed?.[name] || store.events.some((e) => e.holder === name && isOpen(e)) || !!readSettings(root)?.triggers.some((t) => t.to && receiverOf(board, t.to).name === name);
}

/** A member whose calls Capsule does not all see gets no events: what it does with a stranger's text could not be stopped. */
const UNSEEN = { auto: "Auto Accept is on", "no-rules": "its chat runs without Capsule's rules", untested: "Capsule has not seen that its model asks before each change", mode: "you picked a mode of its provider for it, in which Capsule's rules do not hold", switched: "its chat is in a mode in which Capsule does not see what it does", unknown: "its chat reports no mode, so Capsule cannot tell whether its rules hold" };

/** `no`: the supervisor gets them. `passing`: it may be over soon. `later`: it can get them shortly, so they wait. */
export type Reach = { agent: string } | { no: string; passing?: boolean } | { later: true };

export async function reach(paseo: PaseoApi, board: Board, name: string, { halted, chatDue }: { halted(agentId: string): boolean; chatDue(agentId: string): boolean }): Promise<Reach> {
  const no = notReceiver(board, name);
  if (no) return { no };
  const agentId = board.local().seats?.[name];
  // One that never had a chat gets one with its first events, as with its first assignment.
  if (!agentId) {
    const model = board.members().find((s) => s.name === name)!.model;
    if (!model) return { no: `${name} has no chat and no model to start one with` };
    const unseen = chosen(resolve(board.team, ".."), name, model.split("/")[0]) ? "mode" : sightOf(model.split("/")[0], undefined);
    return unseen ? { no: `${name} gets no events: ${UNSEEN[unseen]}` } : { agent: "" };
  }
  const agent = await agentOf(paseo, agentId);
  if (!agent || agent.archivedAt) return { no: `the chat of ${name} is archived or gone` };
  // Also before its chat is switched: it may be by the time the events arrive.
  let unseen = chosen(resolve(board.team, ".."), name, agent.provider) ? "mode" : sightOf(agent.provider, agent);
  // A chat that is just starting reports no mode yet: it counts only if it still has none after a turn of this session.
  if (unseen === "unknown" && !hasRun(board, agentId, agent.persistence?.sessionId ?? agentId)) unseen = undefined;
  if (unseen) return { no: `${name} gets no events: ${UNSEEN[unseen]}` };
  if (agent.status === "error") return { no: `the chat of ${name} failed`, passing: true };
  if (halted(agentId)) return { no: `the user stopped ${name}`, passing: true };
  const queue = await paseo.agents.ref(agentId).queue.list();
  if (queueHeld(queue)) return { no: `the queue of ${name} is held`, passing: true };
  // Its chat has no tool to finish an event with until it is reopened.
  return chatDue(agentId) ? { later: true } : { agent: agentId };
}

/** Whether an event goes on waiting for a chat that is about to be reopened, and not to the supervisor. */
export const waitsForChat = (urgent: boolean, since: number, now: number) => !urgent && now - since < 3_600_000;

/**
 * Written with the transfer itself, so that neither a failed look nor a stop of the plugin forgets a copy.
 * The texts are kept here: the list of what was told drops them once their events are closed.
 * `seat`: the member's chat now, for a message that does not say which chat got it.
 */
export function toRecall(store: Store, name: string, seat: string | undefined, { why, events }: { why: string; events: number[] }) {
  const under = store.handed?.[name];
  const sent: Told[] = [...(store.messages?.[name] ?? []), ...(under ? [{ text: under.text, events: under.told.map(([n]) => n), agent: under.agent, at: under.at }] : [])];
  for (const m of sent) {
    const agent = m.agent || seat;
    if (!agent || !m.events.some((n) => events.includes(n)) || store.recalls?.some((c) => c.agent === agent && c.text === m.text)) continue;
    (store.recalls ??= []).push({ agent, name, text: m.text, at: m.at ?? 0, events: m.events, why });
  }
}

/** Paseo holds its queue, or one message in it: nothing new reaches the chat. */
export const queueHeld = (queue: { held?: boolean; items: readonly { held?: boolean }[] }) => !!queue.held || queue.items.some((i) => i.held);

export function toSupervisor(e: Event, name: string, why: string) {
  e.tell = { why: e.tell?.why ?? "reopened", since: e.at, to: "supervisor", note: [e.tell?.note, `was with ${name}: ${why}`].filter(Boolean).join("; ") };
  delete e.holder; delete e.heldAt; delete e.reminded;
  e.rev++;
}

/** A look that comes this much late means that the computer slept, or Capsule did not run. */
const SLEPT = 10 * 60_000;

/**
 * Events that a member was told and cannot finish come back to the supervisor: at once where that will not change by itself,
 * after a while where it may, an hour after a reminder that did nothing, and after a day in any case. `atWork`: the members
 * that are in a turn or about to be. `left`: the members that lost some, and why.
 */
export function takeBack(store: Store, reached: ReadonlyMap<string, Reach>, urgent: (e: Event) => boolean, seats: Readonly<Record<string, string>>, full: (name: string, agent: string) => boolean, now: number, atWork: (name: string) => boolean = () => false): { changed: boolean; left: Map<string, { why: string; events: number[] }> } {
  const left = new Map<string, { why: string; events: number[] }>();
  const held = store.events.filter((e) => isOpen(e) && !e.member && !!e.holder && e.status !== "working");
  let changed = false;
  // While a computer sleeps nobody works: what counts from then moves on by the length of the gap.
  const gap = store.looked === undefined || now - store.looked <= SLEPT ? 0 : now - store.looked;
  if (held.length && (store.looked === undefined || now - store.looked > 5 * 60_000)) {
    if (gap) for (const e of held) {
      if (e.heldAt !== undefined) e.heldAt = Math.min(now, e.heldAt + gap);
      if (e.reminded !== undefined) e.reminded = Math.min(now, e.reminded + gap);
    }
    store.looked = now;
    changed = true;
  } else if (!held.length && store.looked !== undefined) {
    delete store.looked;
    changed = true;
  }
  for (const name of Object.keys(store.away ?? {})) {
    const r = reached.get(name);
    if (r && "no" in r && r.passing) continue;
    delete store.away![name];
    changed = true;
  }
  for (const e of held) {
    const name = e.holder!, r = reached.get(name);
    let why: string | undefined;
    if (r && "no" in r) {
      if (r.passing && !urgent(e)) {
        const since = ((store.away ??= {})[name] ??= now);
        if (since === now) changed = true;
        if (now - since >= RULES.away) why = r.no;
      } else why = r.no;
    } else {
      // What it still has to hear cannot reach a full chat; what it heard, a chat that replaced that one does not know.
      const chat = seats[name];
      if (e.tell && chat && full(name, chat)) why = `earlier messages to ${name} could not be taken back`;
      else if (!e.tell && e.chat && e.chat !== chat) why = `the chat of ${name} was replaced since it was told`;
    }
    if (!why && e.reminded !== undefined && now - e.reminded >= RULES.reminded && !atWork(name)) why = `${name} did not finish it after a reminder`;
    if (!why && now - (e.heldAt ?? now) >= RULES.day) why = `${name} did not finish it in a day`;
    if (!why) continue;
    toSupervisor(e, name, why);
    left.set(name, { why, events: [...(left.get(name)?.events ?? []), e.n] });
    changed = true;
  }
  return { changed, left };
}

/** The open event that was told to this member, for it to finish. Throws if it is not its own. */
export function held(store: Store, member: string, id: string): Event {
  const n = Number(/^E-(\d+)$/i.exec(id.trim())?.[1]);
  const e = store.events.find((x) => x.n === n);
  if (!e || !isOpen(e)) throw new Error(`There is no open event ${id.trim()}.`);
  if (e.member) throw new Error(e.member === member ? `E-${n} is your request: change it or take it back with id.` : `E-${n} is not yours.`);
  if (e.status === "working") throw new Error(`E-${n} is not yours to finish: ${e.assignment} works on it.`);
  // A message may have reached the member before Capsule has recorded it.
  if (e.holder !== member && !store.handed?.[member]?.told.some(([told]) => told === n)) throw new Error(`E-${n} is not yours: ${e.holder ? `${e.holder} has it` : "your supervisor has it"}.`);
  return e;
}

export type Finish = { event: string; outcome: "false_alarm" | "dealt_with"; why?: string; answered?: string };

/** A receiver closes an event that needs no work. */
/** Everything a close needs, in one sentence: a small model that hears of one missing field at a time goes round in circles. */
export const toClose = (n?: number, reporter?: string) => `${n === undefined ? "event (its E-n)" : `event "E-${n}"`}, outcome (false_alarm or dealt_with), why (what you looked at and saw)${
  reporter ? `, answered (the reply to ${reporter}, or why none)` : n === undefined ? ", answered (for a reported one: the reply, or why none)" : ""}`;

export function finishEvent(root: string, member: string, a: Finish): string {
  const store = readStore(root), e = held(store, member, a.event);
  const why = line(a.why ?? "", 300);
  const answered = a.answered?.trim() ? line(a.answered, 300) : undefined;
  if (!why || (e.reporter && !answered)) throw new Error(`Nothing was closed. Give all of these in one call: ${toClose(e.n, e.reporter)}.`);
  e.by = member;
  if (answered) e.answered = answered;
  if (a.outcome === "false_alarm") {
    e.status = "dropped";
    e.why = `false alarm (${member}): ${why}`;
    e.ended = "false_alarm";
    e.falses = (e.falses ?? 0) + 1;
  } else {
    e.status = "done";
    e.note = why;
    e.ended = "handled";
  }
  delete e.tell; delete e.holder; delete e.heldAt; delete e.reminded;
  e.rev++;
  writeStore(root, store);
  return `E-${e.n} is closed. Your supervisor gets no message; it sees it in the list.`;
}
