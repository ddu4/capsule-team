// Turns that failed because the model provider did not answer: what is tried again, when, and where it ends.
// One record per provider and team, so that a team of many costs no more tries than a team of one. Kept in run/watch.json.

const MIN = 60_000;
/** The first pauses; after them one of STEADY each time. 24 tries span about 10 hours: a night. */
const PAUSES = [1, 2, 5, 10, 20].map((m) => m * MIN), STEADY = 30 * MIN;
export const TRIES = 24;
/** How long an outage lasts before the user is told. */
export const LONG = 15 * MIN;
/** How long all has to go well before a new failure counts as a new outage. */
const QUIET = 30 * MIN;
export const pause = (tries: number) => PAUSES[tries] ?? STEADY;

export type Outage = {
  since: number; tries: number;
  /** The last failure, and the last turn that went well since. */ at: number; ok?: number;
  /** When the next try is due, and whom the last one was sent to. */ next?: number; probe?: string;
  /** Capsule stopped trying. */ over?: true;
  /** By agent: the member whose turn failed. */ waiting: Record<string, string>;
  /** By agent: already sent on once without a try, after a turn that went well. From then on it costs a try. */ sent?: Record<string, true>;
};
export type Away = {
  out?: Record<string, Outage>;
  /** By agent: a failure that waiting does not heal. */ refused?: Record<string, { seat: string; why: string; told?: true }>;
  /** The user was told of the outage. */ told?: true;
};

/** Why waiting does not heal this failure. Undefined: it may, so it is tried again. */
export function refusal(message: string, code?: string): string | undefined {
  const text = `${code ?? ""} ${message}`.toLowerCase();
  if (/insufficient[ _](quota|balance|funds|credit)|credit balance|no money|out of credits|quota (is )?exceeded|exceeded your (current |monthly )?quota|payment required|billing|\b402\b/.test(text)) return "says that no money or quota is left";
  if (/\b429\b|rate.?limit|too many requests|overloaded/.test(text)) return;
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|authentication[ _](error|failed|required)|invalid (x-)?api[ _-]?key|api key|refused the key|not logged in|please (run )?\/?log ?in/.test(text)) return "refused the key or login";
  if (/model[^\n]{0,60}?(not[ _]found|does not exist|not allowed|not supported|unknown|invalid)|(unknown|invalid|unsupported) model/.test(text)) return "does not offer the model";
  if (/context[ _](length|window)|prompt is too long|maximum context|exceeds? (the )?context limit|(entity|payload) too large/.test(text)) return "says the request is too large for the model";
  if (/\b400\b|invalid_request_error/.test(text)) return "refused the request";
}

const forget = (away: Away, agentId: string) => {
  delete away.refused?.[agentId];
  for (const o of Object.values(away.out ?? {})) delete o.waiting[agentId];
};

export function failed(away: Away, agentId: string, seat: string, provider: string, why: string | undefined, now: number) {
  if (why) {
    const told = away.refused?.[agentId]?.why === why ? away.refused[agentId].told : undefined;
    forget(away, agentId);
    (away.refused ??= {})[agentId] = { seat, why, ...(told ? { told } : {}) };
    return;
  }
  delete away.refused?.[agentId];
  const out = (away.out ??= {});
  if (!out[provider] || (out[provider].ok && now - out[provider].ok >= QUIET)) out[provider] = { since: now, tries: 0, at: now, waiting: out[provider]?.waiting ?? {} };
  const o = out[provider];
  o.at = now;
  delete o.ok;
  o.waiting[agentId] = seat;
  // Only the try that was sent moves the time: other messages that fail meanwhile neither add a try nor put it off.
  if (o.over || (o.probe !== agentId && o.next !== undefined && o.next > now)) return;
  delete o.probe;
  if (o.tries >= TRIES) { o.over = true; delete o.next; } else o.next = now + pause(o.tries);
}

/** A turn went well: the provider answers, so whoever else waits can go on at once. The time of the next try stays, for those that were sent on before. */
export function succeeded(away: Away, agentId: string, provider: string, now: number) {
  forget(away, agentId);
  const o = away.out?.[provider];
  if (!o) return;
  o.ok = now;
  delete o.over;
  delete o.probe;
}

/** The user stopped the member, or its work is gone: it is not tried again. */
export function left(away: Away, agentId: string) {
  forget(away, agentId);
  for (const o of Object.values(away.out ?? {})) if (o.probe === agentId) { delete o.probe; o.next = Date.now() + pause(o.tries); }
}

/** Outages in which nobody waits and nothing has failed for a while are over. */
export function tidy(away: Away, now: number) {
  for (const [provider, o] of Object.entries(away.out ?? {})) if (!Object.keys(o.waiting).length && now - (o.ok ?? o.at) >= QUIET) delete away.out![provider];
  // Kept while the outage is: a member that goes on and fails again is the same one.
  if (!Object.keys(away.out ?? {}).length) delete away.told;
}

export const waitsForProvider = (away: Away | undefined, agentId: string) => !!away?.refused?.[agentId] || Object.values(away?.out ?? {}).some((o) => agentId in o.waiting);
export const anyoneWaits = (away: Away | undefined) => !!Object.keys(away?.refused ?? {}).length || Object.values(away?.out ?? {}).some((o) => Object.keys(o.waiting).length);
