// A change of who is on a team never runs beside another one, or beside a message with work for a member.
import { AsyncLocalStorage } from "node:async_hooks";

/** How long a call to Paseo may take before what waits behind it goes on. */
export const WAIT = { paseo: 60_000 };

export function answered<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Paseo did not answer within ${WAIT.paseo / 1000} s. What was asked of it may still happen: look before you try again.`)), WAIT.paseo);
  });
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

type Line = { sending: number; changing: boolean; waiting: { alone: boolean; start: () => void }[] };
const lines = new Map<string, Line>();
const holder = new AsyncLocalStorage<{ team: string; alone: boolean; open: boolean }>();

function go(line: Line) {
  while (line.waiting.length && !line.changing && !(line.waiting[0].alone && line.sending)) {
    const next = line.waiting.shift()!;
    if (next.alone) line.changing = true;
    else line.sending++;
    next.start();
  }
}

async function queued<T>(team: string, alone: boolean, run: () => Promise<T>): Promise<T> {
  const mine = holder.getStore();
  if (mine?.open && mine.team === team) {
    if (alone && !mine.alone) throw new Error("Staffing cannot be changed from within a send: it would wait for itself.");
    return run();
  }
  const line = lines.get(team) ?? { sending: 0, changing: false, waiting: [] };
  lines.set(team, line);
  await new Promise<void>((start) => { line.waiting.push({ alone, start }); go(line); });
  // Closed at the end: what was started here and runs on has to queue again.
  const token = { team, alone, open: true };
  try {
    return await holder.run(token, run);
  } finally {
    token.open = false;
    if (alone) line.changing = false;
    else line.sending--;
    go(line);
  }
}

// One queue per team, in the order of arrival. Take it after the gates' lock, never before: no holder may wait for that one.
/** A change of staffing runs alone. */
export const staffing = <T>(team: string, run: () => Promise<T>) => queued(team, true, run);
/** Sends run beside each other, but never beside a change of staffing: a follow-up must be able to pass a review request that is still on its way. */
export const sending = <T>(team: string, run: () => Promise<T>) => queued(team, false, run);
/** For what a send and a staffing change both do, such as giving a member its waiting model: alone, unless it is part of either. */
export function keeping<T>(team: string, run: () => Promise<T>) {
  const mine = holder.getStore();
  return mine?.open && mine.team === team ? run() : staffing(team, run);
}
