// An assignment that waits for others: its row says "waiting …", and team.local.json keeps the request until it starts.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isWaiting } from "../shared/team.ts";
import { isClosedStatus, type Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { subOf } from "./gates.ts";

/**
 * `stopped`: it does not start by itself any more, and the supervisor was told. `starting`: a start is under way, or was cut short.
 * `chat`: it waits only so that its member's chat can be reopened in between, so a cancelled one is over too.
 */
export type Waiting = { after: string[]; args: Record<string, unknown>; stopped?: boolean; starting?: boolean; chat?: boolean; /** Where the user wrote the quote, as checked: the request can change meanwhile. */ quotedIn?: string };

export const waitingFor = (board: Board) => (board.local().waiting ?? {}) as Record<string, Waiting>;
export const setWaiting = (board: Board, id: string, entry: Waiting | null) => board.updateLocal((l) => {
  const all = { ...(l.waiting as Record<string, Waiting> | undefined) };
  if (entry) all[id] = entry; else delete all[id];
  l.waiting = all;
});
/** The request of an assignment that has not started. */
export function heldOf(board: Board, id: string): Waiting | undefined {
  const entry = waitingFor(board)[id], row = board.rows().find((r) => r.id === id);
  return entry && row && isWaiting(row.status) ? entry : undefined;
}

/** A worktree clone's setup that is under way, by assignment: what the next start needs if the plugin or the daemon stops meanwhile. */
export type Setting = { seat: string; of: string; args: Record<string, unknown> };
export const settingUp = (board: Board) => (board.local().setups ?? {}) as Record<string, Setting>;
export const setSettingUp = (board: Board, id: string, entry: Setting | null) => board.updateLocal((l) => {
  const all = { ...(l.setups as Record<string, Setting> | undefined) };
  if (entry) all[id] = entry; else delete all[id];
  l.setups = all;
});

const statusIn = (board: Board) => new Map(board.rows().map((r) => [r.id, r.status]));
// Only the supervisor's close writes "done"; a gate step ends as "closed: …".
const isDone = (status: string) => /^done\b/.test(status);
/** Of those not started: the ones that wait for nothing open, the ones that no longer start by themselves, and the ones that name a cancelled assignment. */
export function settledOf(board: Board) {
  const held = Object.entries(waitingFor(board)).filter(([id]) => heldOf(board, id)).map(([id, e]) => ({ id, e, cancelled: blockedBy(board, e.after, e.chat).length > 0 }));
  return {
    ready: held.filter(({ e }) => !e.stopped && !pendingOf(board, e.after, e.chat).length).map(({ id }) => id),
    stopped: held.filter(({ e, cancelled }) => e.stopped && !cancelled).map(({ id }) => id),
    cancelled: held.filter(({ cancelled }) => cancelled).map(({ id }) => id),
  };
}

export const requestFile = (id: string) => join(".team", "out", `${id}-request.md`);
/** Saves a request where the supervisor can read it, in case it does not arrive. Returns the path. */
export function keepRequest(board: Board, id: string, args: Record<string, unknown>): string {
  const file = join(board.team, "..", requestFile(id));
  const said = Object.entries(args).filter(([, v]) => v !== undefined && v !== false && v !== "" && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `## ${k}\n\n${Array.isArray(v) ? v.map((x) => `- ${x}`).join("\n") : v}`);
  mkdirSync(dirname(file), { recursive: true });
  writeTextAtomic(file, `# The request of ${id}\n\n${said.join("\n\n")}\n`);
  return requestFile(id);
}
export const cancelledOf = (board: Board, after: readonly string[]) => { const s = statusIn(board); return after.filter((x) => /^cancelled/.test(s.get(x) ?? "")); };
/** What an entry still waits for, and what keeps it from ever starting. */
export const pendingOf = (board: Board, after: readonly string[], chat?: boolean) => {
  if (!chat) return notDone(board, after);
  const s = statusIn(board);
  return after.filter((x) => !isClosedStatus(s.get(x) ?? ""));
};
export const blockedBy = (board: Board, after: readonly string[], chat?: boolean) => (chat ? [] : cancelledOf(board, after));
export const notDone = (board: Board, after: readonly string[]) => { const s = statusIn(board); return after.filter((x) => !isDone(s.get(x) ?? "")); };

/** `after` as the supervisor named it, checked. `self` is the waiting assignment that is changed. */
export function checkAfter(board: Board, named: readonly string[], self?: string): string[] {
  const after = [...new Set(named.map((x) => x.trim().toUpperCase()).filter(Boolean))], status = statusIn(board), waiting = waitingFor(board);
  for (const id of after) {
    if (id === self) throw new Error(`${id} cannot wait for itself.`);
    const is = status.get(id);
    if (is === undefined) throw new Error(`after: there is no assignment ${id}.`);
    if (/^cancelled/.test(is)) throw new Error(`after: ${id} was cancelled, so it is never done. Leave it out.`);
    if (/^closed\b/.test(is) || subOf(board, id)) throw new Error(`after: ${id} is a review or check step, which is never closed as done. Name the assignment it reviews.`);
    const next = [id], seen = new Set<string>();
    for (let x = next.pop(); x; x = next.pop()) {
      if (x === self) throw new Error(`after: ${id} waits for ${self} itself, so neither would ever start.`);
      if (seen.has(x) || !isWaiting(status.get(x) ?? "")) continue;
      seen.add(x);
      next.push(...(waiting[x]?.after ?? []));
    }
  }
  return after;
}

/** What the message of a started assignment says about those it waited for. */
export function followed(board: Board, after: readonly string[]): string {
  const rows = board.rows();
  return after.map((id) => {
    const r = rows.find((x) => x.id === id)!, report = join(".team", "out", `${id}-${r.seat}.md`);
    const state = isDone(r.status) ? "now closed" : /^cancelled/.test(r.status) ? "cancelled" : "still open";
    return `This follows ${id} (${state}); ${existsSync(join(board.team, "..", report)) ? `its report: ${report}` : "it has no report"}.`;
  }).join(" ");
}
