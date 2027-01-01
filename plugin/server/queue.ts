// A change of who is on a team never runs beside another one, or beside a message with work for a member.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** How long a call to Paseo may take before what waits behind it goes on. `reload`: of a chat, which takes minutes where its log is large. */
export const WAIT = { paseo: 60_000, reload: 300_000 };

/** A reload that is still running: a second one must not be sent. */
export class StillReloading extends Error {}

type Reloads = {
  refreshAgent(agentId: string, requestId?: string): Promise<unknown>;
  subscribeRawMessages?(handler: (message: any) => void): () => void;
};

/** Chats whose reload was given up on and has not answered: none is asked for a second one. */
const unanswered = new WeakMap<Reloads, Set<string>>();

/** Reloads a chat. Paseo's client stops listening after 60 s, while the reload goes on: its answer is awaited here by the request's id. */
export async function reload(client: Reloads, agentId: string): Promise<void> {
  const open = unanswered.get(client) ?? new Set<string>();
  unanswered.set(client, open);
  if (open.has(agentId)) throw new StillReloading("An earlier reload of the chat has not answered yet.");
  const requestId = randomUUID();
  let done!: () => void, failed!: (e: Error) => void, timer: ReturnType<typeof setTimeout> | undefined;
  const later = new Promise<void>((ok, no) => { done = ok; failed = no; });
  later.catch(() => undefined);
  const off = client.subscribeRawMessages?.((m) => {
    if (m.payload?.requestId !== requestId) return;
    // Named as the client names it: by the name a caller tells Paseo's refusal from no answer.
    if (m.type === "rpc_error") failed(Object.assign(new Error(m.payload.error), { name: "DaemonRpcError" }));
    else if (m.type === "status" && m.payload.status === "agent_refreshed") done();
  });
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      open.add(agentId);
      reject(new StillReloading(`The reload of the chat did not answer within ${WAIT.reload / 1000} s and may still be running.`));
    }, WAIT.reload);
  });
  const call = client.refreshAgent(agentId, requestId).then(() => undefined, (e: Error) => {
    if (off && /No response to refresh_agent_request/.test(e.message)) return later;
    throw e;
  });
  const answer = Promise.race([call, later]);
  // Listened for also after giving up, so that the chat can be reloaded again once Paseo has answered.
  void answer.catch(() => undefined).then(() => { open.delete(agentId); off?.(); });
  try {
    await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function answered<T>(call: Promise<T>, wait = WAIT.paseo): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Paseo did not answer within ${wait / 1000} s. What was asked of it may still happen: look before you try again.`)), wait);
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
