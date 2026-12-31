// The deciding part of the signals: facts in, signals out. No files, no clock and no Paseo, so that a recorded day can be run through it.
// A signal names a fact and what it may mean; it gives no order.

/** One tool call of a turn. `command` is set on the call that started a shell command; `shell` on every call that says something about one.
 * `open`: its result said the command still runs. `reading`: it waits for a command's output but does not say which. */
export type Call = { id: string; tool: string; start: number; end?: number; failed: boolean; command?: string; shell?: string; open?: boolean; reading?: boolean; /** The files an edit wrote, as far as the timeline names them. */ paths?: string[] };
export type Span = [from: number, to: number];
export type Member = { name: string; supervisor?: boolean; turn: number; calls: Call[]; waits: Span[]; /** It waits for an approval right now. */ asking?: boolean; /** How long it has shown no sign of life while it was watched, with nothing running, and what was last seen of it. */ silent?: { ms: number; since: string } };
export type Facts = {
  now: number;
  members?: Member[];
  /** Times each piece of work came back. `said`: a notice has already told the supervisor. */
  returns?: { id: string; times: number; open: boolean; said?: boolean }[];
  /** Reported done, still open and in no gate, since when. */
  unclosed?: { id: string; since: number }[];
  /** Reviews and consults that changed files. */
  changed?: { id: string; member: string; type: string; revision: number; files: string[]; of?: string; git?: boolean }[];
};
export type Name = "stuck" | "silent" | "changed" | "back" | "unclosed";
/** `mark`: told once until it changes. `about`: what an action must touch to count as following it. */
export type Signal = { signal: Name; level: "wake" | "attach" | "page"; key: string; mark: string; about: string[]; text: string;
  /** What the supervisor can do about it. None where only the user reads it. */
  act?: string };

export const said = (s: Signal) => (s.act ? `${s.text} ${s.act}` : s.text);

/** A limit of 0 switches its signal off. */
export const LIMITS = { command_minutes: 10, silent_minutes: 10, failures: 3, returns: 3, unclosed: 3, unclosed_minutes: 30 };
export type Limits = typeof LIMITS;
/** A tool is given this long to succeed after it has failed. */
export const RECOVERY = 60_000;
export const LINES = 3, CHARS = 300;
export const HEAD = "Capsule noticed:";
const ORDER: Name[] = ["changed", "back", "unclosed", "stuck", "silent"];

export const limitsOf = (set: unknown): Limits => {
  const given = (set && typeof set === "object" ? set : {}) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, typeof given[k] === "number" && (given[k] as number) >= 0 ? given[k] : v])) as Limits;
};

/** The message without the lines attached to it, to find it again. */
export const bare = (text: string) => text.split(`\n\n${HEAD}\n`)[0];

const overlap = (from: number, to: number, spans: readonly Span[]) => spans.reduce((n, [a, b]) => n + Math.max(0, Math.min(to, b) - Math.max(from, a)), 0);

/** The shell commands that are still running, followed across the calls that wait for them. `until`: the latest time it is known to have run.
 * A wait that could be for any of several names no command; it counts from the start of the youngest. */
export function commandsOf(calls: readonly Call[], now: number): { id: string; command: string; since: number; until: number }[] {
  const running: { id: string; command: string; since: number; until: number }[] = [];
  const shells = new Map<string, (typeof running)[number]>();
  for (const c of [...calls].sort((a, b) => a.start - b.start)) {
    if (c.command !== undefined) {
      if (c.shell) shells.delete(c.shell);
      if (c.end === undefined) running.push({ id: c.id, command: c.command, since: c.start, until: now });
      else if (c.shell && c.open) shells.set(c.shell, { id: c.id, command: c.command, since: c.start, until: c.end });
    } else if (c.shell) {
      const of = shells.get(c.shell);
      if (!of) continue;
      if (c.end === undefined) of.until = now;
      else if (c.open) of.until = c.end;
      else shells.delete(c.shell);
    } else if (c.reading && c.end === undefined && shells.size) {
      const open = [...shells.values()];
      if (open.length === 1) open[0].until = now;
      else running.push({ id: c.id, command: "", since: Math.max(...open.map((s) => s.since)), until: now });
    }
  }
  return [...running, ...shells.values()];
}

/** Commands that the member waits for now and that have run for the limit, waits for an approval not counted. One that it left behind, a server or
 * one whose wait ran out, is not what holds it up. */
export const longCommands = (m: Pick<Member, "calls" | "waits" | "asking">, now: number, minutes: number) =>
  (m.asking ? [] : commandsOf(m.calls, now)).map((c) => ({ ...c, ran: c.until - c.since - overlap(c.since, c.until, m.waits) })).filter((c) => minutes && c.until === now && c.ran >= minutes * 60_000).sort((a, b) => a.since - b.since);

/** Tools that have failed `times` or more since they last succeeded. `stuck`: a minute has passed since the failure that reached the limit. */
export function failuresOf(calls: readonly Call[], now: number, times: number) {
  const by = new Map<string, Call[]>();
  for (const c of [...calls].sort((a, b) => (a.end ?? a.start) - (b.end ?? b.start))) {
    if (c.failed) by.set(c.tool, [...(by.get(c.tool) ?? []), c]);
    else if (c.end !== undefined) by.delete(c.tool);
  }
  return [...by].filter(([, f]) => times && f.length >= times).map(([tool, f]) => {
    const at = f[times - 1].end ?? f[times - 1].start;
    return { tool, count: f.length, last: f.at(-1)!, stuck: now >= at + RECOVERY };
  });
}

const min = (ms: number) => Math.floor(ms / 60_000);
const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const some = (list: readonly string[], n: number) => (list.length > n ? `${list.slice(0, n).join(", ")} (+${list.length - n})` : list.join(", "));

/** Every signal the facts hold now, whether or not it was told before. `quote` makes text that somebody else wrote safe to show. */
export function detect(facts: Facts, limits: Limits = LIMITS, quote: (s: string) => string = (s) => s): Signal[] {
  const found: Signal[] = [];
  for (const m of facts.members ?? []) {
    const long = longCommands(m, facts.now, limits.command_minutes)[0];
    const failed = failuresOf(m.calls, facts.now, limits.failures).find((f) => f.stuck);
    const text = long ? (long.command ? `${m.name} has had one command running for ${counted(min(long.ran), "minute")}: \`${quote(long.command)}\`. It may be hanging, or just slow.`
      : `${m.name} is waiting for one of its commands; each has run for ${counted(min(long.ran), "minute")} or more. It may be hanging, or just slow.`)
      : failed ? `${m.name}: ${failed.tool} has failed ${counted(failed.count, "time")} in this turn and did not succeed right after. It may be stuck on it.` : "";
    // One turn of one member is one cause.
    if (text) found.push({ signal: "stuck", level: m.supervisor ? "page" : "wake", key: `stuck:${m.name}`, mark: String(m.turn), about: [m.name], text,
      ...(m.supervisor ? {} : { act: long ? "If it hangs, interrupt it: assign follow_up with now: true." : "If it is stuck, help it: assign follow_up with now: true." }) });
    if (m.silent && limits.silent_minutes && m.silent.ms >= limits.silent_minutes * 60_000) {
      found.push({ signal: "silent", level: m.supervisor ? "page" : "wake", key: `silent:${m.name}`, mark: m.silent.since, about: [m.name],
        text: `${m.name} has shown no sign of life for ${counted(min(m.silent.ms), "minute")}, with no command running and no approval waiting. Its model may have stopped answering${m.supervisor ? "; the turn can be stopped in its chat" : ""}.`,
        ...(m.supervisor ? {} : { act: "If it stays silent, interrupt it: assign follow_up with now: true." }) });
    }
  }
  for (const c of facts.changed ?? []) {
    found.push({ signal: "changed", level: "attach", key: `changed:${c.id}`, mark: String(c.revision), about: [c.id, ...(c.of ? [c.of] : [])],
      text: `The ${c.type} ${c.id} by ${c.member} changed files: ${some(c.files, 3)}. A ${c.type} is meant to leave them alone.`,
      act: c.git ? "Look with git; to undo, assign that to their owner." : "To undo, assign that to their owner." });
  }
  for (const r of facts.returns ?? []) {
    if (!limits.returns || r.times < limits.returns || !r.open || r.said) continue;
    found.push({ signal: "back", level: "attach", key: `back:${r.id}`, mark: "told", about: [r.id], text: `${r.id} has come back ${counted(r.times, "time")}. The ask, the member or the split of work may not fit.`,
      act: "Change the request or the member with assign, or close as cancelled." });
  }
  const waiting = (facts.unclosed ?? []).filter((u) => facts.now - u.since >= limits.unclosed_minutes * 60_000).map((u) => u.id);
  if (limits.unclosed && waiting.length >= limits.unclosed) {
    found.push({ signal: "unclosed", level: "attach", key: "unclosed", mark: "told", about: waiting,
      text: `${counted(waiting.length, "assignment")} ${waiting.length === 1 ? "was" : "were"} reported done over ${counted(limits.unclosed_minutes, "minute")} ago and ${waiting.length === 1 ? "is" : "are"} still open: ${some(waiting, 6)}. ${waiting.length === 1 ? "It" : "They"} may be overlooked.`,
      act: `Check ${waiting.length === 1 ? "its report" : "their reports"}, then close.` });
  }
  return found;
}

/** What has not been told yet. */
export const due = (signals: readonly Signal[], told: Record<string, string>) => signals.filter((s) => told[s.key] !== s.mark);

/** "Finished, not closed" stays quiet until fewer than the limit are left, also when the set grows meanwhile. */
export function rearm(facts: Facts, limits: Limits, told: Record<string, string>): Record<string, string> {
  if (!facts.unclosed || facts.unclosed.filter((u) => facts.now - u.since >= limits.unclosed_minutes * 60_000).length >= limits.unclosed) return told;
  const { unclosed: _, ...rest } = told;
  return rest;
}

/** The lines that ride on one message: the most important first, at most LINES and about CHARS characters. The first is always taken. */
export function fit(signals: readonly Signal[]): { taken: Signal[]; text: string } {
  const taken: Signal[] = [], lines: string[] = [];
  let chars = 0;
  for (const s of [...signals].filter((x) => x.level === "attach").sort((a, b) => ORDER.indexOf(a.signal) - ORDER.indexOf(b.signal))) {
    const text = s.text.length > CHARS ? `${s.text.slice(0, CHARS - 1)}…` : s.text;
    if (taken.length >= LINES || (taken.length && chars + text.length > CHARS)) continue;
    chars += text.length;
    taken.push(s);
    // The limit is on what happened: what to do is never cut off.
    lines.push(`- ${said({ ...s, text })}`);
  }
  return { taken, text: lines.length ? `${HEAD}\n${lines.join("\n")}` : "" };
}
