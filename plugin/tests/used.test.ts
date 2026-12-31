// What the whole team used: hours as clock time, AIU and dollars apart, and never a 0 for what is not known.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addBill, count, emptyBills, emptyLedger, type Ledger } from "../server/core/ledger.ts";
import type { Event } from "../server/core/log.ts";
import { emptyUsed, usedSince } from "../server/core/used.ts";
import { usedLine, usedView, weekLine } from "../server/used.ts";

const MIN = 60_000;
const start = Date.parse("2026-12-20T10:00:00.000Z");
const at = (minutes: number) => start + minutes * MIN;
let ids = 0;
const event = (minutes: number, type: string, data: object = {}) => ({ id: `e${++ids}`, type, timestamp: new Date(at(minutes)).toISOString(), data }) as unknown as Event;
const said = (minutes: number) => event(minutes, "user.message", { content: "Go" });
const worked = (minutes: number) => event(minutes, "assistant.message");
const call = (minutes: number, aiu?: number) => event(minutes, "session.usage_record", { usage: aiu === undefined ? {} : { copilotUsage: { totalNanoAiu: aiu * 1e9 } } });
const idle = (minutes: number) => event(minutes, "session.usage_checkpoint");

function team(from = 0) {
  const ledger: Ledger = emptyLedger();
  ledger.bills = emptyBills(0);
  ledger.bills.used = emptyUsed(from);
  const run = (seat: string, ...events: Event[]) => {
    ledger.sessions[seat] ??= { seat, offset: 0 };
    count(ledger, seat, events);
  };
  return { ledger, run, used: (since = 0) => usedSince(ledger, since)! };
}

test("hours are the clock time while anyone worked: overlaps count once, pauses and sleep not at all", () => {
  const t = team();
  t.run("api", said(0), worked(2), worked(4), idle(4));
  t.run("web", said(1), worked(3), worked(6), idle(6));
  assert.equal(t.used().hours.value, 6 * MIN);
  // A pause of 5 minutes inside a turn, and a night.
  t.run("api", said(20), worked(22), worked(27), worked(28));
  t.run("web", said(600), worked(601));
  assert.equal(t.used().hours.value, (6 + 2 + 1 + 1) * MIN);
  // Since a moment: only what lies after it, also of a stretch that began before.
  assert.equal(t.used(at(5)).hours.value, (1 + 2 + 1 + 1) * MIN);
  assert.equal(t.used(at(700)).hours.value, 0);
});

test("after a restart the count goes on: nothing twice, and the time it was down is no work", () => {
  const t = team(), log = [said(0), worked(2), call(3, 4)];
  t.run("api", ...log);
  const kept = JSON.parse(JSON.stringify(t.ledger)) as Ledger, later = [worked(40), call(41, 1)];
  count(kept, "api", later);
  assert.deepEqual([usedSince(kept, 0)!.hours.value, usedSince(kept, 0)!.aiu!.value], [4 * MIN, 5]);
  // A rewritten log is read from the start, without what was counted.
  kept.sessions.api!.skip = kept.sessions.api!.at;
  count(kept, "api", [...log, ...later]);
  assert.deepEqual([usedSince(kept, 0)!.hours.value, usedSince(kept, 0)!.aiu!.value], [4 * MIN, 5]);
});

test("AIU and dollars stay apart, and what is not known is 'at least' or 'not known', never 0", () => {
  const t = team();
  t.run("api", said(0), call(1, 412), idle(1));
  const bills = t.ledger.bills!;
  bills.sessions.p = { seat: "web", provider: "pi", file: "", offset: 0, ended: true };
  addBill(bills, "web", { kind: "work" }, at(2), { usd: 3.1e9, workedMs: 2 * MIN });
  let view = usedView(t.used())!;
  assert.deepEqual(view.rows.map((r) => r.value), ["2 min", "412 AIU", "$3.10"]);
  assert.deepEqual(view.notes, []);
  assert.match(usedLine(view), /estimate at list price, not your bill/);

  // A call without a price is "at least" in its own bill only.
  addBill(bills, "web", { kind: "work" }, at(3), { unpriced: 1 });
  view = usedView(t.used())!;
  assert.deepEqual(view.rows.map((r) => r.value), ["2 min", "412 AIU", "at least $3.10"]);
  assert.deepEqual(view.notes, ["Not all counted: web (a call without a price)."]);

  // Nothing known of a bill at all.
  const u = team();
  u.run("api", said(0), call(1), idle(1));
  assert.deepEqual(usedView(u.used())!.rows.map((r) => r.value), ["1 min", "not known"]);

  // A member of a provider that is not counted, a log that is gone, and a turn without its dollar total.
  u.ledger.uncounted.web = "codex";
  u.ledger.sessions.gone = { seat: "ops", offset: 0, missing: true };
  u.ledger.bills!.sessions.c = { seat: "docs", provider: "claude", file: "", offset: 0, ended: true, waiting: { "": 1 } };
  view = usedView(u.used())!;
  assert.deepEqual(view.rows.map((r) => r.value), ["at least 1 min", "not known", "not known"]);
  assert.equal(view.notes[0], "Not all counted: web (not counted), ops (no log), api (a call without a price), docs (a turn without a dollar total).");
  // What lies before the period asked about is no gap of it.
  assert.equal(usedView(u.used(at(60)))!.notes[0], "Not all counted: web (not counted), ops (no log), docs (a turn without a dollar total).");
});

test("the short line: each bill by itself, 'at least' for what misses something, never 0 for what is not known", () => {
  const t = team();
  assert.equal(weekLine(undefined), "last 7 days: not counted yet");
  assert.equal(weekLine(t.used()), "last 7 days: nothing used");
  t.run("api", said(0), call(1, 1840), idle(1));
  const bills = t.ledger.bills!;
  bills.sessions.p = { seat: "web", provider: "pi", file: "", offset: 0, ended: true };
  addBill(bills, "web", { kind: "work" }, at(2), { usd: 6.42e9, workedMs: 684 * MIN });
  assert.equal(weekLine(t.used()), "last 7 days: 11 h 24 min · 1.8k AIU · about $6.42");
  assert.equal(weekLine(t.used(), true), "last 7 days: at least 11 h 24 min · at least 1.8k AIU · at least $6.42");
  addBill(bills, "web", { kind: "work" }, at(3), { unpriced: 1 });
  assert.equal(weekLine(t.used()), "last 7 days: 11 h 24 min · 1.8k AIU · at least $6.42");
  assert.equal(weekLine(t.used(at(60))), "last 7 days: nothing used");

  // Counted only since an update: what was before is not in it.
  const late = team(at(10));
  late.run("api", said(11), worked(13), call(14, 2));
  assert.equal(weekLine(late.used(at(0))), "last 7 days: at least 3 min · at least 2.0 AIU");
  const none = team(at(10));
  none.ledger.uncounted.web = "codex";
  assert.equal(weekLine(none.used(at(0))), "last 7 days: hours not known");
});

test("a team counted before these sums: nothing from before, and the page says from when", () => {
  const t = team(at(10));
  t.run("api", said(0), call(1, 100), idle(1));
  t.run("api", said(9), worked(12), call(13, 2), idle(13));
  const used = t.used(at(0));
  assert.deepEqual([used.from, used.hours.value, used.aiu!.value], [at(10), 3 * MIN, 2]);
  assert.match(usedView(used)!.notes.join(), /^Counted since \d+ Dec, \d\d:\d\d\.$/);

  delete t.ledger.bills!.used;
  t.run("api", worked(14), call(15, 1));
  assert.equal(usedSince(t.ledger, 0), undefined);
});
