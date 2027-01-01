// When work is finished, and when it goes nowhere. Capsule judges only what it can see:
// a report's status and whether it lists checks, commits and findings, and worked time. It asks once and stops nobody.
import type { PaseoApi } from "@getpaseo/client";
import type { Compactor } from "./compaction.ts";
import type { Board } from "./core/board.ts";
import { commitsSince } from "./git.ts";
import { readLedger } from "./metrics.ts";
import { tellSeat } from "./staff.ts";
import { openTeam, paseoLocal, unreported, type PaseoLocal, type Work } from "./team.ts";

/** Guesses, not measured: after so many reports by a member without a commit or finding, or hours on one assignment, Capsule asks. */
export const NOTHING_NEW = { reports: 2, hours: 3 };
const ASK = "What did the last two rounds bring? If nothing new, tell the user instead of starting a third.";

const NOTHING = /^\W*(?:(?:none|nothing|n\/?a)(?: (?:checks?|tests?))?|no (?:checks?|tests?))?(?: (?:were |was |have been )?(?:run|ran|done|performed|made))?\W*$/i;
/** What a report claims: `notDone` is its status, `noChecks` that it lists none. */
export const claimOf = (status: string, checks: string | undefined): NonNullable<Work["said"]> =>
  ({ ...(status === "done" ? {} : { notDone: status }), ...(NOTHING.test(checks ?? "") ? { noChecks: true as const } : {}) });

// Words only show the sentence to the supervisor: they are too often about extras, or "0 skipped".
const OPEN = /\b(not (yet )?(been )?(run|ran|checked|tested|verified)|(could not|couldn't|did not|didn't) (run|check|test|verify)|skipped|untested|unverified)\b/i;
const NONE_OPEN = /\b(0|no|none|zero|nothing)\b( \w+){0,3} (skipped|untested|unverified)\b/gi;
export function openSentence(...texts: (string | undefined)[]): string | undefined {
  const found = texts.flatMap((t) => (t ?? "").split(/\n+|(?<=[.!?;])\s+/)).find((s) => OPEN.test(s.replace(NONE_OPEN, "")))?.trim();
  return found && (found.length > 200 ? `${found.slice(0, 200)}…` : found);
}

/** The one refusal of a done report that leaves `checks` out, asked once per request. Any words are an answer, also "none". */
export function checksQuestion(id: string, status: string, checks: string | undefined, work: Work): string | undefined {
  if (status !== "done" || !work.agreed || checks?.trim()) return;
  return `Not sent: ${work.agreed} ${work.agreed === 1 ? "check was" : "checks were"} agreed for ${id} and this report has no checks field. Nothing was saved. Send the whole report again with checks: what was run and what came out, or that none was run and why.`;
}

/** What stands beside a task that is closed with a check left open; "" if nothing is. */
export function openMark(work: Work): string {
  const open = [work.said?.notDone ? "not finished" : "", work.said?.noChecks && work.agreed ? "no checks listed" : ""].filter(Boolean);
  return open.length ? `closed with: ${open.join(", ")}` : "";
}

/** The one refusal of a close, asked once per request. */
export function closeQuestion(id: string, work: Work): string | undefined {
  const mark = openMark(work);
  if (!mark || work.asked) return;
  const why = [work.said?.notDone ? `its report says it is not finished (status ${work.said.notDone})` : "",
    work.said?.noChecks && work.agreed ? `${work.agreed} ${work.agreed === 1 ? "check was" : "checks were"} agreed and its report lists none` : ""].filter(Boolean).join(", and ");
  return `Not closed yet: ${id}: ${why}. What was run, and what came out? Run what is open yourself (read-only), or ask the member with assign follow_up. Closing again goes through, and the board then says "${mark}".`;
}

type Round = { seat: string; /** The assignment and revision: a report sent again has the same. */ report: string; type: string; done: boolean; /** A review or check for a gate. */ sub: boolean;
  found: boolean; /** A review that says nothing on what must change. */ silent: boolean; since: ReturnType<typeof commitsSince>; /** Held for a gate: the line could get lost there. */ held: boolean };
/** How many reports of a member are kept, to know one sent again. */
const KEPT = 10;
/** A member's count starts when it is first given work, so that its first report already has a "since" for its commits. */
export function startCount(board: Board, root: string, seat: string): void {
  const now = paseoLocal(board)?.quiet?.[seat];
  const mark = now?.mark ? undefined : commitsSince(root, seat)?.now;
  if (mark) board.updateLocal((l) => { ((l.paseo as PaseoLocal).quiet ??= {})[seat] = { ...now, n: now?.n ?? 0, mark }; });
}

/** Counts a member's done reports in a row for which Capsule knows that they brought nothing. Returns the question for the supervisor, once until something new comes. */
export function noteRound(board: Board, o: Round): string | undefined {
  const now = paseoLocal(board)?.quiet?.[o.seat];
  const brought = o.found || !!o.since?.own.length;
  // A consult or an incident answers in words, and a gate's verdict is no report to the supervisor: none is a round unless it brought something.
  const round = !o.sub && /^(task|review|maintenance|contract-change|request)$/.test(o.type);
  if (!round && !brought) return;
  const sure = !!now?.mark && !!o.since && !o.since.unmarked && !o.silent;
  const again = o.done && !!now?.reports?.includes(o.report);
  // Anything else ends the row: it is not passed over.
  const counts = o.done && !brought && sure;
  if (counts && again) return;
  const n = counts ? (now?.n ?? 0) + 1 : 0, due = counts && n >= NOTHING_NEW.reports && !now?.asked && !o.held;
  // Without a look at git the old mark is dropped: what follows cannot be told from it.
  const mark = o.sub ? now?.mark : o.since?.now;
  const reports = o.done ? [...(now?.reports ?? []).filter((r) => r !== o.report), o.report].slice(-KEPT) : now?.reports;
  const next = { n, ...((!brought && now?.asked) || due ? { asked: true as const } : {}), ...(mark ? { mark } : {}), ...(reports ? { reports } : {}) };
  board.updateLocal((l) => { ((l.paseo as PaseoLocal).quiet ??= {})[o.seat] = next; });
  if (due) return `Capsule: ${n} done reports in a row by ${o.seat} with no commit found and nothing in the finding fields; the result may be in the report's text. ${ASK}`;
}

/** After a member's turn was counted: asks the supervisor about work that has had its hours. Its assignment goes on. */
export async function askLong(paseo: PaseoApi, compactor: Compactor, root: string, seat: string) {
  const board = openTeam(root), supervisor = board?.local().supervisor;
  if (!board || !supervisor) return;
  for (const text of longWork(board, root, seat)) await compactor.wake(paseo, supervisor, text).catch(() => tellSeat(board, "supervisor", text));
}

/** The questions about assignments of a member that have had too many hours of work, each asked once. */
export function longWork(board: Board, root: string, seat: string): string[] {
  const asked = paseoLocal(board)?.asked_long ?? [];
  const open = unreported(board, seat).filter((r) => !asked.includes(r.id));
  if (!open.length) return [];
  // Worked time: the count leaves out pauses of 5 minutes or more, so waiting, asleep and stopped do not count.
  const ledger = readLedger(root);
  const due = open.filter((r) => (ledger?.jobs[r.id]?.workedMs ?? 0) + (ledger?.bills?.jobs[r.id]?.workedMs ?? 0) >= NOTHING_NEW.hours * 3_600_000);
  if (due.length) board.updateLocal((l) => {
    const p = l.paseo as PaseoLocal, all = [...(p.asked_long ?? []), ...due.map((r) => r.id)];
    // Of the closed ones the latest are kept; an open one stays, or it would be asked about again.
    const still = new Set(board.open().map((r) => r.id)), old = new Set(all.filter((id) => !still.has(id)).slice(-50));
    p.asked_long = all.filter((id) => still.has(id) || old.has(id));
  });
  return due.map((r) => `[notice: ${r.id}] [capsule → supervisor] ${r.id} (${seat}) has had ${NOTHING_NEW.hours} hours of work. ${ASK} Then end your turn.`);
}
