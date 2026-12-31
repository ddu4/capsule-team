// Which instructions each member has, so that changed ones reach it once, together with something it gets anyway.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { everything } from "./backlog.ts";
import { lastEntry, markResumed, openWork, overtaken } from "./compaction.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { readPage } from "./timeline.ts";
import { afterShortening, ASK_AGAIN, ASK_KNOWLEDGE, LATE_KNOWLEDGE, lateKnowledge, newInstructions, roleOf, SHORTENED, SKILLS_GONE, standingRole } from "./instructions.ts";
import { owedSkills, oweSkills, retiredAt } from "./skills.ts";
import { staffNotes } from "./staff.ts";
import { loaded, readStore } from "./supervisor.ts";
import { openTeam, paseoLocal, type Identity, type PaseoLocal } from "./team.ts";

/** .team/run/instructions.json, by member. `role` is a fingerprint of the text. A member without one gets the text once. `shortened`: the last shortening that was seen; `work`: its open work is still to be sent. */
type Told = Record<string, { agent: string; role: string; at: string; shortened?: string; work?: boolean }>;
const file = (board: Board) => join(board.team, "run", "instructions.json");
const print = (role: string) => createHash("sha256").update(role).digest("hex").slice(0, 16);

/** By agent: a fingerprint of the role in its system prompt. A reload of the plugin opens the chats anew, so it is filled again. */
const inPrompt = new Map<string, string>();
/** Chats that were shortened while their system prompt held an older role: they are opened anew (`reloadForTools`). */
const older = new Set<string>();
export const roleDue = (agentId: string) => older.has(agentId);
export const roleReopened = (agentId: string) => void older.delete(agentId);

/** For a chat that is being opened with a system prompt of Capsule's: its role, which stays there however the chat is shortened. */
export function promptRole(board: Board, me: Identity, agentId: string): string | undefined {
  const role = roleOf(board, me);
  if (!role) return;
  inPrompt.set(agentId, print(role));
  older.delete(agentId);
  return standingRole(roleOf(board, me, board.config().team.goal)!);
}

/**
 * After a turn: if the provider shortened the chat since the role was last sent in it, the role is due again with the next message.
 * Not where the system prompt holds today's role. A provider that shows no shortening in the timeline (Copilot, which keeps every user message) is left as it was.
 * With `shortens` (Claude Code, which shortens in mid-work by itself), the open work is due again after each shortening: the summary may be out of date.
 */
export async function roleAfterTurn(paseo: PaseoApi, board: Board, me: Identity, agentId: string, shortens = false): Promise<void> {
  const role = roleOf(board, me);
  const known = readJson<Told>(file(board), {})[me.seat];
  if (!role || known?.agent !== agentId) return;
  const again = !!known.role && inPrompt.get(agentId) !== print(role);
  if (!again && !shortens) return;
  const page = await readPage(paseo.agents.ref(agentId).timeline, { direction: "tail", limit: 300 });
  const at = page.entries.findLast(({ item }) => item.type === "compaction" && item.status === "completed")?.timestamp;
  if (!at) return;
  const forRole = again && Date.parse(at) > Date.parse(known.at), forWork = shortens && Date.parse(at) > Date.parse(known.shortened ?? known.at);
  if (!forRole && !forWork) return;
  if (forRole && inPrompt.has(agentId)) older.add(agentId);
  const all = readJson<Told>(file(board), {});
  // Only the record that was looked at: a role sent meanwhile is after the shortening.
  if (openTeam(join(board.team, "..")) && all[me.seat]?.at === known.at) {
    writeTextAtomic(file(board), JSON.stringify({ ...all, [me.seat]: { ...all[me.seat], ...(forRole ? { role: "" } : {}), ...(forWork ? { shortened: at, work: true } : {}) } } satisfies Told, null, 1));
  }
}

/** Members to whom a message is on its way: whether it arrives is not known yet, and nothing else should carry the same text. */
const claimed = new Set<string>();
export function claim(agentId: string) {
  claimed.add(agentId);
  return () => { claimed.delete(agentId); };
}

/**
 * The instructions to add to what the member gets next, if it has others than today's, or its chat was shortened. Call `sent` once they went out,
 * so that a failed message is made up for by the next. `onlyWork`: nothing in it is new to the member.
 */
export function news(board: Board, me: Identity, agentId: string): { text: string; sent: () => void; onlyWork: boolean } | undefined {
  const role = roleOf(board, me);
  if (!role || claimed.has(agentId)) return;
  const known = readJson<Told>(file(board), {})[me.seat];
  const last = lastEntry(join(board.team, ".."), agentId);
  // A compaction that is not noted here repeated the instructions of the chat's start.
  const again = known && last?.compacted && last.resumed && last.at > known.at;
  const notes = staffNotes(board, me.seat);
  const note = notes.lines.length ? `[notice: staff] [capsule → ${me.seat}] ${notes.lines.join(" ")}` : "";
  const ask = me.role === "supervisor" && !askedKnowledge(board);
  const root = join(board.team, "..");
  const late = me.role === "supervisor" && overtaken(root, agentId);
  const changed = late || !(known?.agent === agentId && known.role === print(role) && !again);
  const skills = owedSkills(board, me.seat);
  const work = known?.agent === agentId && !!known.work;
  if (!changed && !note && !ask && !skills && !work) return;
  const sent = changed ? told(board, me, agentId) : undefined;
  const fromBoard = work ? afterShortening(me.seat, openWork(board, me, "", ""), me.role === "supervisor" ? loaded(board) : undefined) : "";
  // The instructions stand last: `unsay` reads them from there.
  return { text: [note, skills?.text, late ? lateKnowledge(loaded(board)) : "", ask ? ASK_KNOWLEDGE : "", fromBoard, changed ? newInstructions(me.seat, role, goneNote(board, me)) : ""].filter(Boolean).join("\n\n"),
    onlyWork: !changed && !note && !ask && !skills,
    sent: () => {
      // Before `told`, so that the role is not sent once more as older than this.
      if (late && openTeam(root)) markResumed(root, agentId);
      if (work) due(board, me.seat, agentId, false);
      sent?.(); skills?.sent(); notes.sent(); if (ask) noteAsked(board);
    } };
}
function due(board: Board, seat: string, agentId: string, work: boolean) {
  const all = readJson<Told>(file(board), {});
  if (all[seat]?.agent === agentId && openTeam(join(board.team, ".."))) writeTextAtomic(file(board), JSON.stringify({ ...all, [seat]: { ...all[seat], work } } satisfies Told, null, 1));
}

/** A new team has nothing to write down. An older one is asked once: `paseo.asked_knowledge` says that it was. */
export const askedKnowledge = (board: Board) => !!paseoLocal(board)?.asked_knowledge;
/** How often a close asks a supervisor that has saved nothing: it may have been busy with something else when asked. */
export const ASKS = 3;

/** For the close: the request once more, counted in `paseo.knowledge_asks`. Empty once the supervisor saved something itself. */
export function askAgain(board: Board): string {
  // Not yet asked at all: `news` does that, with this same result.
  if (!askedKnowledge(board) || readStore(board).problem) return "";
  const asks = paseoLocal(board)?.knowledge_asks ?? 0;
  // What was only taken over from the board has a `ref:` tag and its source; rewording it adds a second one.
  const saved = everything(board).some((i) => !i.tags?.some((t) => t.startsWith("ref:")) || (i.citations?.length ?? 0) > 1);
  if (saved || asks >= ASKS) return "";
  try {
    board.updateLocal((l) => { (l.paseo as PaseoLocal).knowledge_asks = asks + 1; });
  } catch (e) { console.error("[capsule] could not record that the supervisor was asked again:", e); return ""; }
  return ASK_AGAIN;
}
export function noteAsked(board: Board, asked = true) {
  try {
    if (openTeam(join(board.team, ".."))) board.updateLocal((l) => { (l.paseo as PaseoLocal).asked_knowledge = asked; });
  } catch (e) { console.error("[capsule] could not record whether the supervisor was asked:", e); }
}

/** How the part that `news` adds to a message begins, if all of it is due again once taken back. A staff notice is not. */
const UNSAYABLE = ["Your team skills changed:\n", LATE_KNOWLEDGE, ASK_KNOWLEDGE, SHORTENED, "[new instructions] [capsule → "];

/** The member's role is due again with its next message. */
export function unsaid(board: Board, seat: string, agentId: string) {
  const known = readJson<Told>(file(board), {});
  if (known[seat]?.agent === agentId) writeTextAtomic(file(board), JSON.stringify({ ...known, [seat]: { ...known[seat], role: "" } } satisfies Told, null, 1));
}

/** Matches a waiting message that was queued as `message`, also with what `news` added to it. Not one that holds anything else. */
export const queuedAs = (message: string) => (text: string) => text === message || UNSAYABLE.some((head) => text.startsWith(`${message}\n\n---\n\n${head}`));

/** The instructions a message carries, which stand at its end. */
const carried = (text: string, seat: string) => {
  const at = text.lastIndexOf(`[new instructions] [capsule → ${seat}]`), start = text.indexOf("\n\n", at);
  return at < 0 || start < 0 ? undefined : text.slice(start + 2);
};

/** Messages that were taken back unread: the changed instructions, the skill news and the supervisor's knowledge they carried are due again. */
export function unsay(board: Board, me: Identity, agentId: string, texts: readonly string[]) {
  const known = readJson<Told>(file(board), {});
  // Only if the record is of these very instructions: newer ones may have reached the member past a waiting message.
  if (known[me.seat]?.agent === agentId && texts.some((t) => { const role = carried(t, me.seat); return role !== undefined && print(role) === known[me.seat].role; })) {
    writeTextAtomic(file(board), JSON.stringify({ ...known, [me.seat]: { ...known[me.seat], role: "" } } satisfies Told, null, 1));
  }
  const lists = texts.flatMap((t) => [...t.matchAll(/^Your team skills changed:\n((?:- .*(?:\n|$))+)/gm)].map((m) => m[1]));
  oweSkills(board, me.seat, lists.flatMap((list) => [...list.matchAll(/^- ([^:\n]+):/gm)].map((m) => m[1])));
  if (texts.some((t) => t.includes(`${SHORTENED}${me.seat}]`))) due(board, me.seat, agentId, true);
  if (me.role !== "supervisor") return;
  if (texts.some((t) => t.includes(LATE_KNOWLEDGE))) markResumed(join(board.team, ".."), agentId, false);
  if (texts.some((t) => t.includes(ASK_KNOWLEDGE))) noteAsked(board, false);
}

/** Said once, to a member that was last told its role before the old skill files were removed. */
export function goneNote(board: Board, me: Identity): string {
  const gone = retiredAt(board), known = readJson<Told>(file(board), {})[me.seat];
  return gone && (!known || known.at < gone) ? SKILLS_GONE : "";
}

/** For a message with today's instructions: call the result once it went out. The text is read now, because team.toml can change while the message is on its way. */
export function told(board: Board, me: Identity, agentId: string): () => void {
  const role = roleOf(board, me);
  return () => { if (role) note(board, me, agentId, role); };
}
function note(board: Board, me: Identity, agentId: string, role: string) {
  try {
    if (!openTeam(join(board.team, ".."))) return;
    mkdirSync(dirname(file(board)), { recursive: true });
    const all = readJson<Told>(file(board), {}), was = all[me.seat]?.agent === agentId ? all[me.seat] : undefined;
    // A role that goes out says nothing of the open work: what was seen and is owed of a shortening stays.
    const shortening = was ? { shortened: was.shortened ?? was.at, ...(was.work ? { work: true } : {}) } : {};
    writeTextAtomic(file(board), JSON.stringify({ ...all, [me.seat]: { ...shortening, agent: agentId, role: print(role), at: new Date().toISOString() } } satisfies Told, null, 1));
  } catch (e) { console.error("[capsule] could not record who has the new instructions:", e); }
}
