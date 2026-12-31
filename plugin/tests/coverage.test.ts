// What the figures of the last 7 days cover: plain only if nothing was missed, and hours that include long commands but no waits.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { writeFileSync } from "node:fs";
import { logPath, markAt } from "../server/core/log.ts";
import { usedSince } from "../server/core/used.ts";
import { catchUp, COUNT, countNew, countTurn, readLedger } from "../server/metrics.ts";
import { openTeam } from "../server/team.ts";
import { usedLine, usedView, weekLine } from "../server/used.ts";
import { tmpdir } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

const MIN = 60_000, DAY = 86_400_000;
let ids = 0;
/** `ago`: minutes before now. */
const event = (now: number) => (ago: number, type: string, data: object = {}) => ({ type, data, id: `e${++ids}`, timestamp: new Date(now - ago * MIN).toISOString() });

async function team(t: TestContext) {
  const before = { home: process.env.COPILOT_HOME, flush: COUNT.flush };
  process.env.COPILOT_HOME = tmpdir(t, "copilot-");
  COUNT.flush = 0;
  t.after(() => {
    COUNT.flush = before.flush;
    if (before.home === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = before.home;
  });
  const x = setUp(t);
  await x.create();
  const now = Date.now(), at = event(now);
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { id, provider: "copilot", persistence: { sessionId: id } } }) }) } } as unknown as PaseoApi;
  const add = (...events: object[]) => {
    mkdirSync(dirname(logPath("s")), { recursive: true });
    appendFileSync(logPath("s"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  };
  const turn = () => countTurn(paseo, { root: x.root, seat: "api" }, "s", true);
  const use = () => usedSince(readLedger(x.root)!, Date.now() - 7 * DAY)!;
  const line = () => weekLine(use());
  const said = (ago: number) => at(ago, "user.message", { content: "Go" });
  const call = (ago: number, aiu: number) => at(ago, "session.usage_record", { usage: { copilotUsage: { totalNanoAiu: aiu * 1e9 } } });
  const end = (ago: number) => at(ago, "session.usage_checkpoint");
  const tool = (ago: number, id: string, name = "bash", args: object = {}) => at(ago, "tool.execution_start", { toolCallId: id, toolName: name, arguments: args });
  const done = (ago: number, id: string, result: object = {}) => at(ago, "tool.execution_complete", { toolCallId: id, result });
  /** The worked time in the ledger. A run may cross midnight: each day then holds its part. */
  const worked = () => Object.values(readLedger(x.root)!.days).flatMap(Object.values).reduce((n, kinds) => n + (kinds.work?.workedMs ?? 0), 0);
  return { x, at, add, turn, use, line, worked, said, call, end, tool, done, metrics: join(x.root, ".team/run/metrics.json") };
}

test("a week that was read whole shows plain figures", async (t) => {
  const k = await team(t);
  k.add(k.said(20), k.call(19, 3), k.tool(18, "a"), k.done(17, "a"), k.end(16));
  await k.turn();
  assert.equal(k.line(), "last 7 days: 4 min · 3.0 AIU");
  assert.deepEqual(usedView(k.use())!.notes, []);
});

test("a command that runs longer than five minutes is work; waiting for the user is not", async (t) => {
  const k = await team(t);
  // Priced call at minute 0, a test run from 0 to 12, the checkpoint at 12.
  k.add(k.said(60), k.call(60, 2), k.tool(60, "a", "bash", { command: "npm test" }), k.done(48, "a"), k.end(48));
  await k.turn();
  assert.equal(k.line(), "last 7 days: 12 min · 2.0 AIU");

  // A request that waits for its answer 20 minutes, then a command of 1 minute; and a question to the user.
  k.add(k.said(40), k.tool(40, "b"), k.at(40, "permission.requested", { requestId: "r", permissionRequest: { toolCallId: "b" } }), k.at(20, "permission.completed", { requestId: "r", toolCallId: "b" }), k.done(19, "b"),
    k.tool(19, "c", "ask_user"), k.done(4, "c"), k.end(4));
  await k.turn();
  assert.equal(k.use().hours.value, 13 * MIN);
  assert.deepEqual(k.use().hours.missing, []);
});

test("a silence the log cannot explain makes the hours 'at least': a command cut by a restart", async (t) => {
  const k = await team(t);
  k.add(k.said(60), k.tool(60, "a"), k.at(30, "session.resume"), k.end(30));
  await k.turn();
  assert.equal(k.use().hours.value, 0);
  assert.deepEqual(k.use().hours.missing, [{ name: "api", why: "a long silence the log does not explain" }]);
});

test("a command that runs on after the turn counts when it ends; while it runs the figures say 'at least'", async (t) => {
  const k = await team(t);
  k.add(k.said(60), k.tool(60, "a", "bash", { mode: "sync" }), k.done(59, "a", { content: "<command with shellId: 1 is still running after 30 seconds>", structuredContent: { shellId: "1" } }), k.end(59));
  await k.turn();
  assert.deepEqual(k.use().hours.missing, [{ name: "api", why: "a command in the background" }]);
  k.add(k.at(40, "system.notification", { kind: { type: "shell_completed", shellId: "1", startedAt: Date.parse(k.at(60, "x").timestamp) } }), k.said(40), k.end(40));
  await k.turn();
  assert.equal(k.use().hours.value, 20 * MIN);
  assert.deepEqual(k.use().hours.missing, []);
});

test("a read that fails now is a gap, also if the chat's last counted event is older than the period", async (t) => {
  const k = await team(t);
  const old = 8 * 24 * 60;
  k.add(k.said(old + 2), k.call(old + 1, 5), k.end(old));
  await k.turn();
  assert.equal(k.line(), "last 7 days: nothing used");
  k.add(k.said(3), k.call(2, 23), k.end(1));
  renameSync(logPath("s"), `${logPath("s")}.away`);
  await k.turn();
  assert.equal(k.line(), "last 7 days: hours not known · AIU not known");
  assert.deepEqual(k.use().aiu!.missing, [{ name: "api", why: "no log" }]);
});

test("a turn that has not ended, a stopped call and a rewritten log are each named", async (t) => {
  const k = await team(t);
  const whys = () => [...new Set([...k.use().hours.missing, ...k.use().aiu!.missing].map((m) => m.why))];
  k.add(k.said(30), k.call(29, 3));
  await countNew(k.x.root);
  await k.turn();
  k.add(k.end(28));
  assert.deepEqual(whys(), ["a turn that has not ended"]);
  await k.turn();
  assert.deepEqual(whys(), []);

  k.add(k.said(20), k.at(19, "abort"));
  await k.turn();
  assert.deepEqual(whys(), ["a call without a price"]);
  assert.equal(k.line(), "last 7 days: 3 min · at least 3.0 AIU");

  writeFileSync(logPath("s"), `${JSON.stringify(k.said(5))}\n`);
  await k.turn();
  assert.ok(whys().includes("its log was rewritten"));
});

test("a chat that cannot be looked up, and a damaged count: never plain", async (t) => {
  const k = await team(t);
  k.add(k.said(20), k.call(19, 3), k.end(18));
  await k.turn();
  await countTurn({ agents: { ref: () => ({ refresh: async () => { throw new Error("gone"); } }) } } as unknown as PaseoApi, { root: k.x.root, seat: "api" }, "s", false);
  assert.deepEqual(k.use().hours.missing, [{ name: "api", why: "a chat that could not be looked up" }]);

  writeFileSync(k.metrics, "{\"v\":1}");
  t.mock.method(console, "error", () => {});
  const line = () => weekLine(usedSince(readLedger(k.x.root)!, Date.now() - 7 * DAY));
  assert.equal(line(), "last 7 days: hours not known");
  // The Metrics page and the lookup say the same.
  const view = usedView(usedSince(readLedger(k.x.root)!, Date.now() - 7 * DAY)!)!;
  assert.deepEqual(view.rows.map((r) => r.value), ["not known"]);
  assert.match(view.notes.join(" "), /Counted since /);
  // Only what happens from now on is counted.
  k.add(k.said(-1), k.call(-2, 1), k.end(-3));
  await k.turn();
  assert.match(line(), /^last 7 days: at least /);
});

test("a command that another turn overlaps counts for its whole run", async (t) => {
  // A test run from minute 0 to 20 that returns at 1; another turn at 10, or one that is running when it ends.
  for (const [from, to] of [[10, 11], [19, 21]] as const) {
    const k = await team(t);
    const run = k.said(40), shell = { structuredContent: { shellId: "1" }, content: "<command with shellId: 1 is still running after 30 seconds>" };
    const notice = k.at(20, "system.notification", { kind: { type: "shell_completed", shellId: "1", startedAt: Date.parse(run.timestamp) } });
    const other = [k.said(40 - from), ...(to > 20 ? [notice] : []), k.end(40 - to), ...(to > 20 ? [] : [notice])];
    k.add(run, k.tool(40, "a"), k.done(39, "a", shell), k.end(39), ...other);
    await k.turn();
    assert.equal(k.use().hours.value, Math.max(20, to) * MIN);
    assert.deepEqual(k.use().hours.missing, []);
    assert.equal(k.worked(), Math.max(20, to) * MIN);
  }
});

test("a command started to run on is named while it runs; stopping one does not start another", async (t) => {
  const k = await team(t);
  const id = { structuredContent: { shellId: "0" } };
  k.add(k.said(40), k.tool(40, "a", "bash", { mode: "async" }), k.done(40, "a", { ...id, content: "<command started in background with shellId: 0>" }), k.end(39));
  await k.turn();
  assert.deepEqual(k.use().hours.missing, [{ name: "api", why: "a command in the background" }]);
  k.add(k.said(38), k.tool(38, "b", "stop_bash", { shellId: "0" }), k.done(38, "b", { ...id, content: "<command with id: 0 stopped>" }), k.end(38));
  await k.turn();
  assert.deepEqual(k.use().hours.missing, []);
});

test("a last line that is cut is in no figure, so the figures say 'at least' until it ends", async (t) => {
  const k = await team(t);
  k.add(k.said(20), k.call(19, 3), k.end(18));
  await k.turn();
  const whole = `${JSON.stringify(k.call(2, 23))}\n`;
  appendFileSync(logPath("s"), whole.slice(0, -3));
  await k.turn();
  assert.equal(k.line(), "last 7 days: at least 2 min · at least 3.0 AIU");
  assert.deepEqual(k.use().aiu!.missing, [{ name: "api", why: "an unfinished line in its log" }]);
  appendFileSync(logPath("s"), `${whole.slice(-3)}${JSON.stringify(k.end(1))}\n`);
  await k.turn();
  assert.deepEqual(k.use().aiu!.missing, []);
  assert.equal(k.use().aiu!.value, 26);
});

test("a clone removed uncounted before it reported is named after the start", async (t) => {
  const k = await team(t);
  k.add(k.said(20), k.call(19, 3), k.end(18));
  await k.turn();
  openTeam(k.x.root)!.updateLocal((l) => { l.gone_clones = { "A-009": { of: "api", agent: "gone" } }; });
  const none = { agents: { ref: () => ({ refresh: async () => ({ agent: null }) }) } } as unknown as PaseoApi;
  const live = [{ agent: { id: "s", provider: "copilot", persistence: { sessionId: "s" } }, me: { root: k.x.root, seat: "api" } }];
  await catchUp(none, live as never);
  assert.equal(k.line(), "last 7 days: at least 2 min · at least 3.0 AIU");
  assert.deepEqual(k.use().aiu!.missing, [{ name: "api", why: "a clone removed before it was counted" }]);
  await catchUp(none, live as never);
  assert.equal(readLedger(k.x.root)!.bills!.used!.clones!.length, 1);
});

const running = (shellId: string) => ({ structuredContent: { shellId }, content: `<command with shellId: ${shellId} is still running after 30 seconds>` });
const notice = (shellId: string) => ({ kind: { type: "shell_completed", shellId } });

test("a command that is collected with read_bash has no known end: 'at least', with the reason", async (t) => {
  const k = await team(t);
  k.add(k.said(20), k.call(20, 2), k.tool(20, "a"), k.done(19, "a", running("1")), k.end(19),
    k.said(1), k.tool(1, "b", "read_bash", { shellId: "1" }), k.done(0, "b", { structuredContent: { shellId: "1" }, content: "<shellId: 1 completed with exit code 0>" }), k.end(0));
  await k.turn();
  assert.equal(k.line(), "last 7 days: at least 2 min · at least 2.0 AIU");
  assert.deepEqual(k.use().hours.missing, [{ name: "api", why: "a command whose start or end the log does not show" }]);
});

test("a shell whose launch was not seen is 'at least' when it is collected or stopped; a finished one read again is not", async (t) => {
  const id = { structuredContent: { shellId: "1" } };
  const done = { ...id, content: "<shellId: 1 completed with exit code 0>" };
  for (const [name, tool, result] of [["collected", "read_bash", done], ["still running", "read_bash", running("1")], ["stopped", "stop_bash", { ...id, content: "<command with id: 1 stopped>" }]] as const) {
    const k = await team(t);
    // The turn was cut before the launch's result was logged.
    k.add(k.said(20), k.tool(20, "a"), k.at(19, "abort"), k.said(1), k.tool(1, "b", tool, { shellId: "1" }), k.done(0, "b", result), k.end(0));
    await k.turn();
    assert.ok(k.use().hours.missing.some((m) => m.why === "a command whose start or end the log does not show"), name);
    assert.ok(k.use().hours.value <= 2 * MIN, name);
  }
  const k = await team(t);
  k.add(k.said(20), k.tool(20, "a"), k.done(19, "a", done), k.tool(19, "b", "read_bash", { shellId: "1" }), k.done(19, "b", done),
    k.tool(19, "c"), k.done(18, "c", running("2")), k.at(17, "system.notification", notice("2")),
    k.tool(16, "d", "read_bash", { shellId: "2" }), k.done(16, "d", { structuredContent: { shellId: "2" }, content: "<shellId: 2 completed with exit code 0>" }), k.end(16));
  await k.turn();
  assert.deepEqual(k.use().hours.missing, []);
});

test("a wait for permission before a command is in neither figure, whether it is stopped or ends by itself", async (t) => {
  for (const stopped of [true, false]) {
    const k = await team(t);
    k.add(k.said(20), k.tool(20, "a"), k.at(20, "permission.requested", { requestId: "r", permissionRequest: { toolCallId: "a" } }),
      k.at(10, "permission.completed", { requestId: "r", toolCallId: "a" }), k.done(9, "a", running("1")), k.end(9),
      ...(stopped ? [k.said(0), k.tool(0, "b", "stop_bash", { shellId: "1" }), k.done(0, "b", { structuredContent: { shellId: "1" }, content: "<command with id: 1 stopped>" }), k.end(0)]
        : [k.at(0, "system.notification", notice("1"))]));
    await k.turn();
    assert.equal(k.use().hours.value, 10 * MIN);
    assert.equal(k.worked(), 10 * MIN);
    assert.deepEqual(k.use().hours.missing, []);
  }
});

test("a test counts by its own shell id, whatever was started beside it", async (t) => {
  const k = await team(t);
  k.add(k.said(20), k.tool(20, "w", "bash", { mode: "async" }), k.done(20, "w", running("0")), k.tool(19.95, "t"), k.done(19, "t", running("1")), k.end(19),
    k.at(18, "system.notification", notice("0")), k.at(0, "system.notification", notice("1")));
  await k.turn();
  assert.equal(k.use().hours.value, 20 * MIN);
  assert.deepEqual(k.use().hours.missing, []);
});

test("what was read in between without being counted is named: the week is then 'at least'", async (t) => {
  const k = await team(t);
  k.add(k.said(30), k.call(29, 7), k.end(29));
  await k.turn();
  assert.equal(k.line(), "last 7 days: 1 min · 7.0 AIU");
  // A reader without these figures takes the next turn: it moves the offset and the last time on, and keeps what it does not know.
  k.add(k.said(20), k.call(19, 11), k.end(19));
  const ledger = JSON.parse(JSON.stringify(readLedger(k.x.root)!)), s = ledger.sessions.s;
  s.offset = statSync(logPath("s")).size;
  s.mark = markAt("s", s.offset);
  s.at = Date.parse(k.at(19, "x").timestamp);
  writeFileSync(k.metrics, JSON.stringify(ledger));
  k.add(k.said(10), k.call(9, 2), k.end(9));
  await countNew(k.x.root);
  assert.equal(k.line(), "last 7 days: at least 2 min · at least 9.0 AIU");
  assert.match(usedLine(usedView(k.use())!), /Not all counted: api \(counted by an older version\)\./);
});
