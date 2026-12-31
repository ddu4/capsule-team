// The numbers of the Metrics page: what each one is made of, and what is said when it is not known.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { whoOf } from "../client/colors.ts";
import { entryLine, isBehind, jobLines, metricsQuery, spentText, viewOf, type Versions } from "../client/metrics.ts";
import type { Row } from "../server/core/board.ts";
import { emptyLedger, type Kind, type Ledger } from "../server/core/ledger.ts";
import { figures, type Facts } from "../server/core/metrics.ts";
import { metricsOf, OUT, sumsOf } from "../server/numbers.ts";
import { openTeam } from "../server/team.ts";
import { metricsPage, metricsSums } from "../shared/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

/** A time on a day of December 2026, local. */
const at = (day: number, hour = 10, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const task = (id: string, seat: string, status = "done", type = "task"): Row => ({ id, type, seat, summary: `Job ${id}`, status, links: "" });
const review = (id: string, seat: string, of: string, commit: string, status: string, kind = "review"): Row => ({ id, type: "review", seat, summary: `${kind} ${of} at ${commit}`, status, links: "" });
const PASS = "closed: passed", BAD = "closed: findings in bad.md", NOTES = "closed: findings in notes.md";

type Spent = [day: number, seat: string, kind: Kind, aiu: number, workedMin?: number, unpriced?: number];
function ledger(spent: Spent[], jobs: Record<string, number> = {}, more: Partial<Ledger> = {}): Ledger {
  const l = { ...emptyLedger(), ...more };
  for (const [day, seat, kind, aiu, workedMin = 1, unpriced = 0] of spent) {
    ((l.days[`2026-12-${day}`] ??= {})[seat] ??= {})[kind] = { nano: aiu * 1e9, workedMs: workedMin * 60_000, unpriced };
    l.sessions[`s-${seat}`] ??= { seat, offset: 1 };
  }
  for (const [id, aiu] of Object.entries(jobs)) l.jobs[id] = { nano: aiu * 1e9, workedMs: aiu * 1000, unpriced: 0 };
  return l;
}

function facts(more: Partial<Facts> = {}): Facts {
  return {
    rows: [], members: ["builder", "reviewer"], memberOf: (n) => n.replace(/-copy\d+$/, ""), ledger: emptyLedger(), counting: false,
    reports: new Map(), waits: undefined, blocks: (p) => p === "bad.md", now: at(26, 12), ...more,
  };
}

/** Six done jobs over 24 to 26 December, the first three reviewed. */
function team(more: Partial<Facts> = {}): Facts {
  const rows = [
    ...[1, 2, 3, 4, 5].map((n) => task(`A-00${n}`, "builder")), task("A-006", "builder-copy1", "done (merged)"),
    review("A-007", "reviewer", "A-001", "aaa", BAD), review("A-008", "reviewer", "A-001", "bbb", PASS),
    review("A-009", "reviewer", "A-002", "ccc", BAD), review("A-010", "reviewer", "A-002", "ddd", BAD),
    review("A-011", "reviewer", "A-003", "eee", NOTES),
  ];
  const reports = new Map([["A-001", at(24)], ["A-002", at(24, 11)], ["A-003", at(25)], ["A-004", at(25)], ["A-005", at(26)], ["A-006", at(26, 11)], ["A-007", at(24, 9)]]);
  const spent: Spent[] = [[24, "builder", "work", 100, 60], [24, "supervisor", "sup", 20], [25, "builder", "corr", 30], [25, "reviewer", "review", 40], [26, "builder", "work", 50], [26, "supervisor", "sup", 10]];
  const jobs = { "A-001": 40, "A-007": 5, "A-008": 3, "A-002": 30, "A-009": 4, "A-010": 4, "A-003": 20, "A-011": 2, "A-004": 10, "A-005": 10, "A-006": 8 };
  return facts({ rows, reports, ledger: ledger(spent, jobs), waits: { first: at(24, 8), intervals: [[at(24, 9), at(24, 9, 10)], [at(24, 9, 5), at(24, 9, 15)], [at(26, 9), at(26, 9, 1)]] }, ...more });
}

test("jobs, cost, kinds, members, waits and the second review of a team", () => {
  const f = metricsPage.parse(figures(team()));
  assert.equal(f.since, at(24, 8));
  assert.deepEqual(f.days, ["2026-12-24", "2026-12-25", "2026-12-26"]);
  assert.deepEqual(f.jobs, { finished: 6, perDay: [2, 2, 2], undated: 0, unclosed: 0, others: [] });
  assert.deepEqual(f.cost.total, { value: 250 });
  assert.deepEqual(f.cost.perDay, [120, 70, 60]);
  assert.deepEqual(f.cost.perJob, { value: 41.667 });
  assert.deepEqual(f.cost.perJobPerDay, [60, 35, 30]);
  assert.deepEqual(f.cost.kinds.map((k) => [k.kind, k.aiu.value]), [["work", 150], ["sup", 30], ["corr", 30], ["review", 40]]);
  const builder = f.members.find((m) => m.name === "builder")!;
  assert.deepEqual([builder.jobs, builder.reviews, builder.aiu.value, builder.perDay, builder.workedMs.value], [6, 0, 180, [100, 30, 50], 62 * 60_000]);
  assert.deepEqual([f.members.find((m) => m.name === "reviewer")!.reviews, f.members.find((m) => m.name === "supervisor")!.aiu.value], [5, 30]);
  assert.deepEqual([f.waits.times.value, f.waits.ms.value, f.waits.perDay], [3, 16 * 60_000, [2, 0, 1]]); // overlapping minutes count once
  assert.deepEqual([f.secondReview.bad, f.secondReview.of], [1, 3]); // notes alone are no problem, and a pass at once counts
  assert.deepEqual(f.list.map((j) => j.id), ["A-006", "A-005", "A-004", "A-003", "A-002", "A-001"]);
  assert.deepEqual(f.list.at(-1), { id: "A-001", title: "Job A-001", seat: "builder", at: at(24), badReviews: 1, aiu: { value: 48 }, workedMs: { value: 48_000 }, parts: [{ name: "builder", aiu: 40 }, { name: "reviewer", aiu: 8 }] });
  assert.equal(f.list[0].seat, "builder"); // a clone's job is its member's
  assert.equal(f.compare, null);
  // Whose each sum is, for the colors: a job's review is its reviewer's part.
  assert.deepEqual(builder.jobsPerDay, [2, 2, 2]);
  assert.equal(builder.corr, 30);
  assert.deepEqual(f.cost.kinds.map((k) => k.by!.map((p) => `${p.name} ${p.aiu}`).sort()), [["builder 150"], ["supervisor 30"], ["builder 30"], ["reviewer 40"]]);

  const v = viewOf(f);
  assert.deepEqual(v.stats[0].bars![0].parts, [{ name: "builder", size: 1 }]);
  // Split up to four members now, whoever else has history.
  assert.ok(viewOf(f, 4).stats[0].bars![0].parts);
  assert.equal(viewOf(f, 5).stats[0].bars![0].parts, undefined);
  const gone = { ...f, members: [...f.members, ...["x", "y", "z", "w"].map((name) => ({ ...f.members[0], name }))] };
  assert.ok(viewOf(gone, 2).stats[0].bars![0].parts);
  assert.equal(v.stats[1].bars![0].parts, undefined); // a number of the whole team stays grey
  assert.deepEqual(v.cost!.perDay![0].parts!.map((p) => [p.name, p.size]), [["builder", 100 / 120], ["supervisor", 20 / 120]]);
  assert.deepEqual(v.cost!.kinds![2].parts, [{ name: "builder", size: 30 / 150, hatched: true }]);
  assert.deepEqual(v.members.rows[0].bar, [{ name: "builder", size: 150 / 180 }, { name: "builder", size: 30 / 180, hatched: true }]);
  assert.deepEqual(v.members.rows.map((r) => r.share), ["72%", "16%", "12%"]);
  assert.deepEqual(jobLines(f, "latest").at(-1)!.parts.map((p) => p.name), ["builder", "reviewer"]);
});

test("the parts of every split bar add up to its total, also for those who are gone or unknown", () => {
  const base = team();
  // painter left and has a saved color, writer left without one, builder-clone9 is a clone that is gone, "" is nobody.
  const extra = [task("A-020", "painter"), task("A-021", "writer"), task("A-022", "builder-clone9"), task("A-023", "")];
  const f = metricsPage.parse(figures(team({
    rows: [...base.rows, ...extra], memberOf: (n) => n.replace(/-(copy|clone)\d+$/, ""),
    reports: new Map([...base.reports, ...extra.map((r): [string, number] => [r.id, at(26, 9)])]),
  })));
  const v = viewOf(f, 4), sum = (parts: readonly { size: number }[]) => parts.reduce((a, p) => a + p.size, 0);
  const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} is not ${b}`);
  const jobs = v.stats[0].bars!;
  for (const [i, b] of jobs.entries()) if (b.height) near(sum(b.parts!), b.height, `jobs on day ${i}`);
  assert.deepEqual(jobs.at(-1)!.parts!.map((p) => p.name).sort(), ["", "builder", "painter", "writer"]);
  assert.equal(jobs.at(-1)!.text, "6");
  const roster = { members: [{ name: "builder" }, { name: "reviewer" }], colors: { builder: 1, reviewer: 2, painter: 3 } };
  assert.deepEqual(["painter", "writer", "builder-clone9", ""].map((n) => whoOf(n, roster).color), [3, 0, 1, 0]);

  for (const b of v.cost!.perDay!) if (b.height) near(sum(b.parts!), b.height, "cost per day");
  for (const k of v.cost!.kinds!) near(sum(k.parts), k.size, k.label);
  const most = Math.max(...f.members.map((m) => m.aiu.value ?? 0));
  for (const r of v.members.rows) near(sum(r.bar), (f.members.find((m) => m.name === r.name)!.aiu.value ?? 0) / most, r.name);
  const dearest = Math.max(...f.list.map((j) => j.aiu.value ?? 0));
  for (const j of jobLines(f, "latest")) {
    const own = f.list.find((x) => x.id === j.id)!.aiu.value;
    if (own !== null) near(sum(j.parts), own / dearest, j.id);
  }
});

test("a check and a review of one commit are one round; a problem with no second review is left out", () => {
  const rows = [task("A-001", "builder"), task("A-002", "builder"),
    review("A-003", "reviewer", "A-001", "aaa", PASS), review("A-004", "reviewer", "A-001", "aaa", BAD, "check"),
    review("A-005", "reviewer", "A-002", "bbb", PASS), review("A-006", "reviewer", "A-002", "bbb", PASS, "check")];
  const f = figures(team({ rows }));
  assert.deepEqual([f.secondReview.bad, f.secondReview.of], [0, 1]);
  assert.deepEqual(f.list.map((j) => j.badReviews), [0, 1]);
});

test("the last 7 days are compared with the 7 before once 14 are on record", () => {
  const f = figures(team({ now: at(26, 12), waits: { first: at(1), intervals: [[at(15), at(15, 10, 5)], [at(25), at(25, 10, 5)]] } }));
  assert.equal(f.days.length, 26);
  assert.deepEqual(f.compare!.last, { jobs: 6, aiuPerJob: null, aiuWhy: "counted from 24 Dec on", waits: 1, secondReview: { bad: 1, of: 3 } }); // cost counted only from 24 Dec
  assert.deepEqual(f.compare!.before, { jobs: 0, aiuPerJob: null, waits: 1, secondReview: { bad: 0, of: 0 } });
});

test("a new team has no number that was not counted", () => {
  const f = figures(facts());
  assert.equal(f.since, null);
  assert.deepEqual([f.days, f.list, f.jobs.finished, f.compare], [[], [], 0, null]);
  assert.deepEqual(f.cost.total, { value: null, why: "nothing counted yet" });
  assert.deepEqual(f.cost.perJob, { value: null, why: "from 5 finished jobs on" });
  assert.deepEqual(f.waits.times, { value: null, why: "no record of approvals yet" });
  assert.deepEqual([f.secondReview.of, f.members.map((m) => m.started)], [0, [false, false, false]]);
});

test("without reviews there is no kind for them, and under 5 jobs no cost per job", () => {
  const f = figures(team({ rows: [task("A-001", "builder")], ledger: ledger([[24, "builder", "work", 7], [24, "supervisor", "sup", 1]], { "A-001": 7 }) }));
  assert.deepEqual(f.cost.kinds.map((k) => k.kind), ["work", "sup"]);
  assert.deepEqual(f.cost.total, { value: 8 });
  assert.deepEqual(f.cost.perJob, { value: null, why: "from 5 finished jobs on" });
  assert.equal(f.secondReview.of, 0);
});

test("a team on no provider with a price has no cost; a mixed one has no total", () => {
  const none = figures(team({ ledger: { ...emptyLedger(), uncounted: { builder: "codex", reviewer: "claude", supervisor: "codex" } } }));
  assert.equal(none.cost.priced, false);
  assert.equal(none.cost.total.value, null);
  assert.equal(none.list[0].aiu.value, null);
  assert.equal(none.members.find((m) => m.name === "builder")!.workedMs.value, null);
  assert.equal(none.jobs.finished, 6);

  const l = team().ledger!;
  delete l.sessions["s-reviewer"];
  for (const day of Object.values(l.days)) delete day.reviewer;
  l.uncounted.reviewer = "claude";
  l.bills = { since: 0, sessions: {}, days: {}, jobs: {} };
  // Claude's cost is in dollars: it leaves the AIU total whole, and here it has no log to count dollars from.
  const mixed = figures(team({ ledger: l }));
  assert.deepEqual(mixed.cost.total, { value: 210 });
  assert.deepEqual(mixed.cost.usd!.total, { value: null, why: "no log for reviewer" });
  assert.equal(mixed.members.find((m) => m.name === "builder")!.aiu.value, 180);
  assert.equal(mixed.members.find((m) => m.name === "reviewer")!.usd!.why, "no log for reviewer");
  const reviewed = mixed.list.find((j) => j.id === "A-001")!;
  assert.deepEqual([reviewed.usd!.why, reviewed.workedMs.value], ["no log for reviewer", null]);
  assert.equal(mixed.list.find((j) => j.id === "A-004")!.aiu.value, 10);

  l.uncounted.reviewer = "codex";
  const other = figures(team({ ledger: l }));
  assert.deepEqual([other.cost.total, other.cost.usd], [{ value: 210, why: "without reviewer" }, undefined]);
  assert.equal(other.list.find((j) => j.id === "A-001")!.aiu.why, "reviewer runs on codex, which gives no price");
});

test("a missing log, a call without a price and a newer count are said, not counted as 0", () => {
  const gone = team().ledger!;
  gone.sessions["s-builder"].missing = true;
  const missing = figures(team({ ledger: gone }));
  assert.deepEqual(missing.cost.total, { value: null, why: "no log for builder" });
  assert.equal(missing.members.find((m) => m.name === "builder")!.aiu.value, null);
  assert.equal(missing.list[0].aiu.why, "no log for builder");

  const unstarted = team().ledger!;
  delete unstarted.sessions["s-supervisor"];
  for (const day of Object.values(unstarted.days)) delete day.supervisor;
  assert.deepEqual(figures(team({ ledger: unstarted })).cost.total, { value: null, why: "no log for supervisor" });

  const unpriced = figures(team({ ledger: ledger([[24, "builder", "work", 9, 1, 2], [24, "supervisor", "sup", 1], [24, "reviewer", "review", 1]]) }));
  assert.deepEqual(unpriced.cost.total, { value: null, why: "2 calls have no price" });
  assert.equal(unpriced.members.find((m) => m.name === "supervisor")!.aiu.value, 1);

  assert.equal(figures(team({ ledger: undefined })).cost.total.why, "counted by a newer Capsule");
  assert.equal(figures(team({ counting: true })).cost.total.why, "still being counted");
});

test("jobs done before counting began stay out of the cost per job, and the figures say from when", () => {
  const spent: Spent[] = [[26, "builder", "work", 60], [26, "supervisor", "sup", 40], [26, "reviewer", "review", 1]];
  const rows = [...team().rows, ...[12, 13, 14].map((n) => task(`A-0${n}`, "builder"))];
  const reports = new Map([...team().reports, ["A-012", at(26)], ["A-013", at(26)], ["A-014", at(26)]]);
  // The clone's own job on 26 Dec was counted.
  const f = figures(team({ rows, reports, ledger: ledger(spent, { "A-006": 8 }) }));
  assert.deepEqual(f.cost.total, { value: 101, why: "counted from 26 Dec on" });
  assert.deepEqual(f.cost.perJob, { value: 20.2, why: "counted from 26 Dec on" });
  assert.deepEqual(f.cost.perDay, [null, null, 101]);
  assert.equal(f.list.find((j) => j.id === "A-001")!.aiu.why, "counted from 26 Dec on");
  assert.equal(f.list.find((j) => j.id === "A-012")!.aiu.why, "no cost of its own was counted");
});

test("cancelled and reopened jobs are not finished, their cost stays; a job without a report is in no day", () => {
  const rows = [task("A-001", "builder"), task("A-002", "builder", "cancelled: not wanted"), task("A-003", "builder", "open"), task("A-004", "builder", "reported: done"), task("A-005", "builder", "done", "consult")];
  const f = figures(team({ rows, reports: new Map([["A-002", at(24)], ["A-003", at(24)], ["A-004", at(25)]]) }));
  assert.deepEqual(f.jobs, { finished: 1, perDay: [0, 0, 0], undated: 1, unclosed: 1, others: [] });
  assert.equal(f.cost.total.value, 250);
  assert.deepEqual(f.list.map((j) => [j.id, j.at]), [["A-001", null]]);
});

test("from the team's files: report times, answered requests and the sums, read again only after a change", async (t) => {
  const x = setUp(t);
  await x.create();
  const root = x.root, board = openTeam(root)!;
  const id = board.assign({ type: "task", seat: "api", summary: "Login" });
  board.close(id, "done", { knowledge: "unchanged: none" });
  write(join(root, `.team/out/${id}-api.md`), `# ${id} r1 api: done (2026-12-24T09:00:00.000Z)\n\nDone.\n\n# ${id} r2 api: done (2026-12-25T09:00:00.000Z)\n`);
  write(join(root, `.team/out/${id}-review-web-text1.md`), `# ${id} r9 web: done (2026-12-30T09:00:00.000Z)\n`);
  const permissions = join(root, ".team/run/permissions.jsonl");
  const answered = (when: number, by: string, waited: number) => `${JSON.stringify({ at: new Date(when).toISOString(), by, waited_ms: waited })}\n`;
  mkdirSync(join(root, ".team/run"), { recursive: true });
  write(permissions, answered(at(24), "policy", 0) + answered(at(24, 11), "user", 60_000));
  const l = ledger([[24, "api", "work", 5], [24, "supervisor", "sup", 1]]);
  write(join(root, ".team/run/metrics.json"), JSON.stringify(l));

  const page = metricsPage.parse(metricsOf(root, board));
  assert.equal(page.list[0].at, Date.parse("2026-12-25T09:00:00.000Z"));
  assert.equal(page.waits.times.value, 1);

  // The sums of the Team view come from no findings file and no log: nothing unreadable disturbs them.
  write(join(root, ".team/out/A-009-review-web-text1.md"), "F1 must fix");
  chmodSync(join(root, ".team/out/A-009-review-web-text1.md"), 0);
  const first = sumsOf(root, board);
  assert.deepEqual(metricsSums.parse(first.sums), first.sums);
  assert.deepEqual([first.sums.jobs, first.sums.total.value, first.sums.waits.value], [1, 6, 1]);
  assert.equal(sumsOf(root, board), first);

  appendFileSync(permissions, answered(at(24, 12), "user", 1000) + '{"at":"2026-12-24T13:0'); // the last line is not written to its end yet
  const second = sumsOf(root, board);
  assert.equal(second.sums.waits.value, 2);
  assert.notEqual(second.sums.version, first.sums.version);
  appendFileSync(permissions, `0:00.000Z","by":"user","waited_ms":5}\n`);
  assert.equal(sumsOf(root, board).sums.waits.value, 3);

  // A later report or findings file changes the version by itself, so the page is read again.
  OUT.everyMs = 0;
  t.after(() => { OUT.everyMs = 10_000; });
  let version = sumsOf(root, board).sums.version;
  for (const [name, text] of [[`${id}-api.md`, `\n# ${id} r3 api: done (2026-12-26T09:00:00.000Z)\n`], ["A-009-review-web-text2.md", "F1: NOTE: fine"]]) {
    appendFileSync(join(root, ".team/out", name), text);
    const next = sumsOf(root, board).sums.version;
    assert.notEqual(next, version, name);
    version = next;
  }
});

test("a clone gone before its log was counted is said, not left out in silence", () => {
  const rows = [...team().rows, task("A-012", "builder-copy2")];
  const f = figures(team({ rows, reports: new Map([...team().reports, ["A-012", at(25)]]) }));
  const why = "without a clone's work on A-012";
  assert.deepEqual(f.cost.total, { value: 250, why });
  assert.deepEqual(f.cost.perJob, { value: 35.714, why });
  assert.equal(f.cost.kinds[0].aiu.why, why);
  assert.deepEqual(f.members.find((m) => m.name === "builder")!.aiu, { value: 180, why });
  assert.deepEqual(f.cost.perJobPerDay, [60, null, 30]);
  assert.equal(f.list.find((j) => j.id === "A-012")!.aiu.value, null);
});

test("a report is proof of work: without any log its member is unknown, not unstarted", () => {
  const f = figures(team({ rows: [task("A-001", "builder", "reported: done")], ledger: ledger([[24, "supervisor", "sup", 4]]) }));
  const builder = f.members.find((m) => m.name === "builder")!;
  assert.deepEqual([builder.started, builder.aiu, builder.workedMs.value], [true, { value: null, why: "no log for builder" }, null]);
  assert.equal(f.cost.total.value, null);
  assert.equal(f.jobs.finished, 0);
});

test("a cancelled check may have worked unless it never ran; a check is not a member's review", () => {
  const rows = (status: string) => [task("A-001", "builder"), review("A-002", "livetest", "A-001", "aaa", status, "check")];
  const l = ledger([[24, "builder", "work", 5], [24, "supervisor", "sup", 1]], { "A-001": 5 }, { uncounted: { livetest: "claude" }, bills: { since: 0, sessions: {}, days: {}, jobs: {} } });
  const job = (status: string) => figures(team({ rows: rows(status), ledger: l, members: ["builder", "livetest"] })).list[0];
  assert.equal(job("cancelled: superseded").usd!.why, "no log for livetest");
  assert.deepEqual(job("cancelled: could not be reached").aiu, { value: 5 });
  assert.equal(figures(team({ rows: rows(PASS), members: ["builder", "livetest"] })).members.find((m) => m.name === "livetest")!.reviews, 0);
});

test("a findings file that cannot be read gives no verdict, not a failed one", () => {
  const rows = [task("A-001", "builder"), review("A-002", "reviewer", "A-001", "aaa", BAD), review("A-003", "reviewer", "A-001", "bbb", NOTES)];
  const f = metricsPage.parse(figures(team({ rows, blocks: (p) => (p === "bad.md" ? true : undefined) })));
  assert.deepEqual([f.secondReview.bad, f.secondReview.of, f.secondReview.why], [0, 0, "the findings of 1 job could not be read"]);
  assert.equal(f.list[0].badReviews, null);
});

test("the page shows its parts in order, each with the server's numbers", () => {
  const v = viewOf(metricsPage.parse(figures(team())));
  assert.equal(v.subtitle, "Since the team started: 24 Dec, 08:00, to now, 26 Dec, 12:00. No week before to compare with yet.");
  assert.deepEqual(v.stats.map((s) => [s.value, s.unit, s.label]), [
    ["6", "", "jobs finished"], ["42", "AIU", "per finished job"], ["3", "times", "the team waited for you"], ["1", "of 3", "reviewed jobs still had problems at the second review"],
  ]);
  assert.deepEqual(v.stats[0].bars!.map((b) => [b.day, b.text, b.height, b.faded]), [["24", "2", 1, true], ["25", "2", 1, false], ["26", "2", 1, true]]);
  assert.deepEqual([v.cost!.total, v.cost!.kinds!.map((k) => [k.label, k.text])], ["250 AIU in all", [["Work", "150"], ["Supervisor", "30"], ["Corrections", "30"], ["Reviews", "40"]]]);
  assert.deepEqual(v.members.rows.map((r) => [r.name, r.cost, r.done]), [["builder", "180", "6 jobs"], ["reviewer", "40", "5 reviews"], ["supervisor", "30", "–"]]);
  assert.deepEqual([v.jobs.title, v.jobs.filters.map(([k]) => k)], ["Finished jobs · 6", ["latest", "expensive", "problems"]]);
  const page = figures(team());
  assert.deepEqual(jobLines(page, "expensive").map((j) => j.id), ["A-001", "A-002", "A-003", "A-005", "A-004", "A-006"]);
  assert.deepEqual(jobLines(page, "problems").map((j) => [j.id, j.problems]), [["A-002", "problems in 2 reviews"], ["A-001", "problems in 1 review"]]);
});

/** The team with its reviewer on Pi, counted from `since` on. */
function twoBills(since = 0, more: Partial<Facts> = {}) {
  const t = team(more), l = t.ledger!;
  delete l.sessions["s-reviewer"];
  for (const day of Object.values(l.days)) delete day.reviewer;
  l.uncounted.reviewer = "pi";
  const bill = (usd: number) => ({ usd: usd * 1e9, input: 2_000_000, cached: 1_500_000, output: 100_000, workedMs: 60_000, unpriced: 0, untold: 0 });
  l.bills = {
    since, sessions: { p: { seat: "reviewer", provider: "pi", file: "p.jsonl", offset: 1 } },
    days: { "2026-12-25": { reviewer: { review: bill(1.2) } } }, jobs: { "A-007": bill(0.4), "A-008": bill(0.8) },
  };
  return t;
}

test("with two bills each is shown on its own, and nothing is added or compared across them", () => {
  const page = metricsPage.parse(figures(twoBills())), v = viewOf(page);
  assert.deepEqual([v.stats[1].value, v.stats[1].unit, v.stats[1].second], ["35", "AIU", "$0.20 at list price"]);
  assert.deepEqual([v.cost!.total, v.cost!.dollars!.total, v.cost!.kinds], ["210 AIU in all", "$1.20 in all, at list price", null]);
  assert.match(v.cost!.note!, /Not your bill/);
  assert.deepEqual(v.cost!.table!.at(-1), { label: "Reviews", aiu: "0", usd: "$1.20" });
  assert.deepEqual([v.members.cost, v.members.dollars], [true, true]);
  const reviewer = v.members.rows.find((r) => r.name === "reviewer")!;
  assert.deepEqual([reviewer.cost, reviewer.usd, reviewer.tokens, reviewer.cache, reviewer.bar], ["–", "$1.20", "2.1M", "75%", []]);
  const first = jobLines(page, "latest").find((j) => j.id === "A-001")!;
  assert.deepEqual([first.cost, first.parts], ["48 AIU · $1.20", []]);
  assert.match(entryLine(metricsSums.parse({ version: "v", since: page.since, jobs: 6, total: page.cost.total, perJob: page.cost.perJob, waits: page.waits.times, usd: { total: page.cost.usd!.total, perJob: page.cost.usd!.perJob } })), /· 35 AIU and \$0\.20 each ·/);
  assert.equal(spentText({ aiu: { value: 0 }, usd: { value: 0.41 }, workedMs: { value: 60_000 } }), "1 min · $0.41");
});

test("dollars are averaged over the jobs finished since they are counted, and the page says since when", () => {
  const v = viewOf(metricsPage.parse(figures(twoBills(at(24, 9)))));
  assert.equal(v.counted, "$ and tokens are counted from 24 Dec, when Capsule was updated.");
  const before = jobLines(figures(twoBills(at(26, 0))), "latest").find((j) => j.id === "A-001")!;
  assert.deepEqual([before.cost, before.time, before.why], ["48 AIU", "–", "counted from 26 Dec on"]);
});

test("a team billed in dollars alone has its page in dollars, with bars", () => {
  const t = twoBills(), l = t.ledger!;
  l.days = {}; l.sessions = {}; l.jobs = {};
  l.uncounted = { builder: "claude", reviewer: "pi", supervisor: "claude" };
  l.bills!.sessions = { p: l.bills!.sessions.p, b: { seat: "builder", provider: "claude", file: "b", offset: 1 }, s: { seat: "supervisor", provider: "claude", file: "s", offset: 1 } };
  l.bills!.jobs["A-001"] = { ...l.bills!.jobs["A-007"], usd: 0 };
  const page = metricsPage.parse(figures(t)), v = viewOf(page);
  assert.equal(page.cost.priced, false);
  assert.deepEqual([v.stats[1].value, v.stats[1].unit, v.stats[1].second, v.stats[1].notes[0]], ["$0.20", "", undefined, "at list price"]);
  assert.deepEqual([v.cost!.total, v.cost!.dollars, v.cost!.perDayLabel, v.cost!.kindsLabel], ["$1.20 in all, at list price", undefined, "$ per day, at list price", "What it went to, $"]);
  assert.deepEqual([v.members.cost, v.members.dollars, v.members.rows[0].name, v.members.rows[0].bar.length], [false, true, "reviewer", 1]);
  assert.deepEqual(jobLines(page, "latest").find((j) => j.id === "A-001")!.cost, "$1.20");
  assert.ok(v.jobs.filters.some(([k]) => k === "expensive"));
});

test("every dollar average leaves out a job finished before the count, also one of its first day", () => {
  const t = twoBills(at(24, 10, 30), { now: at(26, 12) });
  t.ledger!.bills!.days["2026-12-24"] = { reviewer: { review: { ...t.ledger!.bills!.days["2026-12-25"]!.reviewer!.review!, usd: 0.2e9 } } };
  const f = figures(t);
  // The first job ended at 10:00 on the 24th, before the count; the second at 11:00.
  assert.deepEqual(f.cost.usd!.perJobPerDay, [0.2, 0.6, 0]);
  assert.equal(f.cost.usd!.perJob.value, 0.28);
  const early = twoBills(at(24, 12), { now: at(26, 12) });
  assert.equal(figures(early).cost.usd!.perJobPerDay[0], null, "no job since the count: no average, not 0");
  const long = twoBills(at(20, 10, 30), { now: at(33, 12) });
  long.reports = new Map([...long.reports, ["A-001", at(20, 9)], ...["A-002", "A-003", "A-004", "A-005", "A-006"].map((id) => [id, at(21)] as const)]);
  long.ledger!.bills!.days = { "2026-12-20": long.ledger!.bills!.days["2026-12-25"]! };
  assert.equal(figures(long).compare!.before.usdPerJob, 0.24);
});

test("a stopped call and a turn without a total are said beside the dollars, which stay", () => {
  const t = twoBills(), b = t.ledger!.bills!;
  b.days["2026-12-25"]!.reviewer!.review!.stopped = 1;
  b.jobs["A-007"]!.stopped = 1;
  let f = figures(t);
  const note = "without 1 stopped call of reviewer";
  assert.deepEqual([f.cost.usd!.total, f.members.find((m) => m.name === "reviewer")!.usd], [{ value: 1.2, why: note }, { value: 1.2, why: note }]);
  assert.deepEqual(f.list.find((j) => j.id === "A-001")!.usd, { value: 1.2, why: "without 1 stopped call" });

  b.sessions.p = { seat: "reviewer", provider: "claude", file: "p", offset: 1, usd: 1.2e9, waiting: { "A-007": 1 } };
  b.days["2026-12-25"]!.reviewer!.review!.stopped = 0;
  b.jobs["A-007"]!.stopped = 0;
  f = figures(t);
  const open = "without a turn of reviewer that has no dollar total yet";
  assert.deepEqual([f.cost.usd!.total, f.list.find((j) => j.id === "A-001")!.usd], [{ value: 1.2, why: open }, { value: 1.2, why: open }]);
});

test("a team on Copilot alone has nothing of the dollars on its page", () => {
  const page = metricsPage.parse(figures(team())), v = viewOf(page);
  assert.deepEqual([page.cost.usd, v.counted, v.stats[1].second, v.cost!.dollars, v.cost!.table, v.cost!.note, v.members.dollars], [undefined, undefined, undefined, undefined, undefined, undefined, false]);
  assert.ok(page.members.every((m) => m.usd === undefined && m.tokens === undefined));
  assert.deepEqual([v.cost!.perDayLabel, v.cost!.kindsLabel], ["AIU per day", "What it went to, AIU"]);
});

test("a new team and a team without prices have no empty part and no wrong 0", () => {
  const one = figures(team({ rows: [task("A-001", "builder")], reports: new Map([["A-001", at(26, 11)]]), ledger: ledger([[26, "builder", "work", 425], [26, "supervisor", "sup", 0, 0]], { "A-001": 425 }), waits: { first: at(26, 9), intervals: [] } }));
  const v = viewOf(one);
  assert.deepEqual(v.stats.map((s) => [s.value, s.label, s.notes, s.bars]).slice(1), [
    ["425", "so far", ["per job: from 5 finished jobs on"], null], ["0", "the team waited for you", [], null], ["–", "problems in reviews", ["no job reviewed yet"], null],
  ]);
  assert.deepEqual([v.cost, v.daysNote, v.jobs.filters, v.members.notes], [null, undefined, [], []]);
  assert.deepEqual(v.members.rows.map((r) => [r.name, r.sub, r.cost]), [["builder", "1 min worked · 1 job", "425"], ["supervisor", "0 min worked", "0"], ["reviewer", "not started", "0"]]);

  const none = figures(team({ ledger: { ...emptyLedger(), uncounted: { builder: "codex", reviewer: "claude", supervisor: "codex" } } }));
  const w = viewOf(none);
  assert.deepEqual([w.stats.map((s) => s.label)[1], w.stats.length, w.cost, w.members.cost, w.members.worked], ["the team waited for you", 3, null, false, false]);
  assert.match(w.members.notes[0], /^No cost or working time: builder runs on codex, which gives no price/);
  assert.deepEqual([w.jobs.about, w.jobs.filters.map(([k]) => k), jobLines(none, "latest")[0].cost], ["Working time, each with its reviews.", ["latest", "problems"], ""]);
  assert.equal(entryLine({ version: "v", since: none.since, jobs: 6, total: none.cost.total, perJob: none.cost.perJob, waits: none.waits.times, priced: false }), "6 jobs finished · waited for you 3 times");
});

test("a gap is said beside the number, an unknown value is a dash with its reason", () => {
  const l = team().ledger!;
  l.sessions["s-builder"].missing = true;
  const page = figures(team({ ledger: l }));
  const v = viewOf(page);
  assert.deepEqual([v.stats[1].value, v.stats[1].notes], ["–", ["no log for builder"]]);
  assert.deepEqual([v.cost!.total, v.cost!.why], ["– AIU in all", "no log for builder"]);
  const builder = v.members.rows.find((r) => r.name === "builder")!;
  assert.deepEqual([builder.cost, builder.sub, builder.notes], ["–", "6 jobs", ["no log for builder"]]);
  assert.equal(jobLines(page, "latest")[0].why, "no log for builder");
  const partial = figures(team({ ledger: ledger([[24, "builder", "work", 101]], { "A-006": 8 }, { gone: ["A-001"] } as Partial<Ledger>) }));
  const note = partial.cost.total.why;
  if (note) assert.equal(viewOf(partial).cost!.why, note);
  assert.equal(entryLine({ version: "v", since: at(23), jobs: 134, total: { value: 36_700, why: "counted from 24 Dec on" }, perJob: { value: 274, why: "counted from 24 Dec on" }, waits: { value: 56 } }),
    "134 jobs finished · 274 AIU each (counted from 24 Dec on) · waited for you 56 times");
});

test("the entry line says how many requests the supervisor answered and what that cost", () => {
  const base = { version: "v", since: at(23), jobs: 2, total: { value: 10 }, perJob: { value: 5 }, waits: { value: 1 } };
  assert.match(entryLine({ ...base, asked: { n: 6, aiu: 70 } }), /· supervisor answered 6 requests, 70 AIU$/);
  assert.match(entryLine({ ...base, asked: { n: 1, aiu: null } }), /· supervisor answered 1 request, AIU not known$/);
  assert.doesNotMatch(entryLine(base), /supervisor answered/);
});

test("a comparison only with two weeks on record", () => {
  const rows = [1, 2].map((n) => task(`A-00${n}`, "builder"));
  const reports = new Map([["A-001", at(14)], ["A-002", at(21)]]);
  const f = figures(team({ rows, reports, ledger: ledger([[5, "builder", "work", 10], [20, "builder", "work", 20]], { "A-001": 10, "A-002": 20 }), waits: { first: at(4), intervals: [] } }));
  const v = viewOf(f);
  assert.match(v.subtitle, /^The last 7 days, 20 Dec to 26 Dec until 12:00, against the 7 before\.$/);
  assert.equal(v.stats[0].notes[0], "1 before");
  assert.equal(v.daysNote, "Per day, 13 Dec to 26 Dec. Narrow bars: the time before.");
});

test("the page is read again after a change that came while it was being read; an older server has none", async () => {
  const versions: Versions = { seen: "a" }, answers: ((v: string) => void)[] = [];
  const client = new QueryClient();
  const observer = new QueryObserver(client, metricsQuery("w", versions, () => new Promise<string>((done) => answers.push(done))));
  const stop = observer.subscribe(() => {});
  const look = () => { if (isBehind(versions, observer.getCurrentResult().isFetching)) void observer.refetch(); };
  const settle = () => new Promise((done) => setTimeout(done, 5));
  versions.seen = "b";
  look();
  answers[0]("page a");
  await settle();
  look();
  assert.equal(answers.length, 2);
  answers[1]("page b");
  await settle();
  look();
  assert.deepEqual([answers.length, observer.getCurrentResult().data], [2, "page b"]);
  stop();
  client.clear();

  assert.equal(isBehind({}, false), false); // no version from an older server
  assert.equal(spentText(undefined), "");
});

test("the Team view's rows show what is known, and say when reviews are in the sum", () => {
  assert.equal(spentText({ aiu: { value: 77 }, workedMs: { value: 300_000 } }), "5 min · 77 AIU");
  assert.equal(spentText({ aiu: { value: null, why: "x" }, workedMs: { value: 300_000 } }), "5 min");
  const f = figures(team());
  assert.deepEqual(f.reviewSpent.find((r) => r.id === "A-007"), { id: "A-007", aiu: { value: 5 }, workedMs: { value: 5000 } });
  assert.deepEqual(f.withReviews, ["A-001", "A-002", "A-003"]);
});

test("results that could not be read are not a clean result", () => {
  const blind = viewOf(metricsPage.parse(figures(team({ blocks: () => undefined }))));
  assert.equal(blind.jobs.problemsNote, "No problems are known. The review results of 3 jobs could not be read.");
  assert.equal(viewOf(metricsPage.parse(figures(team({ blocks: () => false })))).jobs.problemsNote, "No job had problems in review.");
  assert.equal(viewOf(metricsPage.parse(figures(team()))).jobs.problemsNote, undefined);
});

test("a missing number of the week before and a dashed kind say why", () => {
  const page = metricsPage.parse(figures(team({ now: at(26, 12), waits: { first: at(20), intervals: [[at(25), at(25, 10, 5)]] } })));
  page.compare = { last: { jobs: 6, aiuPerJob: 40, waits: 1, secondReview: { bad: 0, of: 1 } }, before: { jobs: 2, aiuPerJob: null, aiuWhy: "counted from 24 Dec on", waits: null, waitsWhy: "counted from 20 Dec on", secondReview: { bad: 0, of: 0, why: "the findings of 2 jobs could not be read" } } };
  page.cost.total = { value: null, why: "1 call has no price" };
  page.cost.kinds[3].aiu = { value: null, why: "1 call has no price" };
  const v = viewOf(page);
  assert.deepEqual(v.stats[1].notes, ["– before: counted from 24 Dec on"]);
  assert.ok(v.stats[2].notes.includes("– before: counted from 20 Dec on"));
  assert.deepEqual(v.stats[3].notes, ["before: the findings of 2 jobs could not be read"]);
  assert.deepEqual(v.cost!.kinds![3], { label: "Reviews", text: "–", size: 0, parts: v.cost!.kinds![3].parts, why: "1 call has no price" });

  // A week whose reason is not known is only called incomplete.
  page.compare.last = { ...page.compare.last, aiuPerJob: null, waits: null };
  delete page.compare.before.aiuWhy;
  const bare = viewOf(page);
  assert.deepEqual(bare.stats[1].notes, ["not complete for these days", "– before: not complete for those days"]);
  assert.ok(bare.stats[2].notes.includes("not recorded for all these days"));
});

test("each week says its own reason for a missing cost, not that of the whole", () => {
  const rows = [task("A-001", "builder-copy1"), task("A-002", "builder")];
  const reports = new Map([["A-001", at(15)], ["A-002", at(21)]]);
  const spent: Spent[] = [[13, "builder", "work", 1], [13, "supervisor", "sup", 1], [21, "builder", "work", 5, 1, 1]];
  const f = metricsPage.parse(figures(team({ rows, reports, ledger: ledger(spent, { "A-002": 5 }) })));
  assert.equal(f.compare!.before.aiuWhy, "without a clone's work on A-001");
  assert.equal(f.compare!.last.aiuWhy, "1 call has no price");
  assert.deepEqual(viewOf(f).stats[1].notes, ["1 call has no price", "– before: without a clone's work on A-001"]);

  // A member who began this week has no log: that says nothing about the week before.
  const later = [task("A-001", "builder"), task("A-002", "later")];
  const counted = ledger([[13, "builder", "work", 1], [15, "builder", "work", 3], [15, "supervisor", "sup", 1]], { "A-001": 3 });
  const g = metricsPage.parse(figures(team({ rows: later, members: ["builder", "later"], reports, ledger: counted })));
  assert.deepEqual(g.cost.total, { value: null, why: "no log for later" });
  assert.deepEqual(viewOf(g).stats[1].notes, ["not complete for these days", "– before: not complete for those days"]);
});

test("a reviewed job that cannot be judged is not called unreviewed", () => {
  const rows = [task("A-001", "builder"), task("A-002", "builder"), review("A-003", "reviewer", "A-001", "aaa", BAD), review("A-004", "reviewer", "A-002", "bbb", BAD)];
  const spent: Spent[] = [[13, "builder", "work", 1], [13, "supervisor", "sup", 1]];
  const note = "no reviewed job can be judged at a second review";
  const both = figures(team({ rows, reports: new Map([["A-001", at(15)], ["A-002", at(21)]]), ledger: ledger(spent) }));
  assert.deepEqual([both.compare!.before.secondReview, both.compare!.last.secondReview], [{ bad: 0, of: 0, unjudged: 1 }, { bad: 0, of: 0, unjudged: 1 }]);
  assert.deepEqual(viewOf(metricsPage.parse(both)).stats.at(-1)!.notes, [note, `– before: ${note}`]);

  const young = figures(team({ rows, reports: new Map([["A-001", at(25)]]) }));
  assert.deepEqual(viewOf(metricsPage.parse(young)).stats.at(-1)!.notes, [note]);
  const none = figures(team({ rows: [task("A-001", "builder")], reports: new Map([["A-001", at(21)]]), ledger: ledger(spent) }));
  assert.deepEqual(viewOf(metricsPage.parse(none)).stats.at(-1)!.notes, ["no job reviewed in these days", "no job reviewed before"]);
});

