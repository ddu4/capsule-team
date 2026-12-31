// Cutting into a member's turn. It is done with a message that interrupts: stopping the turn in Paseo would hold the member's whole queue, the user's messages too.
import type { PaseoApi } from "@getpaseo/client";
import type { Compactor } from "./compaction.ts";
import { NOT_THE_USER } from "./instructions.ts";
import { readPage } from "./timeline.ts";

/** What a member whose step was interrupted has to know. */
export const CUT = "The step you were in may have run in part: look at what is already done before you repeat anything, above all something that acts outside (a push, a deploy, a message).";
/** An interrupt takes the place of any turn, also one that a person's message has just started. */
const UNANSWERED = "A message of the user that you have not answered still counts.";

export const followUpCut = (others: readonly string[]) => `Capsule cut into your running turn to give you this. ${CUT} ${UNANSWERED}${others.length ? ` Also still open: ${others.join(", ")}.` : ""}`;

export const cancelNotice = (seat: string, id: string, what: string, others: readonly string[]) => `[notice: ${id}] [capsule → ${seat}] The supervisor cancelled ${what}. Stop working on it and send no report for it; leave your changes as they are. ${CUT} ${UNANSWERED} `
  + (others.length ? `Still open: ${others.join(", ")}. Go on with that.` : "You have nothing else open: end your turn.");

/** A message of Capsule that is about this assignment alone, also one that joins several. Never one that a person wrote. */
export const onlyAbout = (id: string) => (text: string) => new RegExp(`^(\\[type: [\\w-]+\\] \\[assignment: ${id} r\\d+\\]|\\[(reminder|notice): ${id}\\] )`).test(text)
  && [...text.matchAll(/\n\n---\n\n\[(?:type: [\w-]+\] \[assignment|reminder|notice): ([^\]]+?)(?: r\d+)?\]/g)].every((m) => m[1] === id);

/**
 * A waiting message of Capsule that is about `id` and nothing else, as far as its text shows: it, and each part joined to it, begins as one about `id`.
 * Only such a message is taken back. In doubt it is not: it stays whole where it is.
 */
export function wholly(text: string, id: string) {
  const mine = new RegExp(`^(\\[type: [\\w-]+\\] \\[assignment: ${id} r\\d+\\]|\\[(reminder|notice): ${id}\\] )`);
  const [first, ...parts] = text.split("\n\n---\n\n");
  return mine.test(first) && parts.every((p) => mine.test(p) || p.startsWith(`Earlier about ${id}, `));
}

/** A message of Capsule that names `id`; a person's message is theirs, whatever it names. */
export const mentions = (text: string, id: string) => NOT_THE_USER.test(text) && new RegExp(`\\b${id}\\b`).test(text);

/** A message that interrupts overtakes what waits: it takes along what it can, and says what stays. `after`: the older one comes after this one for certain. */
export function withEarlier(text: string, id: string, earlier: readonly string[], stays: boolean, after: boolean) {
  const note = stays ? `An older message about ${id} still waits and ${after ? "will arrive after this one" : "may reach you before or after this one"}. Read it for what this one refers to; where they differ, this one holds.` : "";
  const whole = [text, note].filter(Boolean).join("\n\n");
  if (!earlier.length) return whole;
  return [whole, `Earlier about ${id}, not read by you until now. Where it differs from the above, the above holds, also if one of these reaches you again.`, ...earlier].join("\n\n---\n\n");
}

/** The assignments that a message of Capsule gives or asks about. */
function named(text: string): string[] {
  if (!NOT_THE_USER.test(text)) return [];
  const at = text.startsWith("[after compaction]") ? text.lastIndexOf("\n# New message\n") : -1;
  return [...text.slice(at + 1).matchAll(/^(?:\[type: [\w-]+\] \[assignment: (A-\d+) r\d+\]|\[(?:reminder|notice): ([^\]]+)\])/gm)].flatMap((m) => m[1] ?? m[2].match(/A-\d+/g) ?? []);
}

/**
 * Whether the turn works on `id`, by the newest message that either a person wrote or that names one of the member's open assignments. `others`: the open ones beside it.
 * Nothing but that message counts: without it nobody knows whose turn this is.
 */
export async function worksOn(paseo: PaseoApi, agentId: string, id: string, others: readonly string[]): Promise<true | "other" | "user" | "unread" | "unknown"> {
  const timeline = paseo.agents.ref(agentId).timeline;
  const open = new Set([id, ...others]);
  let page = await readPage(timeline, { direction: "tail", limit: 500 }).catch(() => null);
  // A member that hangs has often had a long turn: read back until something settles it.
  for (let read = 1; page; read++) {
    for (const { item } of [...page.entries].reverse()) {
      if (item.type !== "user_message") continue;
      if (!NOT_THE_USER.test(item.text)) return "user";
      const ids = named(item.text).filter((n) => open.has(n));
      if (ids.length) return ids.includes(id) || "other";
    }
    if (!page.hasOlder || !page.startCursor || read === PAGES) return "unknown";
    page = await readPage(timeline, { direction: "before", cursor: page.startCursor, limit: 500 }).catch(() => null);
  }
  return "unread";
}
const PAGES = 20;

/** A part of a message that is about `id`, also where it was joined to others. */
export const partAbout = (id: string) => (text: string) => new RegExp(`(^|\\n\\n---\\n\\n)(\\[type: [\\w-]+\\] \\[assignment: ${id} r\\d+\\]|\\[(reminder|notice): ${id}\\] )`).test(text);

/** Takes back what still waits for the member about `id`, and interrupts its turn with `notice` if that turn works on it. `works` is false if there is no turn to stop; `stays`: a message about it still waits. */
export async function stopWork(paseo: PaseoApi, compactor: Compactor, agentId: string, running: boolean, id: string, others: readonly string[], notice: string) {
  const dropped = await compactor.drop(paseo, agentId, onlyAbout(id));
  const waits = await compactor.stillWaits(paseo, agentId, partAbout(id));
  // Why it stays: a take-back that failed, or else a message that is not about this alone.
  // What Capsule still holds after a drop is mixed; `dropped` is about Paseo's queue.
  const stays = waits.queued ? (dropped ? "mixed" as const : "failed" as const) : waits.held ? "mixed" as const : undefined;
  const unchecked = waits.queued === undefined;
  if (!running || compactor.active(agentId)) return { works: false as const, stays, unchecked };
  const works = await worksOn(paseo, agentId, id, others);
  if (works === true) await compactor.wake(paseo, agentId, notice, true);
  return { works, stays, unchecked };
}

const WHY = { user: "its turn started with a message of the user", unread: "its chat could not be read", unknown: "its chat does not show what its turn works on" };
/** What the supervisor hears when a cancel left a turn alone that may work on it. */
export function leftAlone(seat: string, id: string, why: keyof typeof WHY, others: readonly string[]) {
  const on = others.length ? `on ${others[0]}` : "give it its next assignment, then send a follow-up on that one";
  return `${seat} was not interrupted and not told: ${WHY[why]}. To stop it, ${others.length ? `send a follow-up with now: true ${on}` : `${on} with now: true`}, saying that ${id} is cancelled.`;
}
