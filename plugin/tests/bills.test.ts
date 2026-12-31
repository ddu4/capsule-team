// Dollars and tokens of Pi and Claude Code members. The log lines and the numbers are those Pi and Claude Code wrote with a stand-in model.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { viewOf } from "../client/metrics.ts";
import { bookTotal, emptyLedger, isLedger, type Bill, type Ledger } from "../server/core/ledger.ts";
import { figures } from "../server/core/metrics.ts";
import { catchUp, COUNT, countNew, countTurn, readLedger } from "../server/metrics.ts";
import { usedSince } from "../server/core/used.ts";
import { envelope } from "../server/instructions.ts";
import { tmpdir } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

const start = Date.now() + 60_000;
/** `at`: seconds after the start; below 0 is before the count begins. */
const time = (at: number) => new Date(start + at * 1000).toISOString();
const lines = (...entries: object[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");
const job = (id: string) => envelope({ id, revision: 1, type: "task", depth: "quick", seat: "api", ask: "Go", acceptance: [] });
const usd = (n: number) => Math.round(n * 1e9);

let ids = 0;
const piUser = (at: number, text: string) => ({ type: "message", id: `u${++ids}`, timestamp: time(at), message: { role: "user", content: [{ type: "text", text }] } });
/** Input and cached of the nth call of the measured run: 1000 + n and 20000 + n, output 400 + n. */
const piUsage = (n: number, total: number) => ({ input: 1000 + n, output: 400 + n, cacheRead: 20000 + n, cacheWrite: 0, cost: { total } });
const piCall = (at: number, usage: object, stopReason = "stop", id = `a${++ids}`) => ({ type: "message", id, timestamp: time(at), message: { role: "assistant", usage, stopReason } });
const NOTHING = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };

const clUser = (at: number, text: string, more: object = {}) => ({ type: "user", uuid: `u${++ids}`, timestamp: time(at), promptSource: "sdk", isSidechain: false, message: { role: "user", content: [{ type: "text", text }] }, ...more });
const clUsage = (n: number) => ({ input_tokens: 1000 + n, output_tokens: 400 + n, cache_read_input_tokens: 20000 + n, cache_creation_input_tokens: 3000 + n });
const clCall = (at: number, n: number, stop: string | null = "end_turn", more: object = {}) => ({ type: "assistant", uuid: `a${++ids}`, timestamp: time(at), isSidechain: false, message: { id: `msg_${n}`, model: "claude-opus-5-6", usage: clUsage(n), stop_reason: stop }, ...more });
const clFailed = (at: number) => ({ type: "assistant", uuid: `a${++ids}`, timestamp: time(at), message: { id: `x${ids}`, model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, stop_reason: "stop_sequence" } });
const costState = (total: number) => ({ type: "cost-state", sessionId: "c", totalCostUSD: total });

const bookTotalOf = (root: string, session: string, total: number) => {
  const ledger = readLedger(root)!;
  bookTotal(ledger.bills!, session, usd(total));
  writeFileSync(join(root, ".team/run/metrics.json"), JSON.stringify(ledger));
};

async function team(t: TestContext) {
  const before = { claude: process.env.CLAUDE_CONFIG_DIR, copilot: process.env.COPILOT_HOME, flush: COUNT.flush };
  process.env.CLAUDE_CONFIG_DIR = tmpdir(t, "claude-");
  process.env.COPILOT_HOME = tmpdir(t, "copilot-");
  COUNT.flush = 0;
  t.after(() => {
    COUNT.flush = before.flush;
    for (const [name, value] of [["CLAUDE_CONFIG_DIR", before.claude], ["COPILOT_HOME", before.copilot]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const made = setUp(t);
  await made.create();
  const root = made.root, file = join(root, ".team/run/metrics.json"), pis = tmpdir(t, "pi-");
  mkdirSync(join(root, ".team/run"), { recursive: true });
  const project = join(process.env.CLAUDE_CONFIG_DIR, "projects", "-ws");
  mkdirSync(project, { recursive: true });
  const path = (session: string) => (session.startsWith("p") ? join(pis, `${session}.jsonl`) : join(project, `${session}.jsonl`));
  const add = (session: string, ...entries: object[]) => appendFileSync(path(session), lines(...entries));
  const agents = new Map<string, any>();
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: agents.get(id) }) }) } } as unknown as PaseoApi;
  const agent = (session: string, total?: number) => ({
    id: session, provider: session.startsWith("p") ? "pi" : "claude",
    persistence: { sessionId: session, ...(session.startsWith("p") ? { nativeHandle: path(session) } : {}) },
    lastUsage: total === undefined ? {} : { totalCostUsd: total },
  });
  /** The end of a turn of the member `seat` in this chat; `total`: what Paseo shows as its session total. */
  const turn = async (seat: string, session: string, total?: number, ended = true) => {
    agents.set(session, agent(session, total));
    await countTurn(paseo, { root, seat }, session, ended);
    return readLedger(root)!;
  };
  return { root, file, path, add, turn, paseo, agent };
}

const spent = (l: Ledger, seat: string) => Object.values(l.bills!.days).flatMap((day) => Object.values(day[seat] ?? {}))
  .reduce((a, c) => ({ usd: a.usd + c!.usd, input: a.input + c!.input, cached: a.cached + c!.cached, output: a.output + c!.output, unpriced: a.unpriced + c!.unpriced }), { usd: 0, input: 0, cached: 0, output: 0, unpriced: 0 });
const tokensOf = (...n: number[]) => ({ input: n.reduce((a, x) => a + 24000 + 3 * x, 0), cached: n.reduce((a, x) => a + 20000 + x, 0), output: n.reduce((a, x) => a + 400 + x, 0) });
const piTokens = (...n: number[]) => ({ input: n.reduce((a, x) => a + 21000 + 2 * x, 0), cached: n.reduce((a, x) => a + 20000 + x, 0), output: n.reduce((a, x) => a + 400 + x, 0) });

test("Pi: every call of its log, once; failed, stopped, compaction, model switch and a new chat included", async (t) => {
  const x = await team(t);
  x.add("p1", { type: "session", version: 3, id: "p1", timestamp: time(0) }, piUser(1, job("A-001")), piCall(2, piUsage(1, 0.0046051)));
  let l = await x.turn("api", "p1");
  assert.deepEqual(spent(l, "api"), { usd: usd(0.0046051), ...piTokens(1), unpriced: 0 });
  assert.deepEqual([l.uncounted.api, l.sessions, l.days], ["pi", {}, {}], "a member that is not counted is listed as such");
  assert.equal(l.bills!.jobs["A-001"]!.usd, usd(0.0046051));

  // A tool turn, then a failed and a stopped request, which Pi writes with zeros.
  x.add("p1", piUser(3, "please TOOL"), piCall(4, piUsage(6, 0.0046306), "toolUse"), { type: "message", id: "r1", timestamp: time(5), message: { role: "toolResult" } }, piCall(6, piUsage(7, 0.0046357)),
    piUser(7, "please FAIL"), piCall(8, NOTHING, "error"), piUser(9, "please HANG"), piCall(10, NOTHING, "aborted"));
  l = await x.turn("api", "p1");
  assert.deepEqual(spent(l, "api"), { usd: usd(0.0046051) + usd(0.0046306) + usd(0.0046357), ...piTokens(1, 6, 7), unpriced: 0 });

  // Compaction has its own usage; the model after it has another price.
  x.add("p1", { type: "compaction", id: "c1", timestamp: time(11), usage: { input: 2029, output: 829, cacheRead: 40029, cacheWrite: 0, cost: { total: 0.0093479 } } },
    { type: "model_change", id: "m2", timestamp: time(12) }, piUser(13, "hello other model"), piCall(14, piUsage(17, 0.046867)));
  l = await x.turn("api", "p1");
  const four = piTokens(1, 6, 7, 17);
  const all = { usd: usd(0.0046051) + usd(0.0046306) + usd(0.0046357) + usd(0.0093479) + usd(0.046867), input: four.input + 42058, cached: four.cached + 40029, output: four.output + 829, unpriced: 0 };
  assert.deepEqual(spent(l, "api"), all);

  // Counted again, as after a reload or a restart of the daemon: nothing twice.
  await catchUp(x.paseo, []);
  await countNew(x.root);
  l = await x.turn("api", "p1");
  assert.deepEqual(spent(l, "api"), all);

  // A new chat is another file.
  x.add("p2", { type: "session", version: 3, id: "p2", timestamp: time(20) }, piUser(21, job("A-002")), piCall(22, piUsage(19, 0.046969)));
  l = await x.turn("api", "p2");
  assert.equal(spent(l, "api").usd, all.usd + usd(0.046969));
  assert.equal(l.bills!.jobs["A-002"]!.usd, usd(0.046969));
});

test("Pi: a half-written last line waits, the same entry twice counts once, and a turn nobody watched is counted after a restart", async (t) => {
  const x = await team(t);
  const call = piCall(2, piUsage(1, 0.0046051));
  x.add("p1", piUser(1, job("A-001")));
  appendFileSync(x.path("p1"), JSON.stringify(call).slice(0, 40));
  let l = await x.turn("api", "p1");
  assert.equal(spent(l, "api").usd, 0);
  appendFileSync(x.path("p1"), `${JSON.stringify(call).slice(40)}\n${lines(call)}`);
  await countNew(x.root);
  l = readLedger(x.root)!;
  assert.deepEqual(spent(l, "api"), { usd: usd(0.0046051), ...piTokens(1), unpriced: 0 });

  x.add("p1", piUser(3, "more"), piCall(4, piUsage(5, 0.004625)));
  await catchUp(x.paseo, []);
  await countNew(x.root);
  assert.equal(spent(readLedger(x.root)!, "api").usd, usd(0.0046051) + usd(0.004625));
});

test("Pi: usage on a tool result is counted, as Pi's own total does, and a model priced 0 is unpriced", async (t) => {
  const x = await team(t);
  const result = { type: "message", id: "r1", timestamp: time(3), message: { role: "toolResult", usage: piUsage(2, 0.001) } };
  x.add("p1", piUser(1, job("A-001")), piCall(2, piUsage(1, 0.0046051), "toolUse"), result, piCall(4, piUsage(3, 0.002)));
  let l = await x.turn("api", "p1");
  assert.deepEqual(spent(l, "api"), { usd: usd(0.0046051) + usd(0.001) + usd(0.002), ...piTokens(1, 2, 3), unpriced: 0 });

  // Pi writes a cost of 0 for a model whose price it does not know: that is not a free call.
  x.add("p1", piUser(5, "more"), piCall(6, piUsage(4, 0)));
  l = await x.turn("api", "p1");
  assert.equal(spent(l, "api").unpriced, 1);
});

test("the team's use: members at once count once, the supervisor and a clone count, and a count from before goes on", async (t) => {
  const x = await team(t);
  x.add("p1", piUser(1, job("A-001")), piCall(61, piUsage(1, 0.5)));
  x.add("p2", piUser(31, "status"), piCall(91, piUsage(2, 0.25)));
  x.add("p3", piUser(91, job("A-002")), piCall(121, piUsage(3, 0.125)));
  await x.turn("api", "p1");
  await x.turn("supervisor", "p2");
  let l = await x.turn("api-clone1", "p3");
  let used = usedSince(l, 0)!;
  assert.deepEqual([used.usd, used.hours, used.aiu], [{ value: 0.875, missing: [] }, { value: 120_000, missing: [] }, undefined]);

  // A ledger without `bills.used`: the sums start now, and nothing before is filled in.
  delete l.bills!.used;
  writeFileSync(x.file, JSON.stringify(l));
  x.add("p1", piUser(130, "more"), piCall(132, piUsage(4, 1)));
  l = await x.turn("api", "p1");
  assert.equal(l.bills!.used!.from > Date.now() - 60_000, true);
  used = usedSince(l, 0)!;
  assert.deepEqual([used.usd!.value, used.hours.value], [1, 2_000]);
});

test("Pi: a call without a price is unpriced, not 0, and a log that is not there is missing", async (t) => {
  const x = await team(t);
  x.add("p1", piUser(1, job("A-001")), piCall(2, { input: 5, output: 6, cacheRead: 0, cacheWrite: 0 }));
  let l = await x.turn("api", "p1");
  assert.deepEqual([spent(l, "api").unpriced, spent(l, "api").output], [1, 6]);
  l = await x.turn("web", "p9");
  assert.deepEqual([l.bills!.sessions.p9!.missing, l.bills!.sessions.p9!.ended], [true, true]);
});

test("Claude: dollars are what Paseo's total grew by, tokens those of the log", async (t) => {
  const x = await team(t);
  x.add("c1", { type: "api-request-blob", hash: "h", message: {} }, clUser(1, job("A-001")), clCall(2, 1));
  let l = await x.turn("api", "c1", 0.031029);
  assert.deepEqual(spent(l, "api"), { usd: usd(0.031029), ...tokensOf(1), unpriced: 0 });

  // A message written in two lines is one call.
  x.add("c1", clUser(3, "please TOOL"), clCall(4, 16, null), clCall(4, 16, "tool_use"), clUser(5, "", { promptSource: undefined, message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }), clCall(6, 17));
  l = await x.turn("api", "c1", 0.15684);
  assert.deepEqual(spent(l, "api"), { usd: usd(0.15684), ...tokensOf(1, 16, 17), unpriced: 0 });
  assert.equal(l.bills!.jobs["A-001"]!.usd, usd(0.15684));

  // A failed turn costs nothing; a stopped one has no total, and the next one holds its cost.
  x.add("c1", clUser(7, "please FAIL"), clFailed(8));
  await x.turn("api", "c1", 0.15684);
  x.add("c1", clUser(9, "please HANG"), clCall(10, 34, null), clUser(11, "", { promptSource: undefined, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }));
  l = await x.turn("api", "c1");
  assert.equal(spent(l, "api").usd, usd(0.15684));
  assert.deepEqual(l.bills!.sessions.c1!.waiting, { "A-001": 1 });
  x.add("c1", clUser(12, "hello after stop"), clCall(13, 35));
  l = await x.turn("api", "c1", 0.46615);
  assert.deepEqual(spent(l, "api"), { usd: usd(0.46615), ...tokensOf(1, 16, 17, 34, 35), unpriced: 0 });
  assert.equal(l.bills!.sessions.c1!.waiting, undefined);

  // The turn's usage event twice, and a total that started again.
  l = await x.turn("api", "c1", 0.46615);
  assert.equal(spent(l, "api").usd, usd(0.46615));
  x.add("c1", clUser(14, "after a reload"), clCall(15, 41));
  l = await x.turn("api", "c1", 0.027573);
  assert.equal(spent(l, "api").usd, usd(0.46615) + usd(0.027573));

  // A new chat after /clear starts at nothing.
  x.add("c2", clUser(16, "hello"), clCall(17, 1));
  await x.turn("api", "c2", 0);
  l = await x.turn("api", "c2", 0.027573);
  assert.equal(spent(l, "api").usd, usd(0.46615) + 2 * usd(0.027573));
});

test("Claude: subagents and compaction write files of their own, and their calls count", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")), clCall(2, 24, "tool_use"));
  const dir = join(x.path("c1").replace(/\.jsonl$/, ""), "subagents");
  mkdirSync(join(dir, "model-calls"), { recursive: true });
  writeFileSync(join(dir, "agent-a1.jsonl"), lines(clUser(3, "please TOOL", { isSidechain: true }), clCall(4, 26, "tool_use", { isSidechain: true }), clCall(5, 27, "end_turn", { isSidechain: true })));
  x.add("c1", clCall(6, 25));
  let l = await x.turn("api", "c1", 0.37895);
  assert.deepEqual(spent(l, "api"), { usd: usd(0.37895), ...tokensOf(24, 25, 26, 27), unpriced: 0 });

  const came = { usage: { input_tokens: 1037, cache_creation_input_tokens: 3037, cache_read_input_tokens: 20037, output_tokens: 437 } };
  writeFileSync(join(dir, "model-calls", "calls.jsonl.record"), lines(
    { type: "attachment", uuid: "s1", timestamp: time(7), isSidechain: true, attachment: { type: "model_call", source: "compact", sent: {} } },
    { type: "attachment", uuid: "s2", timestamp: time(8), isSidechain: true, attachment: { type: "model_call", source: "compact", came } },
  ));
  x.add("c1", { type: "system", subtype: "compact_boundary", uuid: "b1", timestamp: time(9) }, clUser(9, "This session is being continued", { isCompactSummary: true, promptSource: undefined }));
  l = await x.turn("api", "c1", 0.53028);
  assert.deepEqual(spent(l, "api"), { usd: usd(0.53028), ...tokensOf(24, 25, 26, 27, 37), unpriced: 0 });
  l = await x.turn("api", "c1", 0.53028);
  assert.equal(spent(l, "api").input, tokensOf(24, 25, 26, 27, 37).input);
});

test("Claude: the last turn before a restart is read from the total it wrote when it closed", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")), clCall(2, 1));
  await x.turn("api", "c1", 0.53028);
  x.add("c1", clUser(3, "hello after reload"), clCall(4, 41), costState(0.5714364));
  // The daemon restarted before the end of that turn was seen: Paseo shows nothing yet.
  await catchUp(x.paseo, [{ agent: x.agent("c1") as never, me: { root: x.root, role: "seat" as never, seat: "api" } }]);
  let l = readLedger(x.root)!;
  assert.equal(spent(l, "api").usd, usd(0.5714364));
  x.add("c1", clUser(5, "hello after restart"), clCall(6, 42));
  l = await x.turn("api", "c1", 0.58048775);
  assert.equal(spent(l, "api").usd, usd(0.58048775));
});

test("a clone's chat counts for its member", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")), clCall(2, 1));
  x.add("p1", piUser(1, job("A-002")), piCall(2, piUsage(1, 0.0046051)));
  await x.turn("api-clone1", "c1", 0.0968544);
  const l = await x.turn("api-clone2", "p1");
  assert.equal(spent(l, "api").usd, usd(0.0968544) + usd(0.0046051));
});

test("Pi: a stopped call is said to be missing, a call written again much later counts once", async (t) => {
  const x = await team(t);
  const first = piCall(2, piUsage(1, 0.0046051));
  x.add("p1", piUser(1, job("A-001")), first, piCall(3, NOTHING, "aborted"), ...Array.from({ length: 45 }, (_, i) => piCall(4 + i, piUsage(1, 0.0001))));
  let l = await x.turn("api", "p1");
  const once = spent(l, "api");
  assert.equal(once.usd, usd(0.0046051) + 45 * usd(0.0001));
  assert.equal(l.bills!.jobs["A-001"]!.stopped, 1);
  x.add("p1", first);
  l = await x.turn("api", "p1");
  assert.deepEqual(spent(l, "api"), once);
});

test("a log line with a usage that cannot be read is a gap, one without is not", async (t) => {
  const x = await team(t);
  x.add("p1", piUser(1, job("A-001")), piCall(2, piUsage(1, 0.0046051)));
  appendFileSync(x.path("p1"), `not json, "usage":\\"quoted"\n`);
  let l = await x.turn("api", "p1");
  assert.equal(spent(l, "api").unpriced, 0);
  appendFileSync(x.path("p1"), `{"type":"message","message":{"usage":{"input":5\n`);
  l = await x.turn("api", "p1");
  assert.deepEqual([spent(l, "api").unpriced, l.bills!.jobs["A-001"]!.untold], [1, 1]);
});

test("a log that stops opening is missing until it opens again", async (t) => {
  const x = await team(t);
  x.add("p1", piUser(1, job("A-001")), piCall(2, piUsage(1, 0.0046051)));
  await x.turn("api", "p1");
  x.add("p1", piCall(3, piUsage(5, 0.004625)));
  chmodSync(x.path("p1"), 0);
  t.mock.method(console, "error", () => {});
  let l = await x.turn("api", "p1");
  assert.deepEqual([l.bills!.sessions.p1!.missing, spent(l, "api").usd], [true, usd(0.0046051)]);
  chmodSync(x.path("p1"), 0o600);
  l = await x.turn("api", "p1");
  assert.deepEqual([l.bills!.sessions.p1!.missing, spent(l, "api").usd], [undefined, usd(0.0046051) + usd(0.004625)]);
});

test("Claude: an older total that comes late is no new start", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")), clCall(2, 1));
  await x.turn("api", "c1", 0.1);
  bookTotalOf(x.root, "c1", 0.05);
  const l = await x.turn("api", "c1", 0.1);
  assert.equal(spent(l, "api").usd, usd(0.1));

  // Asked for before a turn that is booked meanwhile, answered after it.
  let release!: () => void;
  const slow = new Promise<void>((done) => (release = done));
  const old = x.agent("c1", 0.1);
  const paseo = { agents: { ref: () => ({ refresh: async () => (await slow, { agent: old }) }) } } as unknown as PaseoApi;
  const late = countTurn(paseo, { root: x.root, seat: "api" }, "c1", true);
  x.add("c1", clUser(3, "more"), clCall(4, 5));
  await x.turn("api", "c1", 0.2);
  release();
  await late;
  assert.equal(spent(readLedger(x.root)!, "api").usd, usd(0.2));
});

test("Claude: a compaction between two turns is paid on its own day", async (t) => {
  const x = await team(t);
  const midnight = new Date(start);
  midnight.setHours(24, 0, 0, 0);
  const night = (midnight.getTime() - start) / 1000;
  x.add("c1", clUser(night - 20, job("A-001")), clCall(night - 10, 1));
  await x.turn("api", "c1", 0.1);
  const dir = join(x.path("c1").replace(/\.jsonl$/, ""), "subagents", "model-calls");
  mkdirSync(dir, { recursive: true });
  const came = { usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  writeFileSync(join(dir, "calls.jsonl.record"), lines({ type: "attachment", uuid: "s", timestamp: time(night + 10), isSidechain: true, attachment: { type: "model_call", source: "compact", came } }));
  x.add("c1", { type: "system", subtype: "compact_boundary", uuid: "b", timestamp: time(night + 11) });
  const l = await x.turn("api", "c1", 0.2);
  const days = Object.values(l.bills!.days).map((d) => d.api!.work!.usd);
  assert.deepEqual(days, [usd(0.1), usd(0.1)]);
});

test("Claude: what a closed chat wrote books a turn that had no total", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")), clCall(2, 1));
  await x.turn("api", "c1", 0.1);
  x.add("c1", clUser(3, "stop me"), clCall(4, 5), clUser(5, "", { promptSource: undefined, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }));
  let l = await x.turn("api", "c1");
  assert.deepEqual(l.bills!.sessions.c1!.waiting, { "A-001": 1 });
  x.add("c1", costState(0.15));
  await countNew(x.root);
  l = readLedger(x.root)!;
  assert.deepEqual([spent(l, "api").usd, l.bills!.sessions.c1!.waiting], [usd(0.15), undefined]);
});

/** The page of the count, with the two jobs done. */
const pageOf = (l: Ledger) => figures({
  rows: ["A-001", "A-002"].map((id) => ({ id, type: "task", seat: "api", summary: id, status: "done", links: "" })),
  members: ["api", "web"], memberOf: (n) => n, ledger: l, counting: false, reports: new Map([["A-001", start + 50_000], ["A-002", start + 50_000]]), waits: undefined, now: start + 60_000,
});
const whys = (l: Ledger) => {
  const page = pageOf(l);
  return [page.cost.usd!.total, ...["A-001", "A-002"].map((id) => page.list.find((j) => j.id === id)!.usd!)].map((f) => f.why);
};
const interrupted = (at: number) => clUser(at, "", { promptSource: undefined, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
const open = "without a turn of api that has no dollar total yet";

test("Claude: a result written again opens no turn that waits for a total", async (t) => {
  const x = await team(t);
  const call = clCall(2, 1);
  x.add("c1", clUser(1, job("A-001")), call);
  await x.turn("api", "c1", 0.1);
  x.add("c1", call);
  const l = await x.turn("api", "c1", 0.1);
  assert.deepEqual([spent(l, "api").usd, l.bills!.sessions.c1!.waiting, pageOf(l).cost.usd!.total.why], [usd(0.1), undefined, undefined]);

  // One message in several lines that each end the turn is one turn.
  x.add("c1", clUser(3, "more"), clCall(4, 5), clCall(4, 5), clCall(5, 5));
  assert.deepEqual((await x.turn("api", "c1", 0.1)).bills!.sessions.c1!.waiting, { "A-001": 1 });
});

test("Claude: every job with a stopped turn says so until a total covers it", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")), clCall(2, 1));
  await x.turn("api", "c1", 0.1);
  x.add("c1", clUser(3, "go on"), clCall(4, 5, null), interrupted(5));
  await x.turn("api", "c1");
  x.add("c1", clUser(6, job("A-002")), clCall(7, 6, null), interrupted(8));
  let l = await x.turn("api", "c1");
  assert.deepEqual(whys(l), [open, open, open]);
  assert.equal(pageOf(l).members.find((m) => m.name === "api")!.usd!.why, open);

  l = await x.turn("api", "c1", 0.3);
  assert.deepEqual(whys(l), [undefined, undefined, undefined]);
  assert.equal(spent(l, "api").usd, usd(0.3));
});

test("Claude: a turn whose usage line cannot be read is no plain $0, and the dash of the tokens has its reason", async (t) => {
  const x = await team(t);
  x.add("c1", clUser(1, job("A-001")));
  appendFileSync(x.path("c1"), `{"type":"assistant","message":{"id":"m","usage":{"input_tokens":5\n`);
  const l = await x.turn("api", "c1");
  const api = pageOf(l).members.find((m) => m.name === "api")!;
  assert.deepEqual([api.usd, api.tokens], [{ value: null, why: "Paseo gives no dollar total for api" }, { value: null, why: "tokens of some calls are not known" }]);
  assert.deepEqual(viewOf(pageOf(l)).members.rows.find((r) => r.name === "api")!.notes.filter((n) => n.startsWith("tokens")), ["tokens of some calls are not known"]);
});

/** A ledger without `bills`: a Copilot chat, and members it does not count. */
const before = (): Ledger => ({ ...emptyLedger(), days: { "2026-12-20": { supervisor: { sup: { nano: 7e9, workedMs: 1000, unpriced: 0 } } } }, uncounted: { api: "claude", web: "pi" } });

test("a ledger without bills keeps its AIU, and bills only what comes after the first count", async (t) => {
  const x = await team(t);
  writeFileSync(x.file, JSON.stringify(before()));
  // Chats that ran before the first count and go on after it.
  x.add("p1", piUser(-600, job("A-001")), piCall(-599, piUsage(1, 0.5)), piUser(1, "go on"), piCall(2, piUsage(5, 0.004625)));
  x.add("c1", clUser(-600, job("A-002")), clCall(-599, 1), costState(0.4));
  let l = await x.turn("web", "p1");
  assert.ok(l.bills!.since > 0);
  assert.deepEqual(spent(l, "web"), { usd: usd(0.004625), ...piTokens(5), unpriced: 0 });
  assert.deepEqual(l.days, before().days);
  assert.equal(l.bills!.partial!["A-001"], true);

  // Claude: the first total seen holds what was before, so the count starts from it.
  l = await x.turn("api", "c1", 0.41, false);
  assert.equal(spent(l, "api").usd, 0);
  x.add("c1", clUser(3, "go on"), clCall(4, 5));
  l = await x.turn("api", "c1", 0.43);
  assert.deepEqual(spent(l, "api"), { usd: usd(0.43) - usd(0.41), ...tokensOf(5), unpriced: 0 });
});

test("Claude: an old chat first read after new calls counts from the total it closed with before them, or says it does not know", async (t) => {
  const x = await team(t);
  writeFileSync(x.file, JSON.stringify(before()));
  await x.turn("web", "p1");
  x.add("c1", clUser(-600, "earlier"), clCall(-599, 1), costState(0.4), clUser(1, job("A-002")), clCall(2, 5));
  let l = await x.turn("api", "c1", 0.43);
  assert.deepEqual([spent(l, "api").usd, spent(l, "api").unpriced], [usd(0.43) - usd(0.4), 0]);

  x.add("c2", clUser(-600, "earlier"), clCall(-599, 1), clUser(1, "now"), clCall(2, 5));
  l = await x.turn("api", "c2", 0.9);
  assert.deepEqual([spent(l, "api").usd, spent(l, "api").unpriced], [usd(0.43) - usd(0.4), 1]);
});

test("a reader that does not know bills accepts the file, and what it writes back is still all there", async (t) => {
  const x = await team(t);
  x.add("p1", piUser(1, job("A-001")), piCall(2, piUsage(1, 0.0046051)));
  await x.turn("web", "p1");
  const written = JSON.parse(readFileSync(x.file, "utf8")) as Ledger;
  // Such a reader checks isLedger and saves the whole object it read, with its own count added.
  assert.ok(isLedger(written));
  assert.equal(written.v, 1);
  assert.deepEqual(written.sessions, {}, "a chat in there would be taken for a Copilot log that is missing");
  written.days["2026-12-20"] = { supervisor: { sup: { nano: 1e9, workedMs: 0, unpriced: 0 } } };
  writeFileSync(x.file, JSON.stringify(written));
  x.add("p1", piUser(3, "more"), piCall(4, piUsage(5, 0.004625)));
  const l = await x.turn("web", "p1");
  assert.equal(spent(l, "web").usd, usd(0.0046051) + usd(0.004625));
  assert.equal(l.days["2026-12-20"]!.supervisor!.sup!.nano, 1e9);

  rmSync(x.file);
  writeFileSync(x.file, JSON.stringify({ ...written, bills: { since: "soon" } }));
  assert.equal((readLedger(x.root)!.bills as Bill | undefined), undefined, "damaged dollars start again, the rest stays");
  assert.ok(readLedger(x.root)!.days["2026-12-20"]);
});
