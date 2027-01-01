// What the team's budget does: stops it, tells the user, warns the supervisor, and sends on what waited.
import { budgetState, budgetStops, changeBudget, dropParked, ofText, readBudget, timesFull, UNIT_NAME, upToDate, type BudgetFile, type BudgetState } from "./budget.ts";
import type { Approvals } from "./approvals.ts";
import type { Board } from "./core/board.ts";
import { countNew } from "./metrics.ts";
import { flushAll, type Hand } from "./gates.ts";
import { header } from "./instructions.ts";
import { agentOf, deliver, paseoLocal, tellNew } from "./team.ts";
import { stoppedByUser, type Watch } from "./watch.ts";
import { answered } from "./queue.ts";
import { reached } from "./compaction.ts";

export type Around = Hand & { approvals: Approvals; watch: Watch };

const looking = new Map<string, { run: Promise<void>; again?: boolean }>();

/** One look at a time for a team; a call during it brings one more. */
export function lookAtBudget(around: Around, board: Board, root: string): Promise<void> {
  const under = looking.get(root);
  if (under) {
    under.again = true;
    return under.run;
  }
  const mine = { run: Promise.resolve(), again: true };
  looking.set(root, mine);
  mine.run = (async () => {
    while (mine.again) {
      mine.again = false;
      await look(around, board, root);
    }
  })().catch((e) => console.error(`[capsule] the budget of ${root} could not be looked at:`, e)).finally(() => looking.delete(root));
  return mine.run;
}

const teamName = (board: Board) => board.config().team.name;
const membersOf = (board: Board) => {
  const local = board.local();
  return [...(local.supervisor ? [["supervisor", local.supervisor]] : []), ...Object.entries(local.seats ?? {})] as [string, string][];
};

async function look(around: Around, board: Board, root: string) {
  const b = readBudget(root);
  if (!b || b === "unreadable") return;
  await upToDate(root);
  await countNew(root);
  const state = budgetState(root);
  if (state?.stopped) return stop(around, board, root, state);
  // What waits for the budget goes out, and only then is the stop forgotten: a team that may not go on now is looked at again.
  // A hold is what keeps a team asleep after a restart; a stop that lasted long does not.
  if (!around.watch.holds(root) && (b.stop || b.parked?.length || around.compactor.budgetKept(root).length)) {
    changeBudget(root, (now) => { delete now.stop; delete now.alerts; });
    await release(around, board, root);
  }
  if (state) await warn(around, board, root, state);
}

async function stop(around: Around, board: Board, root: string, state: BudgetState) {
  const f = state.stopped!;
  if (state.budget.stop?.unit !== f.unit) {
    changeBudget(root, (b) => { b.stop = { unit: f.unit, at: Date.now(), ...(f.manual ? { manual: f.key } : {}) }; });
    if (!f.manual) await around.approvals.alert(paseoLocal(board)?.workspace_id, `budget-stop-${f.key}`, `${teamName(board)} stopped: ${UNIT_NAME[f.unit]} budget used up`, `${ofText(f)}. Nothing new starts.`);
  }
  for (const [, id] of membersOf(board)) await around.compactor.sweep(around.paseo, id).catch((e) => console.error("[capsule] a waiting message was not taken back for the budget:", e));
}

/** Everything that waited goes out, each once. A message for a member without a chat stays stored until it is known to have gone out. */
async function release(around: Around, board: Board, root: string) {
  const { compactor, watch, paseo } = around;
  for (const k of compactor.budgetKept(root)) {
    const stopped = k.seat === "supervisor" ? !watch.awake(root, k.agentId) : stoppedByUser(board, k.seat);
    await compactor.unkeep(paseo, k.agentId, root, stopped);
  }
  let sent = false;
  // The budget may fill again at any point: what is left stays, in order.
  for (let p = nextParked(root); p && !budgetStops(root); p = nextParked(root)) {
    const seat = board.seats().find((s) => s.name === p!.seat);
    // Work that was closed or cancelled meanwhile is not started.
    const open = seat && board.open().filter((r) => r.seat === seat.name && p!.text.includes(header(r.id, 0).slice(0, -3)));
    if (!seat || !open?.length) {
      dropParked(root, p);
      continue;
    }
    try {
      if (p.sending) {
        // A restart came between the send and its removal here.
        const there = await arrived(around, board, seat.name, p.text, p.sending);
        if (there === undefined) break;
        if (there) {
          dropParked(root, p);
          continue;
        }
      }
      markParked(root, p, Date.now());
      const wanted = () => board.open().some((r) => open.some((o) => o.id === r.id));
      const how = await deliver(paseo, board, seat, p.text, around.reported, compactor, undefined, undefined, () => (budgetStops(root) || !wanted() ? "gone" : false));
      if (how === "not sent") {
        // Stopped again, it waits on; closed meanwhile, the next round drops it.
        markParked(root, p);
        continue;
      }
      dropParked(root, p);
      sent = true;
      await tellNew(paseo, board, compactor, open[0]!.id, how);
    } catch (e) {
      console.error(`[capsule] what waited for ${seat.name} was not sent:`, e);
      if (!(e as { maybeSent?: boolean }).maybeSent) markParked(root, p);
      break;
    }
  }
  await flushAll(around, board).catch((e) => console.error("[capsule] held messages not sent:", e));
  await watch.startWaiting?.(paseo, board, root).catch((e) => console.error("[capsule] waiting assignments could not be looked at:", e));
  if (sent) console.log(`[capsule] the team goes on: what waited for its budget was sent in ${root}`);
}

type Parked = NonNullable<BudgetFile["parked"]>[number];

function nextParked(root: string): Parked | undefined {
  const b = readBudget(root);
  return b && b !== "unreadable" ? b.parked?.[0] : undefined;
}

function markParked(root: string, p: Parked, sending?: number) {
  changeBudget(root, (b) => {
    const at = b.parked?.find((o) => o.seat === p.seat && o.text === p.text);
    if (!at) return;
    if (sending) at.sending = sending;
    else delete at.sending;
  });
}

/** Whether the member has the message, waiting or in its chat. undefined: it could not be read. */
async function arrived({ paseo, compactor }: Around, board: Board, seat: string, text: string, since: number): Promise<boolean | undefined> {
  const id = board.local().seats?.[seat];
  if (!id) return false;
  try {
    if (!(await answered(agentOf(paseo, id)))) return false;
  } catch { return undefined; }
  return compactor.holds(id, text) || (await reached(paseo, id, text, since));
}

/** At 80 % of hours or AIU the supervisor is told once to finish. A full dollar budget is told to the user once for each time it fills. */
async function warn({ compactor, paseo, approvals, watch }: Around, board: Board, root: string, state: BudgetState) {
  // The notice starts a turn, so while the team waits for Continue it stays due.
  const supervisor = watch.holds(root) ? undefined : board.local().supervisor;
  for (const f of state.figures) {
    if (f.unit === "usd" || f.used < f.limit * 0.8 || state.budget.told80?.[f.unit] === f.key) continue;
    if (!supervisor) continue;
    changeBudget(root, (b) => { (b.told80 ??= {})[f.unit] = f.key; });
    await compactor.wake(paseo, supervisor, `[notice: budget] [capsule → supervisor] The team has used ${ofText(f)}. Finish what has started and start nothing new that can wait: at 100 % nothing new starts until the user raises or restarts the budget.`)
      .catch((e) => {
        console.error("[capsule] the supervisor was not told of the budget:", e);
        changeBudget(root, (b) => { delete b.told80?.[f.unit]; });
      });
  }
  const usd = state.asks;
  if (!usd) return;
  const full = timesFull(usd), before = state.budget.dollars?.key === usd.key ? state.budget.dollars : undefined;
  if (before && before.told >= full) return;
  if (await approvals.alert(paseoLocal(board)?.workspace_id, `budget-usd-${usd.key}-${full}`, `${teamName(board)}: dollar budget used up`, `${ofText(usd)}. The team goes on.`)) {
    changeBudget(root, (b) => { b.dollars = { key: usd.key, answered: b.dollars?.key === usd.key ? b.dollars.answered : 0, told: full }; });
  }
}
