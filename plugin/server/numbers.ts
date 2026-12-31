// Gathers what the numbers of core/metrics.ts come from. The Team view asks every 2 s, so it works from what it has already read
// until a source changed, and it never opens a Copilot log or a findings file.
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./core/board.ts";
import { dayOf } from "./core/ledger.ts";
import { figures, lostClones, type Facts, type Figure, type Figures, type Waits } from "./core/metrics.ts";
import { SLOT, usedSince } from "./core/used.ts";
import { blocking } from "./gates.ts";
import { countNew, hasUnread, isCatchingUp, memberOf, readLedger } from "./metrics.ts";
import type { UsedView } from "../shared/team.ts";
import { PERIOD, usedView, weekLine } from "./used.ts";

const stamp = (path: string) => { try { const s = statSync(path); return `${s.mtimeMs}:${s.size}`; } catch { return ""; } };
const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

type Requests = { offset: number; first?: number; intervals: [number, number][]; /** Requests the supervisor answered or passed on. */ answered: number };
const requests = new Map<string, Requests>();

/** The answered requests on record, reading only the lines that are new. */
function waitsOf(root: string): (Waits & { answered: number }) | undefined {
  const path = join(root, ".team", "run", "permissions.jsonl");
  let size: number;
  try { size = statSync(path).size; } catch { return undefined; }
  let seen = requests.get(root);
  if (!seen || size < seen.offset) requests.set(root, seen = { offset: 0, intervals: [], answered: 0 });
  if (size > seen.offset) {
    const bytes = Buffer.alloc(size - seen.offset), file = openSync(path, "r");
    try { readSync(file, bytes, 0, bytes.length, seen.offset); } finally { closeSync(file); }
    const end = bytes.lastIndexOf(10) + 1;
    seen.offset += end;
    for (const line of bytes.toString("utf8", 0, end).split("\n")) {
      if (seen.first !== undefined && !line.includes('"by":"user"') && !line.includes('"by":"supervisor"')) continue;
      let l: { at?: string; by?: string; waited_ms?: number; why?: string; again?: boolean };
      try { l = JSON.parse(line); } catch { continue; }
      const at = Date.parse(l?.at ?? ""), waited = Number(l?.waited_ms) || 0;
      if (!at) continue;
      seen.first = Math.min(seen.first ?? Infinity, at - waited);
      if (l.by === "user" && waited > 0) seen.intervals.push([at - waited, at]);
      if (l.by === "supervisor" && l.why && !l.again) seen.answered++;
    }
  }
  return seen.first === undefined ? undefined : { first: seen.first, intervals: seen.intervals, answered: seen.answered };
}

/** How many requests the supervisor answered, and what its turns for them cost; null where that is not known. */
export function askedOf(root: string, answered: number): Sums["asked"] {
  if (!answered) return undefined;
  const ledger = readLedger(root), sum = ledger?.decided;
  return { n: answered, aiu: sum && !sum.unpriced && !ledger.uncounted.supervisor ? sum.nano / 1e9 : null };
}

const headers = new Map<string, { stamp: string; times: [string, number][] }>();

/** The time of the last report, by assignment, from the headers in .team/out. */
function reportsOf(root: string): Map<string, number> {
  const dir = join(root, ".team", "out"), last = new Map<string, number>();
  let names: string[];
  try { names = readdirSync(dir); } catch { return last; }
  for (const name of names) {
    const id = /^(A-\d+)-(?!.*(?:-text\d+|findings)\.md$).*\.md$/.exec(name)?.[1];
    if (!id) continue;
    const path = join(dir, name), now = stamp(path);
    let seen = headers.get(path);
    if (seen?.stamp !== now) {
      const times = [...(read(path) ?? "").matchAll(/^# (A-\d+) r\d+ [^\n]*\((\d{4}-\d\d-\d\dT[\d:.]+Z)\)\r?$/gm)].map((m): [string, number] => [m[1], Date.parse(m[2])]);
      headers.set(path, seen = { stamp: now, times });
    }
    for (const [of, at] of seen.times) if (of === id && at > (last.get(id) ?? 0)) last.set(id, at);
  }
  return last;
}

const used = new Map<string, { key: string; view: UsedView | undefined; line: string }>();

/** What the team used lately, for the views and the lookup. Summed again only when a source changed or the period moved on by a slot: the Team view asks every 2 s. */
export function usedOf(root: string, board: Board, now = Date.now()) {
  const found = isCatchingUp(root), copies = board.copies();
  const key = JSON.stringify([stamp(join(root, ".team", "run", "metrics.json")), outOf(root), stamp(board.path), Object.keys(copies), Math.floor(now / SLOT), found]);
  let seen = used.get(root);
  if (seen?.key !== key) {
    const ledger = readLedger(root), since = now - PERIOD.days * 86_400_000;
    // What a log has beyond what is read is in no figure yet: it is read now.
    const unread = !found && !!ledger && hasUnread(ledger);
    if (unread) void countNew(root).catch((e) => console.error("[capsule] the logs were not counted:", e));
    const counting = found || unread;
    let use = ledger && usedSince(ledger, since);
    if (ledger && use) {
      const members = board.members().map((m) => m.name), reports = reportsOf(root);
      // The time a clone was removed is not kept: its report's time stands in, so one removed long ago drops out.
      const gone = lostClones({ rows: board.rows(), reports, memberOf: (name) => memberOf(board, name, copies, members), ledger })
        .filter((r) => !copies[r.seat] && reports.get(r.id)! >= Math.max(since, ledger.bills!.used!.from)).map((r) => r.seat);
      if (gone.length) use = usedSince(ledger, since, gone)!;
    }
    // Not kept while something is unread: the next look says what is left.
    used.set(root, seen = { key: unread ? "" : key, view: use && usedView(use, counting), line: weekLine(use, counting) });
  }
  return seen;
}

function factsOf(root: string, board: Board, waits: Waits | undefined): Facts {
  const members = board.members().map((m) => m.name), copies = board.copies();
  return {
    rows: board.rows(), members, memberOf: (name) => memberOf(board, name, copies, members),
    ledger: readLedger(root), counting: isCatchingUp(root), reports: reportsOf(root), waits, now: Date.now(),
  };
}

export function metricsOf(root: string, board: Board): Omit<Figures, "reviewSpent" | "withReviews"> & { used?: UsedView } {
  const { reviewSpent: _, withReviews: __, ...page } = figures({
    ...factsOf(root, board, waitsOf(root)),
    // The gate takes a file it cannot read to block; here that would be a problem nobody reported.
    blocks: (path) => (read(join(root, path)) === undefined ? undefined : blocking(board, path)),
  });
  const { view } = usedOf(root, board);
  return { ...page, ...(view ? { used: view } : {}) };
}

/** How long one look at .team/out is good for. */
export const OUT = { everyMs: 10_000 };
const out = new Map<string, { at: number; stamp: string }>();

/** Changes when a report or findings file does. No file is opened. */
function outOf(root: string): string {
  const seen = out.get(root);
  if (seen && Date.now() - seen.at < OUT.everyMs) return seen.stamp;
  const dir = join(root, ".team", "out"), hash = createHash("sha1");
  try {
    for (const name of readdirSync(dir)) hash.update(`${name}:${stamp(join(dir, name))};`);
  } catch { /* no report yet */ }
  const now = { at: Date.now(), stamp: hash.digest("hex").slice(0, 12) };
  out.set(root, now);
  return now.stamp;
}

export type Spent = { aiu: Figure; workedMs: Figure; usd?: Figure; reviews?: boolean };
/** The few sums the Team view shows. `version` changes with anything the Metrics page shows. */
export type Sums = { version: string; since: number | null; jobs: number; total: Figure; perJob: Figure; waits: Figure; priced: boolean; usd?: { total: Figure; perJob: Figure }; asked?: { n: number; aiu: number | null }; /** The line under the entry. */ week?: string };
type Summed = { sums: Sums; spent: Map<string, Spent> };
const sums = new Map<string, Summed & { key: string; /** With what was used lately. */ shown?: Summed }>();

export function sumsOf(root: string, board: Board): Summed {
  const waits = waitsOf(root), run = join(root, ".team", "run");
  const key = JSON.stringify([outOf(root), stamp(board.path), stamp(join(run, "metrics.json")), stamp(join(root, ".team", "team.toml")), board.copies(), waits?.intervals.length, waits?.answered, waits?.first, isCatchingUp(root), dayOf(Date.now())]);
  let now = sums.get(root);
  if (now?.key !== key) {
    const f = figures(factsOf(root, board, waits));
    sums.set(root, now = {
      key,
      sums: { version: createHash("sha1").update(key).digest("hex").slice(0, 12), since: f.since, jobs: f.jobs.finished, total: f.cost.total, perJob: f.cost.perJob, waits: f.waits.times, priced: f.cost.priced, ...(f.cost.usd ? { usd: { total: f.cost.usd.total, perJob: f.cost.usd.perJob } } : {}), asked: askedOf(root, waits?.answered ?? 0) },
      spent: new Map([...f.list, ...f.reviewSpent].map((j) => [j.id, { aiu: j.aiu, workedMs: j.workedMs, ...(j.usd ? { usd: j.usd } : {}), ...(f.withReviews.includes(j.id) ? { reviews: true } : {}) }])),
    });
  }
  let week: { line: string; view: UsedView | undefined };
  try { week = usedOf(root, board); } catch (e) {
    console.error("[capsule] what the team used could not be summed:", e);
    return now;
  }
  // The page shows both, so its version changes with them; the same object as long as neither does.
  const version = createHash("sha1").update(JSON.stringify([now.sums.version, week.line, week.view])).digest("hex").slice(0, 12);
  if (now.shown?.sums.version !== version) now.shown = { sums: { ...now.sums, version, week: week.line }, spent: now.spent };
  return now.shown;
}
