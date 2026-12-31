// The numbers of the Metrics page, worked out from the board, the report times, the review results, the answered requests and the count
// in metrics.json. A number that is not known or not complete is null with the reason, never 0 and never part of a total.
import type { Row } from "./board.ts";
import { dayOf, type Bill, type Cell, type Kind, type Ledger } from "./ledger.ts";

/** `why`: why there is no value, or since when the value counts. */
export type Figure = { value: number | null; why?: string };
/** `unjudged`: reviewed, with problems at the first review and no second one, so not part of `of`. */
export type Ratio = { bad: number; of: number; unjudged?: number; why?: string };
export type Waits = { /** Time of the first answered request on record. */ first: number; /** Of the requests the user answered. */ intervals: readonly [number, number][] };

export type Facts = {
  rows: readonly Row[];
  /** Everyone in team.toml, without the supervisor. */ members: readonly string[];
  /** The member a name counts for: a clone's is the member it is a clone of. */ memberOf: (name: string) => string;
  /** Undefined: a later version of Capsule wrote it. */ ledger: Ledger | undefined;
  /** The first count of the logs is still running. */ counting: boolean;
  /** The time of the last report, by assignment. */ reports: ReadonlyMap<string, number>;
  waits: Waits | undefined;
  /** Whether a findings file has a point that must change; undefined if it cannot be read. Without this no review result is judged. */
  blocks?: (path: string) => boolean | undefined;
  now: number;
};

export type Part = { name: string; aiu: number };
export type UsdPart = { name: string; usd: number };
/** `usd`, `usdParts` and their like are there only for a team with a member that is billed in dollars. */
export type Job = { id: string; title: string; seat: string; at: number | null; badReviews: number | null; aiu: Figure; workedMs: Figure; /** Whose cost the job's is. */ parts: Part[]; usd?: Figure; usdParts?: UsdPart[] };
export type MemberFigures = {
  name: string; started: boolean; jobs: number; reviews: number; aiu: Figure; perDay: (number | null)[]; workedMs: Figure; jobsPerDay: number[]; /** Its cost of corrections; 0 where `aiu` is not known. */ corr: number;
  usd?: Figure; usdPerDay?: (number | null)[]; usdCorr?: number; /** All input and output. */ tokens?: Figure; /** The share of the input that was read from the cache. */ cache?: number | null; /** Why it has no cost or tokens. */ note?: string;
};
/** `aiuWhy`, `waitsWhy`: why these days lack the figure. */
export type Span = { jobs: number; aiuPerJob: number | null; aiuWhy?: string; waits: number | null; waitsWhy?: string; secondReview: Ratio; usdPerJob?: number | null };
export type Dollars = {
  total: Figure; perDay: (number | null)[]; perJob: Figure; perJobPerDay: (number | null)[];
  kinds: { kind: Kind; usd: Figure; by: UsdPart[] }[];
  /** From when dollars and tokens are counted, if that is after the team started. */ since?: number;
};
export type Figures = {
  since: number | null; to: number;
  /** The local days from `since` to `to`; every `perDay` goes with them. */ days: string[];
  jobs: { finished: number; perDay: number[]; undated: number; unclosed: number; /** Who finished jobs and is not in `members`: gone, without any cost on record, or unknown (""). */ others: { name: string; perDay: number[] }[] };
  cost: {
    /** False if no member has a price: there is no cost to show. */ priced: boolean;
    total: Figure; perDay: (number | null)[]; perJob: Figure; perJobPerDay: (number | null)[];
    kinds: { kind: Kind; aiu: Figure; by: Part[] }[];
    usd?: Dollars;
  };
  members: MemberFigures[];
  waits: { times: Figure; ms: Figure; perDay: (number | null)[] };
  secondReview: { bad: number; of: number; perDay: Ratio[]; since: number | null };
  list: Job[];
  /** What each closed review or check cost itself, for its row in the Team view; not part of the page. */ reviewSpent: { id: string; aiu: Figure; workedMs: Figure; usd?: Figure }[];
  /** Finished jobs whose sums in `list` have a review or check in them; not part of the page. */ withReviews: string[];
  /** Null until 14 days are on record. */ compare: { last: Span; before: Span } | null;
};

const SUPERVISOR = "supervisor";
const REVIEW_ROW = /^(review|check) (A-\d+)(?: at ([0-9a-f]+))?$/;
const VERDICT = /^closed: (?:passed|findings in (\S+))/;
const CHECK_ROW = /^check A-\d+/;
const NEVER_RAN = /^cancelled: (?:not started|the clone could not be started|(?:.* )?could not be reached)/;

export const aiuOf = (nano: number) => Math.round(nano / 1e6) / 1000;
export const usdOf = (nano: number) => Math.round(nano / 1e3) / 1e6;
const billedProvider = (p: string | undefined) => p === "pi" || p === "claude";
const some = (names: string[]) => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A short date such as "27 Dec". */
const shortDay = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
const from = (day: string) => `counted from ${shortDay(day)} on`;
const unknown = (why: string): Figure => ({ value: null, why });
const known = (value: number, why?: string): Figure => ({ value, ...(why ? { why } : {}) });
const unpricedWhy = (n: number) => `${n} ${n === 1 ? "call has" : "calls have"} no price`;

/** Every local day from the one of `from` to the one of `to`. */
function daysBetween(start: number, end: number): string[] {
  const days: string[] = [], at = new Date(start);
  at.setHours(12, 0, 0, 0);
  for (let day = dayOf(at.getTime()); day <= dayOf(end) && days.length < 4000; at.setDate(at.getDate() + 1), day = dayOf(at.getTime())) days.push(day);
  return days;
}

/** The user's waits without counting a minute twice. */
function merged(intervals: readonly [number, number][]): number {
  let total = 0, end = -Infinity;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (b > end) total += b - Math.max(a, end);
    end = Math.max(end, b);
  }
  return total;
}

/** The review and check results of each job, in the order they were asked: one round per commit. */
function reviewRows(rows: readonly Row[]) {
  const by = new Map<string, { row: Row; kind: string; commit: string }[]>();
  for (const row of rows) {
    const m = row.type === "review" ? REVIEW_ROW.exec(row.summary) : null;
    if (!m) continue;
    const list = by.get(m[2]) ?? [];
    by.set(m[2], list);
    list.push({ row, kind: m[1], commit: m[3] ?? "" });
  }
  return by;
}

/** Whether each round had problems; null if a findings file that could say so cannot be read. */
function rounds(list: { row: Row; kind: string; commit: string }[], blocks: NonNullable<Facts["blocks"]>): (boolean | null)[] {
  const found: { commit: string; kinds: Set<string>; bad: boolean | null }[] = [];
  for (const { row, kind, commit } of list) {
    const m = VERDICT.exec(row.status);
    if (!m) continue;
    let round = commit ? found.find((r) => r.commit === commit) : found.at(-1);
    if (!round || (!commit && (round.commit || round.kinds.has(kind)))) found.push((round = { commit, kinds: new Set(), bad: false }));
    round.kinds.add(kind);
    const bad = m[1] ? blocks(m[1]) : false;
    if (bad) round.bad = true;
    else if (bad === undefined && !round.bad) round.bad = null;
  }
  return found.map((r) => r.bad);
}

/** A clone's report and nothing counted: its log was gone before Capsule read it. `firstDay`: nothing before it is counted. */
export function lostClones(f: Pick<Facts, "rows" | "reports" | "memberOf" | "ledger">, firstDay?: string): Row[] {
  return f.rows.filter((r) => {
    const at = f.reports.get(r.id);
    return at !== undefined && f.memberOf(r.seat) !== r.seat && !f.ledger?.jobs[r.id] && !f.ledger?.bills?.jobs[r.id] && !(firstDay && dayOf(at) < firstDay);
  });
}

export function figures(f: Facts): Figures {
  const ledger = f.ledger;
  const cells = Object.entries(ledger?.days ?? {}).flatMap(([day, seats]) => Object.entries(seats).flatMap(([seat, kinds]) => Object.entries(kinds).map(([kind, c]) => ({ day, seat, kind: kind as Kind, c: c! }))));
  const countedFrom = cells.map((c) => c.day).sort()[0];
  const sessions = Object.values(ledger?.sessions ?? {});
  const bills = ledger?.bills, chats = Object.values(bills?.sessions ?? {}), uncounted = ledger?.uncounted ?? {};
  const billCells = Object.entries(bills?.days ?? {}).flatMap(([day, seats]) => Object.entries(seats).flatMap(([seat, kinds]) => Object.entries(kinds).map(([kind, c]) => ({ day, seat, kind: kind as Kind, c: c! }))));
  /** A member has a chat that is billed in dollars. */
  const billed = (name: string) => chats.some((c) => c.seat === name);
  /** A team with a member that does not run on Copilot: what is not known of it is left out of the totals, and named. */
  const mixed = !!ledger && (chats.length > 0 || Object.keys(uncounted).length > 0);
  // Without `bills` nothing has been counted in dollars yet, so no earlier work can lack them.
  const since0 = bills ? bills.since : f.now;
  const firstDay = [countedFrom, billCells.filter((c) => billed(c.seat)).map((c) => c.day).sort()[0]].filter((d): d is string => !!d).sort()[0];

  const finished = f.rows.filter((r) => r.type === "task" && /^done\b/.test(r.status)).map((r) => ({ row: r, at: f.reports.get(r.id) ?? null, seat: f.memberOf(r.seat) }));
  const reviews = reviewRows(f.rows);
  const closedReviews = f.rows.filter((r) => r.type === "review" && /^(done|closed)\b/.test(r.status));
  const reviewSeats = closedReviews.filter((r) => !CHECK_ROW.test(r.summary)).map((r) => f.memberOf(r.seat));
  const workedOn = new Set([...closedReviews, ...f.rows.filter((r) => f.reports.has(r.id))].map((r) => f.memberOf(r.seat)).concat(finished.map((j) => j.seat)));
  const jobCells = (id: string) => [ledger?.jobs[id], bills?.jobs[id]].filter((c) => !!c);
  const lost = lostClones(f, firstDay);
  const lacking = (some: readonly Row[]) => some.length
    ? `without a clone's work on ${some.slice(0, 3).map((r) => r.id).join(", ")}${some.length > 3 ? ` and ${some.length - 3} more` : ""}`
    : undefined;
  const lostDays = new Set(lost.map((r) => dayOf(f.reports.get(r.id)!)));

  const times = [f.waits?.first, ...finished.map((j) => j.at)].filter((x): x is number => typeof x === "number");
  // A day with counted turns and nothing else on record before it starts the page at its first minute.
  if (firstDay && !times.some((x) => dayOf(x) <= firstDay)) times.push(new Date(`${firstDay}T00:00:00`).getTime());
  const since = times.length ? Math.min(...times) : null;
  const days = since === null ? [] : daysBetween(since, f.now);

  // Why the cost or the time of a member is not known, if it is not.
  const names = [...new Set([...f.members, SUPERVISOR, ...cells.map((c) => c.seat), ...sessions.map((s) => s.seat), ...chats.map((c) => c.seat), ...Object.keys(uncounted)])];
  /** A provider Capsule cannot count. */
  const other = (name: string) => (uncounted[name] && !billedProvider(uncounted[name]) ? uncounted[name] : undefined);
  // The supervisor hands out every assignment, so it has worked wherever there is one.
  const worked = (name: string) => (name === SUPERVISOR ? f.rows.length > 0 : workedOn.has(name));
  /** Whether the member has a report of the time dollars are counted. */
  const workedSince = (name: string) => since0 === 0 ? worked(name)
    : [...f.reports].some(([id, at]) => at >= since0 && (name === SUPERVISOR || f.rows.some((r) => r.id === id && f.memberOf(r.seat) === name)));
  /** There are dollars to show: a chat is billed in them, or should have been. */
  const dollars = chats.length > 0 || Object.entries(uncounted).some(([name, p]) => billedProvider(p) && workedSince(name));
  /** Why the log of a member is not all there: then its time is not known, nor its cost. `hasWorked`: whether there is work a log should show. */
  const logGap = (name: string, hasWorked: (name: string) => boolean = workedSince): string | undefined => {
    const provider = other(name);
    if (provider) return `${name} runs on ${provider}, which gives no price`;
    const mine = sessions.filter((s) => s.seat === name), theirs = chats.filter((c) => c.seat === name);
    if (mine.some((s) => s.missing) || theirs.some((c) => c.missing && c.ended)) return `no log for ${name}`;
    if (billedProvider(uncounted[name])) return !theirs.length && hasWorked(name) ? `no log for ${name}` : undefined;
    if (!mine.length && !theirs.length && !cells.some((c) => c.seat === name) && worked(name)) return `no log for ${name}`;
  };
  /** Its work is billed in dollars, so of its time too only what came after `since0` is counted. */
  const inBills = (name: string) => billed(name) || billedProvider(uncounted[name]);
  /** A member whose cost, if any, is in dollars alone. */
  const noAiu = (name: string) => (billed(name) || billedProvider(uncounted[name])) && !sessions.some((s) => s.seat === name) && !cells.some((c) => c.seat === name);
  const sum = (list: readonly { c: Cell }[]) => list.reduce((a, { c }) => ({ nano: a.nano + c.nano, workedMs: a.workedMs + c.workedMs, unpriced: a.unpriced + c.unpriced }), { nano: 0, workedMs: 0, unpriced: 0 });
  const billSum = (list: readonly { c: Bill }[]) => list.reduce((a, { c }) => ({ usd: a.usd + c.usd, input: a.input + c.input, cached: a.cached + c.cached, output: a.output + c.output, workedMs: a.workedMs + c.workedMs, unpriced: a.unpriced + c.unpriced, untold: a.untold + c.untold, stopped: a.stopped + (c.stopped ?? 0) }), { usd: 0, input: 0, cached: 0, output: 0, workedMs: 0, unpriced: 0, untold: 0, stopped: 0 });
  /** Why the AIU of a member are not known. In a team of Copilot alone, a call without a price is told where the sum is. */
  const aiuGap = (name: string): string | undefined => {
    if (noAiu(name)) return other(name) ? logGap(name) : undefined;
    const unpriced = mixed ? sum(cells.filter((c) => c.seat === name)).unpriced : 0;
    return logGap(name) ?? (unpriced ? `${name}: ${unpricedWhy(unpriced)}` : undefined);
  };
  const usdGap = (name: string): string | undefined => {
    const gap = logGap(name);
    if (gap) return gap;
    // Claude Code's dollars come from Paseo's total of a chat: turns ran and none, or no further one, came.
    const turns = (c: (typeof chats)[number]) => Object.values(c.waiting ?? {}).reduce((a, n) => a + n, 0);
    if (chats.some((c) => c.seat === name && c.provider === "claude" && turns(c) >= (c.usd === undefined ? 1 : 3))) return `Paseo gives no dollar total for ${name}`;
    const unpriced = billSum(billCells.filter((c) => c.seat === name)).unpriced;
    return unpriced ? `${name}: ${unpricedWhy(unpriced)}` : undefined;
  };
  /** What the dollars of a member, known as far as they go, still leave out: in the whole, or in the jobs asked about. */
  const usdMissing = (name: string, ids?: readonly string[]): string[] => {
    const stopped = ids ? 0 : billSum(billCells.filter((c) => c.seat === name)).stopped;
    const open = chats.some((c) => c.seat === name && c.provider === "claude" && c.waiting && c.usd !== undefined && (!ids || ids.some((id) => Object.hasOwn(c.waiting!, id))));
    return [
      ...(stopped ? [`without ${stopped} stopped ${stopped === 1 ? "call" : "calls"} of ${name}`] : []),
      ...(open ? [`without a turn of ${name} that has no dollar total yet`] : []),
    ];
  };
  const gaps = new Map(names.map((n) => [n, aiuGap(n)]));
  const dollarGaps = new Map(names.map((n) => [n, billed(n) || billedProvider(uncounted[n]) || other(n) ? usdGap(n) : undefined]));
  const timeGaps = new Map(names.map((n) => [n, logGap(n, worked)]));
  const priced = !ledger || sessions.length > 0 || !(Object.keys(uncounted).length || chats.length);
  // A team with no price at all never counts anything, so its providers are the reason.
  const nothing = !ledger ? "counted by a newer Capsule" : f.counting ? "still being counted" : !cells.length && priced ? "nothing counted yet" : undefined;
  /** What a total of the team leaves out, and the reason there is none. */
  const without = (of: Map<string, string | undefined>) => {
    const out = names.filter((n) => of.get(n));
    return { out: new Set(out), why: out.length ? `without ${some(out)}` : undefined, reasons: [...new Set(out.map((n) => of.get(n)!))].join("; ") || undefined };
  };
  const left = mixed ? without(gaps) : { out: new Set<string>(), why: undefined, reasons: undefined };
  const aiuCells = cells.filter((c) => !left.out.has(c.seat));
  const teamGap = nothing ?? (mixed ? (aiuCells.length || !left.out.size ? undefined : left.reasons) : [...new Set([...gaps.values()].filter(Boolean))].join("; ") || undefined);

  const money = (list: readonly { c: Cell }[], gap: string | undefined, why?: string): Figure => {
    const total = sum(list);
    return gap ? unknown(gap) : total.unpriced ? unknown(unpricedWhy(total.unpriced)) : known(aiuOf(total.nano), why);
  };
  const perDay = (list: readonly { day: string; c: Cell }[], gap: string | undefined) => days.map((day) => (day < (countedFrom ?? "") ? null : money(list.filter((x) => x.day === day), gap).value));

  // Jobs that ended before the first counted day have no cost on record, so they stay out of the average.
  const early = countedFrom ? finished.filter((j) => j.at !== null && dayOf(j.at) < countedFrom) : [];
  const partly = early.length ? from(countedFrom!) : undefined;
  const short = [partly, lacking(lost)].filter(Boolean).join("; ") || undefined;
  const teamShort = [short, left.why].filter(Boolean).join("; ") || undefined;
  const total = money(aiuCells, teamGap, teamShort);
  const counted = finished.length - early.length;
  const perJob = counted < 5 ? unknown("from 5 finished jobs on") : total.value === null ? unknown(total.why!) : known(Math.round((total.value / counted) * 1000) / 1000, teamShort);
  const teamPerDay = perDay(aiuCells, teamGap);
  const jobsPerDay = days.map((day) => finished.filter((j) => j.at !== null && dayOf(j.at) === day).length);
  const jobsBy = (name: string) => days.map((day) => finished.filter((j) => j.seat === name && j.at !== null && dayOf(j.at) === day).length);
  const perJobOn = (i: number, each: (number | null)[], counts = jobsPerDay) => (each[i] === null || !counts[i] || lostDays.has(days[i]!) ? null : Math.round((each[i]! / counts[i]!) * 1000) / 1000);

  const byMember = (list: readonly { seat: string; c: Cell }[]): Part[] => {
    const nano = new Map<string, number>();
    for (const { seat, c } of list) nano.set(seat, (nano.get(seat) ?? 0) + c.nano);
    return [...nano].flatMap(([name, n]) => (n ? [{ name, aiu: aiuOf(n) }] : []));
  };
  const usdByMember = (list: readonly { seat: string; c: Bill }[]): UsdPart[] => {
    const nano = new Map<string, number>();
    for (const { seat, c } of list) nano.set(seat, (nano.get(seat) ?? 0) + c.usd);
    return [...nano].flatMap(([name, n]) => (n ? [{ name, usd: usdOf(n) }] : []));
  };

  const reviewed = !!f.rows.some((r) => r.type === "review" && VERDICT.test(r.status));
  const kindsOf = (["work", "sup", "corr", "review"] as const)
    .filter((kind) => kind === "work" || kind === "sup" || reviewed || cells.some((c) => c.kind === kind && (c.c.nano || c.c.unpriced)) || billCells.some((c) => c.kind === kind && (c.c.usd || c.c.unpriced)));
  const kinds = kindsOf.map((kind) => {
    const mine = aiuCells.filter((c) => c.kind === kind), aiu = money(mine, teamGap, teamShort);
    return { kind, aiu, by: aiu.value === null ? [] : byMember(mine) };
  });

  // Dollars: what is counted of them starts at `since0`, and only jobs finished from then on are averaged.
  const usdLeft = without(dollarGaps);
  const usdCells = billCells.filter((c) => billed(c.seat) && !usdLeft.out.has(c.seat));
  const usdFrom = since0 ? dayOf(since0) : firstDay;
  const usdNothing = f.counting ? "still being counted" : undefined;
  const usdTeamGap = usdNothing ?? (usdCells.length ? undefined : usdLeft.reasons ?? "nothing counted yet");
  const usdShort = [lacking(lost), usdLeft.why, ...names.filter((n) => billed(n) && !usdLeft.out.has(n)).flatMap((n) => usdMissing(n))].filter(Boolean).join("; ") || undefined;
  const price = (list: readonly { c: Bill }[], gap: string | undefined, why?: string): Figure => (gap ? unknown(gap) : known(usdOf(billSum(list).usd), why));
  const usdPerDay = (list: readonly { day: string; c: Bill }[], gap: string | undefined) => days.map((day) => (day < (usdFrom ?? "") ? null : price(list.filter((x) => x.day === day), gap).value));
  const teamUsdPerDay = usdPerDay(usdCells, usdTeamGap);
  const usdTotal = price(usdCells, usdTeamGap, usdShort);
  const usdJobs = finished.filter((j) => !since0 || (j.at !== null && j.at >= since0));
  const usdJobsPerDay = days.map((day) => usdJobs.filter((j) => j.at !== null && dayOf(j.at) === day).length);
  const usd: Dollars | undefined = dollars ? {
    total: usdTotal, perDay: teamUsdPerDay,
    perJob: usdJobs.length < 5 ? unknown("from 5 finished jobs on") : usdTotal.value === null ? unknown(usdTotal.why!) : known(Math.round((usdTotal.value / usdJobs.length) * 1e4) / 1e4, usdShort),
    perJobPerDay: days.map((_, i) => perJobOn(i, teamUsdPerDay, usdJobsPerDay)),
    kinds: kindsOf.map((kind) => {
      const mine = usdCells.filter((c) => c.kind === kind), figure = price(mine, usdTeamGap, usdShort);
      return { kind, usd: figure, by: figure.value === null ? [] : usdByMember(mine) };
    }),
    ...(since0 && since !== null && since < since0 ? { since: since0 } : {}),
  } : undefined;

  const jobOf = (j: (typeof finished)[number]): Job => {
    const list = reviews.get(j.row.id) ?? [];
    // A cancelled review may have worked before it was cancelled.
    const asked = list.filter((x) => !NEVER_RAN.test(x.row.status));
    const own = jobCells(j.row.id).length > 0;
    const verdicts = f.blocks ? rounds(list, f.blocks) : [null];
    const workers = [j.seat, ...asked.map((x) => f.memberOf(x.row.seat))];
    const missed = !own ? (j.at !== null && firstDay && dayOf(j.at) < firstDay ? from(firstDay) : "no cost of its own was counted")
      : asked.some((x) => lost.includes(x.row) || (VERDICT.test(x.row.status) && !jobCells(x.row.id).length)) ? "a review of it was not counted" : undefined;
    const gapIn = (of: Map<string, string | undefined>) => nothing ?? workers.map((n) => of.get(n)).find(Boolean) ?? missed;
    const ids = [j.row.id, ...list.map((x) => x.row.id)];
    const whose = [{ id: j.row.id, seat: j.seat }, ...list.map((x) => ({ id: x.row.id, seat: f.memberOf(x.row.seat) }))];
    const spent = sum(ids.flatMap((id) => (ledger?.jobs[id] ? [{ c: ledger.jobs[id] }] : [])));
    const other = billSum(ids.flatMap((id) => (bills?.jobs[id] ? [{ c: bills.jobs[id] }] : [])));
    const gap = gapIn(gaps);
    const before = since0 && workers.some(inBills) && ((j.at !== null && j.at < since0) || ids.some((id) => bills?.partial?.[id]));
    const time = gapIn(timeGaps) ?? (before ? from(dayOf(since0)) : undefined);
    const none = workers.every(noAiu) && !ids.some((id) => ledger?.jobs[id]);
    const parts = gap || spent.unpriced || none ? [] : byMember(whose.flatMap(({ id, seat }) => (ledger?.jobs[id] ? [{ seat, c: ledger.jobs[id] }] : [])));
    let inDollars: Pick<Job, "usd" | "usdParts"> = {};
    if (dollars) {
      const why = !workers.some(billed) && !workers.some((n) => dollarGaps.get(n)) ? null
        : since0 && ((j.at !== null && j.at < since0) || ids.some((id) => bills!.partial?.[id])) ? from(dayOf(since0)) : gapIn(dollarGaps);
      const note = why === null ? undefined : [other.stopped ? `without ${other.stopped} stopped ${other.stopped === 1 ? "call" : "calls"}` : undefined, ...[...new Set(workers)].flatMap((n) => usdMissing(n, ids))].filter(Boolean).join("; ") || undefined;
      inDollars = why === null ? { usd: { value: null }, usdParts: [] } : {
        usd: why ? unknown(why) : known(usdOf(other.usd), note),
        usdParts: why ? [] : usdByMember(whose.flatMap(({ id, seat }) => (bills?.jobs[id] ? [{ seat, c: bills.jobs[id] }] : []))),
      };
    }
    return {
      id: j.row.id, title: j.row.summary.slice(0, 300), seat: j.seat, at: j.at, badReviews: verdicts.includes(null) ? null : verdicts.filter(Boolean).length, parts,
      aiu: none && !nothing ? { value: null } : gap ? unknown(gap) : spent.unpriced ? unknown(unpricedWhy(spent.unpriced)) : known(aiuOf(spent.nano)),
      workedMs: time ? unknown(time) : known(spent.workedMs + other.workedMs),
      ...inDollars,
    };
  };
  const list = finished.map(jobOf).sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || (a.id < b.id ? 1 : -1));

  const judged = f.blocks ? finished.flatMap((j) => {
    const [first, second] = rounds(reviews.get(j.row.id) ?? [], f.blocks!);
    if (second !== undefined) return [{ at: j.at, bad: second }];
    if (first === undefined) return [];
    // Problems in the first review and no second one: how it went is not known.
    return [{ at: j.at, bad: first, ...(first ? { open: true } : {}) }];
  }) : [];
  const ratio = (some: typeof judged): Ratio => {
    const done = some.filter((x) => !x.open), read = done.filter((x) => x.bad !== null), unread = done.length - read.length;
    const unjudged = some.length - done.length;
    return { bad: read.filter((x) => x.bad).length, of: read.length, ...(unjudged ? { unjudged } : {}), ...(unread ? { why: `the findings of ${unread} ${unread === 1 ? "job" : "jobs"} could not be read` } : {}) };
  };
  const verdicts = f.rows.flatMap((r) => (r.type === "review" && REVIEW_ROW.test(r.summary) && VERDICT.test(r.status) ? [f.reports.get(r.id) ?? Infinity] : []));
  const firstReview = Math.min(...verdicts);

  const members = names.map((name): MemberFigures => {
    const mine = cells.filter((c) => c.seat === name), theirBills = billCells.filter((c) => c.seat === name);
    const gap = nothing ?? gaps.get(name), time = nothing ?? timeGaps.get(name);
    const notAiu = noAiu(name) && !other(name);
    const theirs = [notAiu ? undefined : partly, lacking(lost.filter((r) => f.memberOf(r.seat) === name))].filter(Boolean).join("; ") || undefined;
    const started = mine.length > 0 || sessions.some((s) => s.seat === name) || billed(name) || !!uncounted[name] || (name !== SUPERVISOR && workedOn.has(name));
    const aiu: Figure = notAiu ? { value: null } : money(mine, gap, theirs);
    const inDollars = (): Partial<MemberFigures> => {
      if (!mixed) return {};
      const spent = billSum(theirBills), lacks = timeGaps.get(name);
      const tokens: Figure = lacks || !theirBills.length ? { value: null }
        : spent.untold ? unknown("tokens of some calls are not known") : known(spent.input + spent.output);
      const counts = { tokens, cache: tokens.value === null || !spent.input ? null : spent.cached / spent.input };
      const provider = other(name);
      if (provider) return { ...counts, note: `cost and tokens not shown: ${provider} is not counted` };
      if (!dollars || (!billed(name) && !billedProvider(uncounted[name]))) return counts;
      const figure = price(theirBills, usdNothing ?? dollarGaps.get(name), usdMissing(name).join("; ") || undefined);
      return {
        ...counts, usd: figure, usdPerDay: usdPerDay(theirBills, figure.value === null ? figure.why : undefined),
        usdCorr: figure.value === null ? 0 : usdOf(billSum(theirBills.filter((c) => c.kind === "corr")).usd),
      };
    };
    const workedBefore = since0 && inBills(name) && (chats.some((c) => c.seat === name && c.old)
      || [...f.reports].some(([id, at]) => at < since0 && (name === SUPERVISOR || f.rows.some((r) => r.id === id && f.memberOf(r.seat) === name))));
    return {
      name, started,
      jobs: finished.filter((j) => j.seat === name).length, reviews: reviewSeats.filter((s) => s === name).length,
      aiu, perDay: notAiu ? days.map(() => null) : perDay(mine, gap),
      workedMs: time ? unknown(time) : known(sum(mine).workedMs + billSum(theirBills).workedMs, [theirs, workedBefore ? from(dayOf(since0)) : undefined].filter(Boolean).join("; ") || undefined),
      jobsPerDay: jobsBy(name),
      corr: aiu.value === null ? 0 : aiuOf(sum(mine.filter((c) => c.kind === "corr")).nano),
      ...inDollars(),
    };
  });

  const waitFrom = f.waits ? dayOf(f.waits.first) : undefined;
  const waited = f.waits?.intervals ?? [];
  const jobStart = finished.flatMap((j) => (j.at === null ? [] : [dayOf(j.at)])).sort()[0];
  const waitWhy = waitFrom && jobStart && jobStart < waitFrom ? from(waitFrom) : undefined;
  const noWaits = "no record of approvals yet";
  const waits = {
    times: f.waits ? known(waited.length, waitWhy) : unknown(noWaits),
    ms: f.waits ? known(merged(waited), waitWhy) : unknown(noWaits),
    perDay: days.map((day) => (!waitFrom || day < waitFrom ? null : waited.filter(([a]) => dayOf(a) === day).length)),
  };

  const span = (some: string[]): Span => {
    const inSpan = (at: number | null) => at !== null && some.includes(dayOf(at));
    const jobs = finished.filter((j) => inSpan(j.at)).length;
    const costs = some.map((d) => teamPerDay[days.indexOf(d)]);
    const costed = !!jobs && !some.some((d) => lostDays.has(d)) && !costs.some((c) => c === null);
    // Why these days lack a figure, from these days only. A member's gap has no date, so it is not given as theirs.
    const aiuWhy = costed || !jobs ? undefined
      : nothing ?? (countedFrom && some[0] < countedFrom ? from(countedFrom)
        : lacking(lost.filter((r) => some.includes(dayOf(f.reports.get(r.id)!)))) ?? money(aiuCells.filter((c) => some.includes(c.day)), undefined).why);
    const recorded = !!waitFrom && some[0] >= waitFrom;
    const usdCosts = some.map((d) => teamUsdPerDay[days.indexOf(d)]!), usdDone = usdJobs.filter((j) => inSpan(j.at)).length;
    return {
      jobs,
      aiuPerJob: costed ? Math.round((costs.reduce((a, c) => a! + c!, 0)! / jobs) * 1000) / 1000 : null,
      ...(dollars ? { usdPerJob: usdDone && !some.some((d) => lostDays.has(d)) && !usdCosts.some((c) => c === null) ? Math.round((usdCosts.reduce((a, c) => a! + c!, 0)! / usdDone) * 1e4) / 1e4 : null } : {}),
      ...(aiuWhy ? { aiuWhy } : {}),
      waits: recorded ? waited.filter(([a]) => inSpan(a)).length : null,
      ...(recorded ? {} : { waitsWhy: waitFrom ? from(waitFrom) : noWaits }),
      secondReview: ratio(judged.filter((x) => inSpan(x.at))),
    };
  };

  return {
    since, to: f.now, days,
    jobs: {
      finished: finished.length, perDay: jobsPerDay, undated: finished.filter((j) => j.at === null).length,
      unclosed: f.rows.filter((r) => r.type === "task" && /^reported\b/.test(r.status)).length,
      others: [...new Set(finished.map((j) => j.seat))].filter((n) => !names.includes(n)).map((name) => ({ name, perDay: jobsBy(name) })),
    },
    cost: { priced, total, perDay: teamPerDay, perJob, perJobPerDay: days.map((_, i) => perJobOn(i, teamPerDay)), kinds, ...(usd ? { usd } : {}) },
    members, waits,
    secondReview: { ...ratio(judged), perDay: days.map((day) => ratio(judged.filter((x) => x.at !== null && dayOf(x.at) === day))), since: Number.isFinite(firstReview) ? firstReview : null },
    list,
    withReviews: finished.filter((j) => reviews.get(j.row.id)?.some((x) => jobCells(x.row.id).length)).map((j) => j.row.id),
    reviewSpent: closedReviews.map((r) => {
      const own = ledger?.jobs[r.id], theirs = bills?.jobs[r.id], name = f.memberOf(r.seat);
      const missed = jobCells(r.id).length ? undefined : "no cost of its own was counted";
      const gap = nothing ?? gaps.get(name) ?? missed;
      const early = since0 && inBills(name) && ((f.reports.get(r.id) ?? since0) < since0 || bills?.partial?.[r.id]);
      const time = nothing ?? timeGaps.get(name) ?? missed ?? (early ? from(dayOf(since0)) : undefined);
      return {
        id: r.id,
        aiu: noAiu(name) && !nothing ? { value: null } : gap ? unknown(gap) : own?.unpriced ? unknown(unpricedWhy(own.unpriced)) : known(aiuOf(own?.nano ?? 0)),
        workedMs: time ? unknown(time) : known((own?.workedMs ?? 0) + (theirs?.workedMs ?? 0)),
        ...(dollars && billed(name) && !dollarGaps.get(name) && theirs ? { usd: known(usdOf(theirs.usd)) } : {}),
      };
    }),
    compare: days.length >= 14 ? { last: span(days.slice(-7)), before: span(days.slice(-14, -7)) } : null,
  };
}
