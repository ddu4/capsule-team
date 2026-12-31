// What the Metrics page and its entry say, worked out from what the server sends: the words, which parts show, and how long each bar is.
// No number is computed here beyond how to write it.
import { aiu, clock, dateOf, duration, money, stamp } from "../shared/format.ts";
import type { Figure, MetricsPage, MetricsSums } from "../shared/team";

export const DASH = "–";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export { aiu, duration, money };
/** How many days the bars go back, and up to how many of them say their numbers. */
export const SHOWN = 14, LABELLED = 7;
export const FIRST_JOBS = 6, MORE_JOBS = 50;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** For a number over a narrow bar: "$0.39" would be cut off on a phone. */
const short = (n: number) => (n >= 9.95 ? `$${Math.round(n)}` : n >= 0.995 ? `$${n.toFixed(1)}` : n > 0 && n < 0.005 ? "<1¢" : `${Math.round(n * 100)}¢`);
export const tokens = (n: number) => (n >= 999_950_000 ? `${(n / 1e9).toFixed(1)}B` : n >= 999_500 ? `${(n / 1e6).toFixed(1)}M` : n >= 999.5 ? `${Math.round(n / 1000)}k` : String(n));
/** A job's cost in the bills it has, each on its own: never added. A 0 beside a cost in the other bill is left out. */
function amounts(a: Figure | undefined, usd: Figure | undefined): string[] {
  const list = [{ n: a?.value, text: (n: number) => `${aiu(n)} AIU` }, { n: usd?.value, text: money }].filter((x) => x.n !== null && x.n !== undefined);
  const some = list.filter((x) => x.n! > 0);
  return (some.length ? some : list.slice(0, 1)).map((x) => x.text(x.n!));
}
/** The working time of a member in the table: one unit, so that the column lines up. */
const hours = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} h` : duration(ms));
const two = (n: number) => String(n).padStart(2, "0");
/** A short date such as "24 Dec". */
export const shortDay = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
const localDay = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const distinct = (list: (string | undefined)[]) => [...new Set(list.filter((x): x is string => !!x))];
const written = (f: Figure, write: (n: number) => string) => (f.value === null ? DASH : write(f.value));

/** `height`: 0 to 1 of the tallest, null where there is no value. `text` is empty where the bars are too narrow for numbers. `parts`: whose, as fractions of the tallest. */
export type Bar = { day: string; text: string; height: number | null; faded: boolean; parts?: Part[] };
/** A member's part of a bar, 0 to 1 of the longest. */
export type Part = { name: string; size: number; hatched?: boolean };
export type Stat = { value: string; unit: string; label: string; /** The same in the other bill. */ second?: string; notes: string[]; bars: Bar[] | null };

type Days = { days: string[]; offset: number; labelled: boolean; faded(i: number): boolean };
function daysOf(page: MetricsPage): Days {
  const offset = Math.max(0, page.days.length - SHOWN), days = page.days.slice(offset);
  return {
    days, offset, labelled: days.length <= LABELLED,
    // With a comparison the week before is pale; without one the days that are only part of a day.
    faded: (i) => (page.compare ? i + offset < page.days.length - 7 : i + offset === 0 || i + offset === page.days.length - 1),
  };
}

/** Bars of the days shown, each as long as its part of `max`. Null before the second day, and when no day has a value. */
function bars<V>(of: Days, all: readonly V[], size: (v: V) => number | null, text: (v: V) => string, max?: number): Bar[] | null {
  if (of.days.length < 2) return null;
  const shown = all.slice(of.offset), sizes = shown.map(size);
  if (sizes.every((x) => x === null)) return null;
  const top = max ?? Math.max(0, ...sizes.map((x) => x ?? 0));
  return shown.map((v, i) => ({
    day: String(Number(of.days[i].slice(8))), faded: of.faded(i), text: !of.labelled ? "" : sizes[i] === null ? DASH : text(v),
    height: sizes[i] === null ? null : top > 0 ? sizes[i]! / top : 0,
  }));
}

/** The bars with each day split by member; `whose` gives each one's value on a day of the page. */
function split(all: Bar[] | null, days: Days, whose: readonly { name: string; of: (day: number) => number }[], totals: readonly (number | null)[]): Bar[] | null {
  return all && all.map((b, i) => {
    const day = days.offset + i, total = totals[day];
    if (b.height === null || !total) return b;
    return { ...b, parts: whose.flatMap((m) => (m.of(day) > 0 ? [{ name: m.name, size: (m.of(day) / total) * b.height! }] : [])) };
  });
}

const hasReviews = (page: MetricsPage) => page.secondReview.of > 0 || page.members.some((m) => m.reviews > 0) || page.list.some((j) => j.badReviews !== 0);

function stats(page: MetricsPage, of: Days, seats: number): Stat[] {
  const { jobs, cost, waits, secondReview: second, compare } = page;
  const reviews = hasReviews(page), out: Stat[] = [];
  const finished = compare ? compare.last.jobs : jobs.finished;
  const jobBars = bars(of, jobs.perDay, (n) => n, String);
  out.push({
    value: String(finished), unit: "", label: finished === 1 ? "job finished" : "jobs finished",
    notes: distinct([
      compare ? `${compare.before.jobs} before` : reviews ? "reviews not counted" : undefined,
      jobs.unclosed ? `${jobs.unclosed} more reported, not closed` : undefined,
      jobs.undated ? `${jobs.undated} without a report, in no day` : undefined,
    ]),
    // With more members than that the parts of a day are too small to tell apart.
    bars: seats > 4 ? jobBars : split(jobBars, of, [
      ...page.members.map((m) => ({ name: m.name, of: (day: number) => m.jobsPerDay?.[day] ?? 0 })),
      ...(jobs.others ?? []).map((m) => ({ name: m.name, of: (day: number) => m.perDay[day] ?? 0 })),
    ], jobs.perDay),
  });

  const usd = cost.usd;
  const included = reviews ? "reviews and supervisor included" : "supervisor included";
  if (cost.priced) {
    const perDay = bars(of, cost.perJobPerDay, (n) => n, (n) => aiu(n!));
    let stat: Stat;
    if (compare) {
      const { last, before } = compare;
      stat = {
        value: last.aiuPerJob === null ? DASH : aiu(last.aiuPerJob), unit: last.aiuPerJob === null ? "" : "AIU", label: "per finished job",
        notes: distinct([
          last.aiuPerJob !== null ? undefined : !last.jobs ? "no job finished" : last.aiuWhy ?? "not complete for these days",
          before.aiuPerJob === null ? `${DASH} before: ${!before.jobs ? "no job finished" : before.aiuWhy ?? "not complete for those days"}` : `${aiu(before.aiuPerJob)} AIU before`,
        ]),
        bars: perDay,
      };
    } else if (cost.perJob.value !== null) {
      stat = { value: aiu(cost.perJob.value), unit: "AIU", label: "per finished job", notes: distinct([included, cost.perJob.why]), bars: perDay };
    } else if (cost.total.value !== null) {
      stat = { value: aiu(cost.total.value), unit: "AIU", label: "so far", notes: distinct([`per job: ${cost.perJob.why ?? "not known"}`, cost.total.why]), bars: perDay };
    } else {
      stat = { value: DASH, unit: "", label: "per finished job", notes: distinct([cost.total.why ?? cost.perJob.why]), bars: perDay };
    }
    if (usd) {
      // Beside an AIU number: per job where that is what the block says, else the sum.
      const each = compare ? compare.last.usdPerJob ?? null : stat.label === "so far" ? null : usd.perJob.value;
      const [value, more, why] = each !== null ? [each, "", compare ? usd.total.why : usd.perJob.why] : compare ? [null, "", undefined] : [usd.total.value, stat.label === "so far" ? "" : " in all", usd.total.why];
      stat.second = value === null ? `$ ${DASH} at list price` : `${money(value)}${more} at list price`;
      stat.notes = distinct([...stat.notes, why]);
    }
    out.push(stat);
  } else if (usd) {
    const perDay = bars(of, usd.perJobPerDay, (n) => n, (n) => short(n!));
    if (compare) {
      const { last, before } = compare, now = last.usdPerJob ?? null, then = before.usdPerJob ?? null;
      out.push({
        value: now === null ? DASH : money(now), unit: "", label: "per finished job",
        notes: distinct(["at list price", now !== null ? usd.total.why : !last.jobs ? "no job finished" : "not complete for these days",
          then === null ? `${DASH} before: ${!before.jobs ? "no job finished" : "not complete for those days"}` : `${money(then)} before`]),
        bars: perDay,
      });
    } else if (usd.perJob.value !== null) {
      out.push({ value: money(usd.perJob.value), unit: "", label: "per finished job", notes: distinct(["at list price", included, usd.perJob.why]), bars: perDay });
    } else if (usd.total.value !== null) {
      out.push({ value: money(usd.total.value), unit: "", label: "so far", notes: distinct(["at list price", `per job: ${usd.perJob.why ?? "not known"}`, usd.total.why]), bars: perDay });
    } else {
      out.push({ value: DASH, unit: "", label: "per finished job", notes: distinct([usd.total.why ?? usd.perJob.why]), bars: perDay });
    }
  }

  const times = compare ? compare.last.waits : waits.times.value;
  out.push({
    value: times === null ? DASH : String(times), unit: times === null ? "" : times === 1 ? "time" : "times", label: "the team waited for you",
    notes: compare
      ? distinct([times === null ? compare.last.waitsWhy ?? "not recorded for all these days" : undefined, compare.before.waits === null ? `${DASH} before: ${compare.before.waitsWhy ?? "not recorded for all those days"}` : `${plural(compare.before.waits, "time")} before`])
      : distinct([waits.ms.value === null || !times ? undefined : `${duration(waits.ms.value)} in all`, waits.times.why]),
    bars: bars(of, waits.perDay, (n) => n, String),
  });

  const now = compare ? compare.last.secondReview : second;
  const label = now.of ? `reviewed ${now.of === 1 ? "job" : "jobs"} still had problems at the second review` : "problems in reviews";
  const since = second.since !== null && page.days.length && localDay(second.since) > page.days[0] ? `counted from ${dateOf(second.since)} on` : undefined;
  const unjudged = "no reviewed job can be judged at a second review";
  const before = compare?.before.secondReview;
  out.push({
    value: now.of ? String(now.bad) : DASH, unit: now.of ? `of ${now.of}` : "", label,
    notes: distinct([
      !now.of && !now.why ? (now.unjudged ? unjudged : compare ? "no job reviewed in these days" : "no job reviewed yet") : undefined,
      before ? (before.of ? `${before.bad} of ${before.of} before` : before.why ? undefined : before.unjudged ? `${DASH} before: ${unjudged}` : "no job reviewed before") : now.of ? since : undefined,
      now.why, before?.why && `before: ${before.why}`,
    ]),
    bars: second.of ? bars(of, second.perDay, (r) => (r.of ? r.bad / r.of : null), (r) => `${r.bad}/${r.of}`) : null,
  });
  return out;
}

export type KindRow = { label: string; text: string; size: number; parts: Part[]; /** Why there is a dash. */ why?: string };
/** `total` and `perDay` are of the first bill, `dollars` of the second; with both, `table` takes the place of the bars of `kinds`. */
export type CostPart = {
  total: string; why?: string; /** The members that cost something. */ legend: string[]; perDay: Bar[] | null; perDayLabel: string; kinds: KindRow[] | null; kindsLabel: string;
  dollars?: { total: string; why?: string; perDay: Bar[] | null; perDayLabel: string };
  table?: { label: string; aiu: string; usd: string; why?: string }[];
  note?: string;
};
const KINDS = { work: "Work", sup: "Supervisor", corr: "Corrections", review: "Reviews" } as const;
const LIST_PRICE = "List price of the tokens used. Not your bill: a subscription or off-peak rates differ.";

/** One bill: its bars of each day, split by member, and what it went to. */
function billPart(page: MetricsPage, of: Days, total: Figure, perDay: (number | null)[], write: (n: number) => string,
  whose: (m: MetricsPage["members"][number]) => (number | null)[], kinds: { kind: keyof typeof KINDS; value: Figure; by: { name: string; n: number }[] }[]) {
  const max = Math.max(0, ...kinds.map((k) => k.value.value ?? 0)), order = page.members.map((m) => m.name);
  return {
    why: total.why,
    perDay: split(bars(of, perDay, (n) => n, (n) => write(n!)), of, page.members.map((m) => ({ name: m.name, of: (day: number) => whose(m)[day] ?? 0 })), perDay),
    kinds: kinds.some((k) => k.value.value !== null)
      ? kinds.map((k): KindRow => ({
        label: KINDS[k.kind], text: written(k.value, write), size: k.value.value === null || !max ? 0 : k.value.value / max,
        parts: [...k.by].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)).map((p) => ({ name: p.name, size: max ? p.n / max : 0, ...(k.kind === "corr" ? { hatched: true } : {}) })),
        ...(k.value.value === null ? { why: k.value.why } : {}),
      }))
      : null,
  };
}

/** No section for a team without prices, or while its first day has next to nothing in it. */
function costPart(page: MetricsPage, of: Days): CostPart | null {
  const { cost } = page, usd = cost.usd;
  if ((!cost.priced && !usd) || (page.days.length < 2 && page.jobs.finished < 5)) return null;
  const legend = page.members.filter((m) => m.aiu.value || m.usd?.value).map((m) => m.name);
  const inAiu = !cost.priced ? undefined : billPart(page, of, cost.total, cost.perDay, aiu, (m) => m.perDay,
    cost.kinds.map((k) => ({ kind: k.kind, value: k.aiu, by: (k.by ?? []).map((p) => ({ name: p.name, n: p.aiu })) })));
  const inUsd = !usd ? undefined : billPart(page, of, usd.total, usd.perDay, money, (m) => m.usdPerDay ?? [],
    usd.kinds.map((k) => ({ kind: k.kind, value: k.usd, by: k.by.map((p) => ({ name: p.name, n: p.usd })) })));
  const usdTotal = usd && `${written(usd.total, money)} in all, at list price`;
  if (!inAiu) {
    return { total: usdTotal!, why: inUsd!.why, legend, perDay: inUsd!.perDay, perDayLabel: "$ per day, at list price", kinds: inUsd!.kinds, kindsLabel: "What it went to, $", note: LIST_PRICE };
  }
  const first = { total: `${written(cost.total, aiu)} AIU in all`, why: inAiu.why, legend, perDay: inAiu.perDay, perDayLabel: "AIU per day", kinds: inAiu.kinds, kindsLabel: "What it went to, AIU" };
  if (!inUsd) return first;
  return {
    ...first, kinds: null, note: LIST_PRICE,
    dollars: { total: usdTotal!, why: inUsd.why, perDay: inUsd.perDay, perDayLabel: "$ per day, at list price" },
    ...(inAiu.kinds || inUsd.kinds ? {
      table: cost.kinds.map((k, i) => {
        const dollar = usd!.kinds[i]?.usd;
        const why = distinct([k.aiu.value === null ? k.aiu.why : undefined, dollar?.value === null ? dollar.why : undefined]).join("; ");
        return { label: KINDS[k.kind], aiu: written(k.aiu, aiu), usd: dollar ? written(dollar, money) : DASH, ...(why ? { why } : {}) };
      }),
    } : {}),
  };
}

export type MemberLine = {
  name: string; sub: string; cost: string; share: string; worked: string; done: string; /** Its cost, corrections apart; none with two bills. */ bar: Part[]; notes: string[];
  usd: string; tokens: string; cache: string;
};
/** `cost`: AIU are shown. `dollars`: dollars, tokens and cache are. */
export type MemberPart = { cost: boolean; dollars: boolean; worked: boolean; rows: MemberLine[]; notes: string[] };

function memberPart(page: MetricsPage): MemberPart {
  const priced = page.cost.priced, dollars = !!page.cost.usd, costs = priced || dollars;
  const worked = page.members.some((m) => m.started && m.workedMs.value !== null);
  // Bars are of one bill: with two there is nothing they could be a share of.
  const barred = (m: MetricsPage["members"][number]) => (priced ? (dollars ? 0 : m.aiu.value ?? 0) : m.usd?.value ?? 0);
  const max = Math.max(0, ...page.members.map(barred)), total = page.cost.total.value;
  const sorted = [...page.members].sort((a, b) => Number(b.started) - Number(a.started) || (b.aiu.value ?? -1) - (a.aiu.value ?? -1) || (b.usd?.value ?? -1) - (a.usd?.value ?? -1));
  const rows = sorted.map((m): MemberLine => {
    const done = [m.jobs ? plural(m.jobs, "job") : "", m.reviews ? plural(m.reviews, "review") : ""].filter(Boolean).join(", ");
    const time = m.started ? written(m.workedMs, hours) : DASH;
    const all = barred(m), corr = Math.min((priced ? m.corr : m.usdCorr) ?? 0, all);
    return {
      name: m.name, done: done || DASH, worked: time,
      cost: written(m.aiu, aiu),
      share: m.aiu.value === null || !total ? DASH : `${Math.round((m.aiu.value / total) * 100)}%`,
      sub: m.started ? [time === DASH ? "" : `${time} worked`, done].filter(Boolean).join(" · ") : "not started",
      bar: all > 0 ? [{ name: m.name, size: (all - corr) / max }, ...(corr ? [{ name: m.name, size: corr / max, hatched: true }] : [])] : [],
      usd: m.usd ? written(m.usd, money) : DASH, tokens: m.tokens ? written(m.tokens, tokens) : DASH, cache: typeof m.cache === "number" ? `${Math.round(m.cache * 100)}%` : DASH,
      notes: distinct([priced ? m.aiu.why : undefined, m.usd?.why, m.tokens?.why, m.started ? m.workedMs.why : undefined, m.note]),
    };
  });
  // A reason that holds for everyone is said once, under the table.
  const all = rows.length > 1 ? rows[0].notes.filter((n) => rows.every((r) => r.notes.includes(n))) : [];
  const unpriced = costs ? [] : distinct(page.members.map((m) => m.aiu.why));
  return {
    cost: priced, dollars, worked,
    rows: rows.map((r) => ({ ...r, notes: costs ? r.notes.filter((n) => !all.includes(n)) : [] })),
    notes: costs ? [...(dollars ? ["Tokens: all input and output. Cache: share of input read from the cache."] : []), ...all]
      : unpriced.length ? [`No cost${worked ? "" : " or working time"}: ${unpriced.join("; ")}`] : [],
  };
}

export type JobFilter = "latest" | "expensive" | "problems";
export type JobLine = { id: string; title: string; seat: string; when: string; problems?: string; bad: boolean; cost: string; time: string; /** Whose cost, as parts of the dearest job's. */ parts: Part[]; why?: string };

export function jobLines(page: MetricsPage, filter: JobFilter): JobLine[] {
  const priced = page.cost.priced, dollars = !!page.cost.usd;
  const list = filter === "expensive" ? [...page.list].sort((a, b) => (b.aiu.value ?? -1) - (a.aiu.value ?? -1) || (b.usd?.value ?? -1) - (a.usd?.value ?? -1))
    : filter === "problems" ? page.list.filter((j) => j.badReviews === null ? false : j.badReviews > 0) : page.list;
  // As for members: a bar only where there is one bill.
  const parts = (j: MetricsPage["list"][number]) => (priced ? (dollars ? [] : (j.parts ?? []).map((p) => ({ name: p.name, n: p.aiu }))) : (j.usdParts ?? []).map((p) => ({ name: p.name, n: p.usd })));
  const max = Math.max(0, ...page.list.map((j) => (priced ? j.aiu.value : j.usd?.value) ?? 0));
  return list.map((j) => {
    const when = j.at === null ? "no report" : localDay(j.at) === localDay(page.to) ? clock(j.at) : dateOf(j.at);
    return {
      id: j.id, title: j.title, seat: j.seat, when,
      parts: max ? parts(j).map((p) => ({ name: p.name, size: p.n / max })) : [],
      problems: j.badReviews === null ? "review results not read" : j.badReviews ? `problems in ${plural(j.badReviews, "review")}` : undefined,
      bad: (j.badReviews ?? 0) > 1,
      cost: priced || dollars ? amounts(priced ? j.aiu : undefined, j.usd).join(" · ") || DASH : "", time: written(j.workedMs, duration),
      why: distinct([priced ? j.aiu.why : undefined, j.usd?.why, j.workedMs.why]).join("; ") || undefined,
    };
  });
}

export type JobPart = { title: string; about: string; /** A reason that holds for every job, said once. */ why?: string; /** Said with the jobs that had problems in review. */ problemsNote?: string; filters: [JobFilter, string][] };
/** An empty list means a clean result only if every result could be read. */
function problemsNote(page: MetricsPage): string | undefined {
  const unread = page.list.filter((j) => j.badReviews === null).length, known = jobLines(page, "problems").length;
  if (!unread) return known ? undefined : "No job had problems in review.";
  return `${known ? "" : "No problems are known. "}The review results of ${plural(unread, "job")} could not be read.`;
}
function jobPart(page: MetricsPage): JobPart {
  const reviews = hasReviews(page);
  const costs = page.cost.priced || !!page.cost.usd;
  const what = costs ? "Cost and working time" : "Working time";
  const filters: [JobFilter, string][] = [["latest", "Latest"]];
  if (costs) filters.push(["expensive", "Most expensive"]);
  if (reviews) filters.push(["problems", "Problems in review"]);
  const whys = jobLines(page, "latest").map((j) => j.why);
  return {
    title: `Finished jobs · ${page.list.length}`,
    about: !page.list.length ? "No job finished yet." : reviews ? `${what}, each with its reviews.` : `${what} of each.`,
    why: whys.length > 1 && whys.every((w) => w === whys[0]) ? whys[0] : undefined,
    problemsNote: problemsNote(page),
    // One job needs no sorting.
    filters: page.list.length > 1 && filters.length > 1 ? filters : [],
  };
}

export type View = { subtitle: string; /** From when dollars are counted. */ counted?: string; stats: Stat[]; daysNote?: string; axis?: [string, string]; cost: CostPart | null; members: MemberPart; jobs: JobPart };

/** `seats`: the team's members now, without the supervisor and clones. */
export function viewOf(page: MetricsPage, seats = page.members.filter((m) => m.name !== "supervisor").length): View {
  const of = daysOf(page), { since, to, compare, days } = page;
  const subtitle = since === null ? "Nothing to show yet. Numbers appear with the first finished job."
    : compare ? `The last 7 days, ${shortDay(days[days.length - 7])} to ${shortDay(days[days.length - 1])} until ${clock(to)}, against the 7 before.`
    : `Since the team started: ${stamp(since)}, to now, ${days.length > 1 ? stamp(to) : clock(to)}.${days.length > 1 ? " No week before to compare with yet." : ""}`;
  return {
    subtitle, stats: stats(page, of, seats),
    ...(page.cost.usd?.since ? { counted: `$ and tokens are counted from ${dateOf(page.cost.usd.since)}, when Capsule was updated.` } : {}),
    ...(of.days.length > 1 ? {
      daysNote: `Per day, ${shortDay(of.days[0])} to ${shortDay(of.days[of.days.length - 1])}. Narrow bars: ${compare ? "the time before" : "only part of the day"}.`,
      ...(of.labelled ? {} : { axis: [shortDay(of.days[0]), shortDay(of.days[of.days.length - 1])] as [string, string] }),
    } : {}),
    cost: costPart(page, of), members: memberPart(page), jobs: jobPart(page),
  };
}

export const entryTitle = (m: MetricsSums) => (m.since === null ? "Metrics" : `Metrics · since ${dateOf(m.since)}`);
export function entryLine(m: MetricsSums): string {
  const parts = [m.jobs ? `${plural(m.jobs, "job")} finished` : "no job finished yet"];
  const why = (f: Figure) => (f.why ? ` (${f.why})` : "");
  // "26 AIU and $0.59 each": what is said alike is said together, and nothing is added up.
  const bills = [
    ...(m.priced !== false ? [{ total: m.total, perJob: m.perJob, write: (n: number) => `${aiu(n)} AIU` }] : []),
    ...(m.usd ? [{ total: m.usd.total, perJob: m.usd.perJob, write: money }] : []),
  ].map((b) => (b.perJob.value !== null ? { how: "each", n: b.write(b.perJob.value), why: b.perJob.why }
    : b.total.value !== null ? { how: "so far", n: b.write(b.total.value), why: b.total.why } : { how: "", n: "", why: b.total.why }));
  for (const how of ["each", "so far", ""]) {
    const alike = bills.filter((b) => b.how === how);
    if (!alike.length) continue;
    const said = distinct(alike.map((b) => b.why)).join("; ");
    parts.push(`${how ? `${alike.map((b) => b.n).join(" and ")} ${how}` : `cost ${DASH}`}${said ? ` (${said})` : ""}`);
  }
  if (m.waits.value !== null) parts.push(`waited for you ${plural(m.waits.value, "time")}${why(m.waits)}`);
  if (m.asked) parts.push(`supervisor answered ${plural(m.asked.n, "request")}, ${m.asked.aiu === null ? "AIU not known" : `${aiu(m.asked.aiu)} AIU`}`);
  return parts.join(" · ");
}

/** Time and cost of a finished row of the Team view; empty where neither is known. */
export const spentText = (spent: { aiu: Figure; usd?: Figure; workedMs: Figure } | undefined) =>
  spent ? [spent.workedMs.value === null ? "" : duration(spent.workedMs.value), ...amounts(spent.aiu, spent.usd)].filter(Boolean).join(" · ") : "";

export const metricsKey = (workspaceId: string) => ["capsule-metrics", workspaceId] as const;
/** The version the Team view last saw, and the one the page was last asked for. */
export type Versions = { seen?: string; asked?: string };
/** One query per team, kept while versions change: a call that fails leaves the numbers that are there. */
export const metricsQuery = <T>(workspaceId: string, versions: Versions, read: () => Promise<T>) => ({
  queryKey: metricsKey(workspaceId), queryFn: () => { versions.asked = versions.seen; return read(); }, gcTime: 60_000, retry: 1,
  refetchInterval: (query: { state: { status: string } }) => (query.state.status === "error" ? 10_000 : false),
});
/** Whether to read again. Not while a call runs: a new one would only join it, so this is asked again when it ends. */
export const isBehind = ({ seen, asked }: Versions, fetching: boolean) => !fetching && seen !== undefined && seen !== asked;
