// An upper bound on the time that judging one request takes. It runs on the plugin's only thread, so until it is done every other request waits.
const LIMIT_MS = 1_000, LONGEST = 100_000, TOO_MUCH = "it is too long or too complex", TOO_SLOW = "Capsule was too slow to check it within 1 s";
let until = Infinity;
const known = new Map<string, unknown>();

/** Judges a request within the bound. Over it, `step` throws, and the request goes to the user. */
export function bounded<V>(text: string, judge: () => V): V {
  if (text.length > LONGEST) throw new Error("it is too long");
  until = performance.now() + LIMIT_MS;
  try { return judge(); } catch (e) { throw e instanceof RangeError ? new Error(TOO_MUCH) : e; } finally { until = Infinity; known.clear(); }
}
/** Called wherever the work grows with the request. */
export function step() { if (performance.now() > until) throw new Error(TOO_SLOW); }
/** What git or the disk says, asked once for each judgement. */
export function once<V>(key: string, read: () => V): V {
  step();
  if (until === Infinity) return read();
  if (!known.has(key)) known.set(key, read());
  return known.get(key) as V;
}
