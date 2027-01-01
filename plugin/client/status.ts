// What a member is doing and who it waits for, in words, from what the roster knows. Also when the screen asks for it.
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { copyLabel, isWaiting, shownName, type Assignment, type Exchange, type Member, type Roster } from "../shared/team.ts";
import { assignmentState, toneOf, type State, type Tone } from "./states.ts";

export type Doing = { icon: string; state: State; tone: Tone; text: string; note?: string; /** 0 needs somebody, 1 has work, 2 has none. */ rank: 0 | 1 | 2 };
// Not by replacing the last comma: a copy's label has one of its own.
const and = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** A question between members, in words. Amber while somebody has still to answer it; it never needs the user. */
export function questionState(state: Exchange["state"]): { text: string; tone: Tone } {
  const text = state === "supervisor" ? "with the supervisor" : state;
  return { text, tone: state === "waiting" || state === "supervisor" ? toneOf("waiting") : "muted" };
}

/** The one line for all that was asked for an assignment. With several, the state is that of the one furthest from an answer. */
export function questionLine(list: readonly Exchange[], members: readonly Pick<Member, "name" | "copy">[] = []): { who: string; state: string; tone: Tone } {
  const first = (["waiting", "supervisor", "answered", "withdrawn"] as const).find((s) => list.some((q) => q.state === s))!;
  const { text, tone } = questionState(first), count = list.filter((q) => q.state === first).length;
  const names = (of: (q: Exchange) => string) => and([...new Set(list.map((q) => shownName(of(q), members)))]);
  const who = `${names((q) => q.from)} asked ${names((q) => q.to)}`;
  return list.length === 1 ? { who, state: text, tone } : { who: `${who}, ${list.length} questions`, state: count === list.length ? text : `${count} ${text}`, tone };
}

/** Who did a finished assignment, as people call it. A clone that is gone is named by what was kept of it. */
export const finishedBy = (a: Pick<Assignment, "seat" | "clone">, members: readonly Pick<Member, "name" | "copy">[]) => (a.clone ? copyLabel(a.seat, a.clone.of) : shownName(a.seat, members));

/** One card at a time: an approval, a skipped push, a trigger or a change of members asks him first, and the question after it. */
export const questionCard = (roster: Pick<Roster, "requests"> & Partial<Pick<Roster, "skips" | "asks" | "staffCard" | "question" | "members">>) => (roster.requests.length || roster.skips?.length || roster.asks?.length || roster.staffCard || roster.members?.some((m) => m.permissions?.ask && m.status !== "inactive") ? undefined : roster.question);

/** How often the roster is asked for. `needsUser`, from the list of teams, counts what waits for the user; a change in it is asked about at once. */
export const rosterEvery = (roster: Pick<Roster, "members"> | null | undefined, needsUser = 0) =>
  !roster || needsUser || roster.members.some((m) => m.status === "working" || m.status === "starting" || m.status === "compacting") ? 5_000 : 10_000;

/** When the roster and the teams are read again after an action of the user, in ms. */
export const AGAIN = [300, 700, 1_200, 2_500];

/**
 * Call when an action returns, whether it worked or not. Paseo may not have taken it in yet (an answered request stays
 * listed until Paseo says it is closed), so one read can still show the old state.
 */
export function readAgain(queries: QueryClient, ...also: QueryKey[]) {
  const lasting = [["capsule-roster"], ["capsule-teams"]];
  // A read that is still on its way is kept: to start over each time would show a slow one never.
  for (const ms of AGAIN) setTimeout(() => { for (const queryKey of lasting) void queries.invalidateQueries({ queryKey }, { cancelRefetch: false }); }, ms);
  return Promise.all([...lasting, ...also].map((queryKey) => queries.invalidateQueries({ queryKey })));
}

/** How long a press on a card does nothing after another one, or after the cards have moved. */
export const HOLD = 700;

/**
 * Keeps a second press from answering something else: the card that takes the place of an answered one would take it
 * under the same finger. `cards` is what stands there, in order.
 */
export function pressGate(now = Date.now) {
  let shown: string | undefined, held = 0;
  return {
    show(cards: string[]) {
      const next = JSON.stringify(cards);
      if (shown !== undefined && shown !== next) held = now() + HOLD;
      shown = next;
    },
    press(act: () => void) {
      if (now() < held) return;
      held = now() + HOLD;
      act();
    },
  };
}

/** Over a first message still typed here: whether it arrived is not known, so neither is claimed. */
export const DRAFT_LABEL = "Your draft";
export const draftLine = (name: string) => `Look in ${name}'s chat before you send this: it may have arrived.`;

export function doing(m: Member, roster: Pick<Roster, "open" | "requests"> & Partial<Pick<Roster, "members" | "question">>): Doing {
  const now = pick(m, roster);
  return { ...now, tone: toneOf(now.state) };
}

function pick(m: Member, { open, requests, members, question }: Parameters<typeof doing>[1]): Omit<Doing, "tone"> {
  const work = open.filter((r) => r.seat === m.name && !isWaiting(r.status));
  const rank = work.length ? 1 : 2;
  if (m.status === "inactive") return { icon: "CircleMinus", state: "idle", text: "inactive", rank: 2 };
  if (requests.some((r) => r.agentId === m.agentId)) return { icon: "Hand", state: "needs", text: "waits for you", rank: 0 };
  // A closed chat takes no model: what releases it is a reload, which the server's text says.
  const release = /session is closed|paseo agent reload|Paseo's picker/i.test(m.held ?? "") ? "" : " To release them now, open its chat and pick a model.";
  if (m.held) return { icon: "CirclePause", state: "needs", text: "on hold", note: `Its messages are on hold: ${m.held} Capsule keeps trying.${release}`, rank: 0 };
  if (m.status === "error") return { icon: "OctagonAlert", state: "failed", text: "error", rank: 0 };
  const passedOn = !!question?.members.includes(m.name);
  const asks = work.find((r) => /^(needs input|blocked|error)/.test(r.status));
  // What the user was asked about says more than that the member sent no report.
  const silent = m.trouble.every((t) => t.kind === "silent") && !m.deactivating && !["compacting", "working", "starting", "archived"].includes(m.status);
  if (passedOn && silent) return { icon: "CircleQuestionMark", state: asks ? assignmentState(asks.status) : "waiting", text: asks ? `${asks.status}, waits for your answer` : "waits for your answer", rank: 0 };
  if (m.trouble.length) return { icon: m.trouble[0].kind === "silent" ? "MessageCircleOff" : "Hourglass", state: "waiting", text: [...new Set(m.trouble.map((t) => t.kind))].join(", "), note: m.trouble.map((t) => t.text).join(" "), rank: 0 };
  if (m.deactivating) return { icon: "CirclePause", state: "waiting", text: "deactivating", note: `It gets nothing new. Waiting for: ${m.deactivating}.`, rank };
  if (m.status === "compacting") return { icon: "Shrink", state: "routine", text: "compacting, messages wait", rank };
  if (m.status === "working" || m.status === "starting") return { icon: "LoaderCircle", state: "working", text: m.status, rank: 1 };
  if (m.budgetWaits && !asks && !passedOn) return { icon: "CirclePause", state: "idle", text: "work waits for the budget", rank: 1 };
  if (m.status === "archived") return { icon: "CircleDashed", state: "idle", text: "archived", rank };
  if (m.role === "supervisor" && question) return { icon: "Hand", state: "needs", text: "waits for you", rank: 0 };
  if (asks) return { icon: "CircleQuestionMark", state: assignmentState(asks.status), text: `${asks.status}, waits for ${passedOn ? "your answer" : "the supervisor"}`, rank: 0 };
  if (passedOn) return { icon: "CircleQuestionMark", state: "waiting", text: "waits for your answer", rank: 0 };
  if (work.some((r) => r.status === "reported")) return { icon: "CircleCheck", state: "done", text: m.checkWaits ? "reported, the check waits for the budget" : "reported, the supervisor checks it", rank: 1 };
  const unanswered = open.flatMap((r) => r.questions ?? []).filter((q) => q.from === m.name && (q.state === "waiting" || q.state === "supervisor"));
  if (unanswered.length) return { icon: "CirclePause", state: "idle", text: `waits for ${and([...new Set(unanswered.map((q) => (q.state === "waiting" ? shownName(q.to, members) : "the supervisor")))])}`, rank: 1 };
  const awaited = m.role === "supervisor" ? [...new Set(open.filter((r) => r.status === "open" && r.type !== "fyi").map((r) => r.seat))] : [];
  if (awaited.length) return { icon: "CirclePause", state: "idle", text: `waits for ${and(awaited.map((n) => shownName(n, members)))}`, rank: 1 };
  if (m.status === "not started") return { icon: "CircleDashed", state: "idle", text: m.kind === "product" && !m.copy ? "starts when you write to it" : "starts with its first assignment", rank };
  return { icon: m.status === "resting" ? "Moon" : "CircleDashed", state: "idle", text: "idle", rank };
}
