// Temporary copies of a member: a fresh chat with the member's role and folders for exactly one assignment.
// A copy is recorded in team.local.json only, so team.toml and the staffing never see it. Its agent id stands in `seats`, as a member's does.
import type { PaseoApi } from "@getpaseo/client";
import { rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { COPY_NAME, copyLabel } from "../shared/team.ts";
import { isClosedStatus, type Board, type SeatConfig } from "./core/board.ts";
import { cancelGate, type Hand } from "./gates.ts";
import { sweep } from "./questions.ts";
import { countTurn, leaving } from "./metrics.ts";
import { forgetMember } from "./permissions.ts";
import { answered, keeping } from "./queue.ts";
import { ownModel } from "./shorten.ts";
import { forgetSeat, fullModel, limitsOf, tellSeat } from "./staff.ts";
import { starting, setExtraFiles } from "./team.ts";
import { branchOf, leaveTree, preparingTree } from "./trees.ts";
import { keepRequest, setSettingUp, settingUp, setWaiting, waitingFor } from "./waiting.ts";

/** How many copies a team may have at a time, unless the user sets another number. */
export const COPIES = 2;
export const copyLimit = (board: Board): number => (board.config() as { limits?: { copies?: number } }).limits?.copies ?? COPIES;

export { copyLabel };

/** The next name for a copy of `member`. A number is not used again while the board shows it.
 * Every part of the name begins with a letter ("api-2" gives "api2-clone1"): a knowledge id can be built from those first characters, and a clone has no prefix of its own. */
export function copyName(board: Board, member: string): string {
  const stem = member.replace(/-+/g, "-").replace(/-(?![a-z])/g, "");
  const used = [...board.rows().map((r) => r.seat), ...Object.keys(board.copies())]
    .flatMap((s) => { const m = COPY_NAME.exec(s); return m && m[1] === stem ? [Number(m[2])] : []; });
  let n = Math.max(0, ...used) + 1;
  const members = new Set(board.members().map((m) => m.name));
  // A member of any of the forms would read the same as the clone.
  while (["clone", "copy", "copy-"].some((form) => members.has(`${stem}-${form}${n}`))) n++;
  return `${stem}-clone${n}`;
}

/** Why no further clone can be started, or "". */
export function noRoom(board: Board): string {
  const open = Object.entries(board.copies()), limit = copyLimit(board);
  if (open.length < limit) return "";
  if (!limit) return "The user allows no clones (Team settings).";
  return `${open.length} of ${limit} clones are open: ${open.map(([name, c]) => `${copyLabel(name, c.of)} (${c.assignment ?? "starting"})`).join(", ")}. Close one first, or the user raises the number in Team settings.`;
}

export const registerCopy = (board: Board, name: string, of: string, assignment?: string, worktree?: string, runs?: Runs) => {
  if (!board.copies()[name]) forgetMember(join(board.team, ".."), name);
  board.updateLocal((l) => { (l.copies ??= {})[name] = { ...l.copies[name], of, ...(assignment ? { assignment } : {}), ...(worktree ? { worktree } : {}), ...runs }; });
};

export type Runs = { model?: string; thinking?: string };

/** What a new clone of `member` runs on: `named` if the user allows it, else what the member runs on, which is its chat's model and effort, or team.toml's if it has no chat. */
export async function cloneModel(hand: Pick<Hand, "paseo" | "compactor">, board: Board, member: SeatConfig, named?: string): Promise<Runs> {
  const id0 = board.local().seats?.[member.name];
  // Paseo answers an unknown chat with null. A refusal is a failed look, after which the model is not known.
  const found = id0 ? await answered(hand.paseo.agents.ref(id0).refresh()).catch((e: unknown) => { throw new Error(`Could not look at ${member.name}'s chat, so what it runs on is not known (${e instanceof Error ? e.message : String(e)}). Nothing was started. Try again.`); }) : null;
  const chat = found?.agent && !found.agent.archivedAt ? found.agent : undefined;
  // While it is compacted, the chat shows the compaction's model and not its own.
  const view = chat && hand.compactor.view(join(board.team, ".."), chat.id);
  const id = chat && ownModel(hand.compactor, join(board.team, ".."), chat);
  const running = chat && id ? `${chat.provider}/${id}` : member.model;
  const effort = (view?.model ? view.thinking : chat?.thinkingOptionId ?? chat?.runtimeInfo?.thinkingOptionId) ?? undefined;
  const model = named?.trim() ? fullModel(board, named.trim()) : running;
  const { models } = limitsOf(board);
  if (named?.trim() && model !== running && models.length && !models.includes(model!)) {
    throw new Error(`The user does not allow the model ${model} for this team. Allowed: ${models.join(", ")}${running && !models.includes(running) ? `, and ${running}, which ${member.name} runs on` : ""}. Nothing was started.`);
  }
  return { model, ...(model === running && effort ? { thinking: effort } : {}) };
}

/** A stop between opening the row and noting it on the copy leaves only the row's seat to go by. A copy's name is never on an older open row. */
const rowOf = (board: Board, name: string) => {
  const id = board.copies()[name]?.assignment;
  return board.rows().find((r) => (id ? r.id === id : r.seat === name && !isClosedStatus(r.status)));
};

const over = (board: Board, name: string) => {
  const row = rowOf(board, name);
  return !!board.copies()[name] && (!row || isClosedStatus(row.status));
};

async function archive(paseo: PaseoApi, agentId: string) {
  const ref = paseo.agents.ref(agentId);
  const agent = (await answered(ref.refresh()))?.agent;
  if (agent && !agent.archivedAt) await answered(ref.archive());
}

/** Archives the agent and forgets the copy. Its report and what it learned stay. The record stays too if Paseo does not archive, for a later try. */
export async function removeCopy(paseo: PaseoApi, board: Board, name: string): Promise<boolean> {
  // A start that is still under way would bring the agent after this looked for it.
  if (starting(board, name) || preparingTree(board, name)) return false;
  const agentId = board.local().seats?.[name];
  // Its chat's log is found through the agent only: noted while the clone is still recorded.
  if (agentId) void countTurn(paseo, { root: join(board.team, ".."), seat: name }, agentId, false);
  let gone: (() => void) | undefined;
  try {
    if (agentId) {
      gone = await leaving(paseo, join(board.team, ".."), name, agentId, board.copies()[name]?.assignment).catch((e) => (console.error("[capsule] the clone's chat was not noted:", e), undefined));
      await archive(paseo, agentId);
    }
    const note = await leaveTree(paseo, board, name);
    if (note) tellSeat(board, "supervisor", note);
  } catch (e) { console.error(`[capsule] could not archive ${copyLabel(name, board.copies()[name]?.of)}; tried again later:`, e); return false; }
  board.updateLocal((l) => {
    const c = l.copies?.[name];
    if (c?.assignment) l.gone_clones = Object.fromEntries(Object.entries({ ...l.gone_clones, [c.assignment]: { of: c.of, ...(agentId ? { agent: agentId } : {}) } }).slice(-20));
    delete l.copies?.[name]; delete l.seats?.[name];
  });
  forgetSeat(board, name);
  rmSync(join(board.team, "run", "skills", name), { recursive: true, force: true });
  try { rmdirSync(join(board.team, "seats", name)); } catch { /* not there, or something was put in it */ }
  try { gone?.(); } catch (e) { console.error("[capsule] the removed clone was not noted:", e); }
  return true;
}

/** Removes the copies whose assignment has ended. */
export async function sweepCopies(paseo: PaseoApi, board: Board): Promise<void> {
  const ended = () => Object.keys(board.copies()).filter((name) => over(board, name));
  if (!ended().length) return;
  await keeping(board.team, async () => { for (const name of ended()) await removeCopy(paseo, board, name); });
}

/** Cancels what the copies of `member` work on and removes them. Call it outside the team's queue: cancelling a gate takes the gates' lock. Returns their assignments. */
export async function endCopies(hand: Hand, board: Board, member: string, why: string): Promise<string[]> {
  const cancelled: string[] = [];
  for (const [name, c] of Object.entries(board.copies())) {
    if (c.of !== member || !c.assignment || over(board, name)) continue;
    board.close(c.assignment, `cancelled: ${why}`);
    cancelled.push(c.assignment);
    await cancelGate(hand, board, c.assignment);
    await sweep(hand, board, c.assignment).catch((e) => console.error("[capsule] questions were not withdrawn:", e));
  }
  await sweepCopies(hand.paseo, board);
  return cancelled;
}

/** A copy's chat that nothing records any more: it can do nothing for the team, and is archived. */
export async function archiveOrphan(paseo: PaseoApi, board: Board, seat: string, agentId: string) {
  if (!COPY_NAME.test(seat) || board.members().some((m) => m.name === seat) || board.local().seats?.[seat] === agentId) return;
  await archive(paseo, agentId);
}

const NOT_STARTED = "cancelled: not started, Capsule stopped during the worktree's setup";

/** Takes back the assignments whose worktree was being set up when the plugin or the daemon stopped, and tells the supervisor. None is started again. */
async function takeBackCutShort(hand: Hand, board: Board, held: boolean) {
  for (const [id, s] of Object.entries(settingUp(board))) {
    // A setup that this instance runs.
    if (preparingTree(board, s.seat)) continue;
    const row = board.rows().find((r) => r.id === id), entry = waitingFor(board)[id];
    // Closed or cancelled before the stop: that stands, and there is nothing to send again.
    if (!row || (isClosedStatus(row.status) && row.status !== NOT_STARTED)) {
      if (entry) setWaiting(board, id, null);
      setSettingUp(board, id, null);
      continue;
    }
    const c = board.copies()[s.seat];
    await cancelGate(hand, board, id);
    setExtraFiles(board, id, []);
    if (entry) {
      board.close(id, "waiting: it did not start", { seat: s.of });
      setWaiting(board, id, { ...entry, starting: false, stopped: true });
    } else board.close(id, NOT_STARTED);
    let stuck = "";
    if (c && !(await removeCopy(hand.paseo, board, s.seat))) {
      // Off the assignment: a record without one is removed by every later sweep and start, and is not taken for a clone that lost its chat.
      board.updateLocal((l) => { delete l.copies?.[s.seat]?.assignment; });
      stuck = c.worktree ? ` Its worktree ${c.worktree} could not be taken away yet: Capsule tries again.` : ` The record of ${s.seat} could not be removed yet: Capsule tries again.`;
    }
    let next = `It waits, stopped. To start it: assign follow_up ${id}, after: []. To drop it: close it as cancelled.`;
    if (!entry) {
      const { seat: _seat, clone: _clone, copy: _copy, worktree: _worktree, follow_up: _follow, ...request } = s.args;
      next = `It is cancelled. To send it again: assign seat ${s.of} with clone: true, worktree: true, and the request in ${keepRequest(board, id, request)}${s.args.follow_up ? " (the follow-up only: add what was asked before it)" : ""}.`;
    }
    const branch = c?.branch && !c.workspace ? ` Paseo may have made a worktree on branch ${c.branch}: look for it.` : "";
    const text = `${id} (${s.of}: ${row.summary}) did not start: Capsule stopped while its worktree was set up, and it is not started again by itself. ${next}${branch}${stuck}`;
    const supervisor = board.local().supervisor;
    if (supervisor && !held) await hand.compactor.wake(hand.paseo, supervisor, `[notice: ${id}] [capsule → supervisor] ${text}`).catch(() => tellSeat(board, "supervisor", text));
    else tellSeat(board, "supervisor", text);
    // Last: a stop before this tells it a second time rather than never.
    setSettingUp(board, id, null);
  }
}

/**
 * After a restart or a reload: ends what a cut-short start or a leftover clone needs ended, and tells the supervisor of a copy that has no chat,
 * whose assignment would else wait for a report that nobody writes. `held`: the team was left alone, so nothing wakes the supervisor.
 */
export async function recoverCopies(hand: Hand, board: Board, held: boolean) {
  await takeBackCutShort(hand, board, held);
  // A record without an assignment is of a start that the restart cut short: its open row, if it got that far, is taken up again.
  for (const [name, c] of Object.entries(board.copies())) {
    if (c.assignment || starting(board, name)) continue;
    const row = rowOf(board, name);
    if (row) registerCopy(board, name, c.of, row.id);
    else await removeCopy(hand.paseo, board, name);
  }
  for (const member of new Set(Object.values(board.copies()).map((c) => c.of))) {
    const m = board.members().find((x) => x.name === member);
    if (!m || m.staffing === "dormant" || m.deactivating) await endCopies(hand, board, member, `${member} was deactivated`);
  }
  await sweepCopies(hand.paseo, board);
  for (const [name, c] of Object.entries(board.copies())) {
    const agentId = board.local().seats?.[name];
    const agent = agentId ? (await answered(hand.paseo.agents.ref(agentId).refresh()))?.agent : undefined;
    if (!agent || agent.archivedAt) await tellNoChat(hand, board, name, held);
  }
}

/** Tells the supervisor of a copy that has no chat while its assignment still needs one: nothing is handed in, or it waits for an answer. */
async function tellNoChat(hand: Hand, board: Board, name: string, held: boolean) {
  const c = board.copies()[name], row = board.rows().find((r) => r.id === c?.assignment);
  if (!c || !row || isClosedStatus(row.status) || /^(reported|in )/.test(row.status) || starting(board, name)) return;
  // A waiting assignment whose start was cut short is told of by the look at what waits.
  if (waitingFor(board)[row.id]?.starting) return;
  const apart = c.branch ? ` It works in its own worktree and starts there again; if that was archived, only closing ${row.id} as cancelled and assigning anew is left. What it committed is on ${branchOf(board, c)}.` : "";
  const text = `${copyLabel(name, c.of)} has no chat: its start was cut short or its chat was closed. Send the whole task again with assign (seat ${name}, follow_up ${row.id}, with any review or check it was to have), or close ${row.id} as cancelled.${apart}`;
  const supervisor = board.local().supervisor;
  if (supervisor && !held) await hand.compactor.wake(hand.paseo, supervisor, `[notice: ${row.id}] [capsule → supervisor] ${text}`);
  else tellSeat(board, "supervisor", text);
}

/** A chat was archived, by the user or by Capsule. Capsule itself archives a copy's only once its assignment has ended. */
export async function copyArchived(hand: Hand, board: Board, name: string, agentId: string, held: boolean) {
  if (board.local().seats?.[name] === agentId) await tellNoChat(hand, board, name, held);
}
