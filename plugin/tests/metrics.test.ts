// What the team costs and how long it works, counted from the logs into .team/run/metrics.json.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { count, dayOf, emptyLedger, PERMISSIONS, type Ledger } from "../server/core/ledger.ts";
import { askedOf } from "../server/numbers.ts";
import { catchUp, COUNT, countNew, countTurn, readLedger } from "../server/metrics.ts";
import { openTeam } from "../server/team.ts";
import { envelope, receivedAssignments, reportMessage, resumeMessage } from "../server/instructions.ts";
import { identityOf } from "../server/team.ts";
import { tmpdir } from "./core/helpers/teamkit.ts";
import { setUp, settle } from "./paseo.ts";

const start = new Date(2026, 11, 24, 10, 0, 0).getTime();
const DAY = dayOf(start);
/** `at`: minutes after the start. */
const line = (type: string, at: number, data: object = {}, more: object = {}) => `${JSON.stringify({ type, data, ...more, timestamp: new Date(start + at * 60_000).toISOString() })}\n`;
const usage = (at: number, aiu?: number, more: object = {}) => line("session.usage_record", at, { usage: aiu === undefined ? { inputTokens: 1 } : { copilotUsage: { totalNanoAiu: aiu * 1e9 } } }, more);
const said = (at: number, content: string) => line("user.message", at, { content });
const job = (id: string, more: Partial<Parameters<typeof envelope>[0]> = {}) => envelope({ id, revision: 1, type: "task", depth: "quick", seat: "api", ask: "Go", acceptance: [], ...more });

function logs(t: TestContext) {
  const before = { home: process.env.COPILOT_HOME, ...COUNT };
  process.env.COPILOT_HOME = tmpdir(t, "copilot-");
  COUNT.flush = 0;
  t.after(() => {
    if (before.home === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = before.home;
    Object.assign(COUNT, { slice: before.slice, flush: before.flush });
  });
  const path = (session: string) => join(process.env.COPILOT_HOME!, "session-state", session, "events.jsonl");
  const add = (session: string, ...lines: string[]) => {
    mkdirSync(join(path(session), ".."), { recursive: true });
    appendFileSync(path(session), lines.join(""));
  };
  return { path, add };
}

async function counting(t: TestContext) {
  const x = logs(t);
  const made = setUp(t);
  await made.create();
  const root = made.root;
  const file = join(root, ".team/run/metrics.json");
  mkdirSync(join(root, ".team/run"), { recursive: true });
  const sessions = (all: Record<string, string>) => {
    const ledger = emptyLedger();
    for (const [id, seat] of Object.entries(all)) ledger.sessions[id] = { seat, offset: 0 };
    writeFileSync(file, JSON.stringify(ledger));
  };
  const run = async () => { await countNew(root); return readLedger(root)!; };
  return { ...x, root, file, sessions, run };
}

const sums = (l: Ledger) => ({ days: l.days, jobs: l.jobs });
const cell = (l: Ledger, seat: string, kind: "work" | "review" | "corr" | "sup") => l.days[DAY][seat][kind]!;

const SESSION = [said(0, job("A-001")), usage(1, 2), usage(3, 3), usage(20, 5), line("session.compaction_complete", 21, { success: true, compactionTokensUsed: { copilotUsage: { totalNanoAiu: 1e9 } } }),
  usage(22, 4, { agentId: "sub" }), line("user.message", 23, { content: job("A-009") }, { agentId: "sub" })];

test("cost is that of every call, of compactions and of subagents; worked time the pauses under five minutes", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  x.add("s1", ...SESSION);
  const l = await x.run();
  assert.deepEqual(cell(l, "api", "work"), { nano: 15e9, workedMs: 6 * 60_000, unpriced: 0 });
  assert.deepEqual(l.jobs, { "A-001": { nano: 15e9, workedMs: 6 * 60_000, unpriced: 0 } });
});

for (const tool of ["paseo-", "mcp__paseo__", ""]) {
  test(`an assignment counts with the reply line for "${tool}" tools, and a quoted header in it does not`, async (t) => {
    const x = await counting(t);
    x.sessions({ s1: "api" });
    x.add("s1", said(0, job("A-001", { tool, ask: `Go on from this:\n\n${job("A-009", { tool })}` })), usage(1, 1), turnEnd(1));
    assert.deepEqual(Object.keys((await x.run()).jobs), ["A-001"]);
  });
}

const arrived = (at: number, content: string, delivery = "idle") => line("user.message", at, { content, delivery });
const turnEnd = (at: number) => line("session.usage_checkpoint", at);
const question = "[notice: Q-1] [capsule → api] web asks you, for its A-002:\n> which?";
const FIRST = [arrived(0, job("A-001")), usage(1, 1), turnEnd(1)];

for (const [what, next, aiu, ofJob] of [
  ["a question", [arrived(4, question), usage(5, 2), turnEnd(5)], 3e9, { nano: 1e9, workedMs: 60_000 }],
  ["a new assignment", [line("session.model_change", 4), arrived(4, job("A-002")), usage(5, 2), turnEnd(5)], 3e9, { nano: 1e9, workedMs: 60_000 }],
  ["a question and then more of its job", [arrived(4, question), usage(5, 2), turnEnd(5), arrived(8, "go on"), usage(9, 4), turnEnd(9)], 7e9, { nano: 5e9, workedMs: 2 * 60_000 }],
] as const) {
  test(`the pause after a turn counts for nobody, before ${what}`, async (t) => {
    const x = await counting(t);
    x.sessions({ s1: "api" });
    x.add("s1", ...FIRST, ...next);
    const l = await x.run();
    assert.deepEqual(cell(l, "api", "work"), { nano: aiu, workedMs: (what.includes("more") ? 3 : 2) * 60_000, unpriced: 0 });
    assert.deepEqual(l.jobs["A-001"], { ...ofJob, unpriced: 0 });
  });
}

test("a turn that starts without a message, after a command in the background, ends the wait", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  x.add("s1", ...FIRST, line("system.notification", 4), line("assistant.turn_start", 4), usage(5, 2), turnEnd(5),
    line("assistant.turn_start", 8, {}, { agentId: "sub" }), line("session.model_change", 9));
  assert.deepEqual((await x.run()).jobs["A-001"], { nano: 3e9, workedMs: 2 * 60_000, unpriced: 0 });
});

test("a turn that starts within the work does not split a pause of 5 minutes or more", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  x.add("s1", arrived(0, job("A-001")), usage(1, 1), line("assistant.turn_start", 4), usage(7, 1));
  assert.equal((await x.run()).jobs["A-001"].workedMs, 60_000);
});

test("time within a turn counts: a long tool, a message that steers, a question in the middle, a compaction between turns", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  x.add("s1", arrived(0, job("A-001")), usage(1, 1), arrived(3, question, "steering"), usage(4, 1), usage(7, 1), turnEnd(7),
    line("session.compaction_start", 9), line("session.compaction_complete", 10, { success: true }));
  assert.deepEqual((await x.run()).jobs["A-001"].workedMs, 8 * 60_000);
});

test("read in parts, after a restart, or cut in the middle of a line, the sums are those of one reading", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api", once: "api" });
  x.add("once", ...SESSION);
  const whole = sums(await x.run());
  const once = JSON.parse(readFileSync(x.file, "utf8")) as Ledger;

  x.sessions({ s1: "api" });
  const text = SESSION.join("");
  for (const to of [10, text.indexOf("A-001") + 2, SESSION[0].length + SESSION[1].length + 30, Buffer.byteLength(text) - 1, Buffer.byteLength(text)]) {
    const done = existsSync(x.path("s1")) ? readFileSync(x.path("s1")).length : 0;
    mkdirSync(join(x.path("s1"), ".."), { recursive: true });
    appendFileSync(x.path("s1"), Buffer.from(text).subarray(done, to)); // as bytes: a cut can fall inside a character
    await x.run(); // each call reads the file anew, as after a restart
  }
  assert.deepEqual(sums(readLedger(x.root)!), whole);
  assert.equal(once.sessions.once.offset, readLedger(x.root)!.sessions.s1.offset);

  x.sessions({ once: "api" });
  COUNT.slice = 1;
  assert.deepEqual(sums(await x.run()), whole);
  assert.deepEqual(sums(await x.run()), whole, "nothing is counted twice");
});

test("a log that is missing is marked, and one that got shorter keeps what was counted", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  assert.equal((await x.run()).sessions.s1.missing, true);
  assert.deepEqual(readLedger(x.root)!.days, {}, "not known is not 0");

  x.add("s1", said(0, job("A-001")), usage(1, 2), usage(2, 3));
  const l = await x.run();
  assert.equal(l.sessions.s1.missing, undefined);
  assert.equal(cell(l, "api", "work").nano, 5e9);

  truncateSync(x.path("s1"), Buffer.byteLength(said(0, job("A-001")) + usage(1, 2)));
  assert.equal(cell(await x.run(), "api", "work").nano, 5e9, "what is older than the last one counted is not counted again");
  x.add("s1", usage(4, 7));
  assert.equal(cell(await x.run(), "api", "work").nano, 12e9);

  rmSync(x.path("s1"));
  const gone = await x.run();
  assert.equal(gone.sessions.s1.missing, true);
  assert.equal(cell(gone, "api", "work").nano, 12e9);
});

test("what the supervisor's turns for permission questions cost is counted once per turn, and not known without a price", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "supervisor" });
  const asks = `${PERMISSIONS}\n\n#abc123 api`;
  const end = (at: number) => line("session.usage_checkpoint", at);
  x.add("s1", said(0, "Do it"), usage(1, 7), end(2), said(3, asks), usage(4, 2), said(4, `${PERMISSIONS} again`), usage(5, 3), end(6), said(7, "A report"), usage(8, 11), end(9));
  const l = await x.run();
  assert.deepEqual(l.decided, { nano: 5e9, unpriced: 0 });
  assert.equal(cell(l, "supervisor", "sup").nano, 23e9);
  assert.deepEqual(askedOf(x.root, 6), { n: 6, aiu: 5 });
  assert.equal(askedOf(x.root, 0), undefined);
  x.add("s1", said(10, asks), usage(11), end(12));
  await x.run();
  assert.deepEqual(askedOf(x.root, 7), { n: 7, aiu: null });
});

test("a call without a price, or on a line that cannot be read, is unknown and not 0", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  x.add("s1", said(0, job("A-001")), usage(1), usage(2, 1), '{"type":"session.usage_record", broken\n', line("session.compaction_complete", 3, { success: true }), line("session.compaction_complete", 4, { success: false }));
  assert.deepEqual(cell(await x.run(), "api", "work"), { nano: 1e9, workedMs: 4 * 60_000, unpriced: 3 });
});

test("an fyi asks for one short line, and is read with that reply line and with the one a chat or board still holds", async (t) => {
  // A request quoted in an fyi is not taken for one, which holds only if the fyi is read to its reply line.
  const now = job("A-009", { type: "fyi", ask: `They were told:\n\n${job("A-077")}` });
  const reply = 'Reply: write one short line ("Noted."), no report needed, then end your turn';
  assert.ok(now.endsWith(`\n${reply}`), now);
  for (const text of [now, now.replace(reply, "Reply: none needed, end your turn")]) {
    assert.deepEqual(receivedAssignments(`${text}\n\nTeam now:\n- api: A-001`, "A-009"), [text]);
    const x = await counting(t);
    x.sessions({ s1: "api" });
    x.add("s1", said(0, job("A-001")), usage(1, 1), said(2, text), usage(3, 2));
    const { jobs } = await x.run();
    assert.deepEqual([jobs["A-001"].nano, jobs["A-077"]], [3e9, undefined], text);
  }
});

test("the job of a call is the one the last message named: of jobs sent together the last, after a compaction the one that follows", async (t) => {
  const x = await counting(t);
  x.add("s1", said(0, `${job("A-001")}\n\n---\n\n${job("A-002")}`), usage(1, 1),
    said(2, job("A-009", { type: "fyi" })), said(2, "Go on."), usage(3, 2),
    said(4, resumeMessage({ board: openTeam(x.root)!, me: { root: x.root, role: "supervisor", seat: "supervisor" }, open: [job("A-007")], text: "Go on." })), usage(5, 4),
    said(6, job("A-003", { type: "review", from: "capsule" })), usage(7, 8),
    said(8, job("A-002", { revision: 2, from: "capsule", ask: "The review of commit abc1234 found problems: read .team/out/x.md. Fix what is right." })), usage(9, 16),
    said(10, job("A-001", { revision: 2 })), usage(11, 32),
    said(12, job("A-002", { revision: 3 })), usage(13, 64));
  x.add("s2", said(0, job("A-005")), said(1, reportMessage({ id: "A-005", revision: 1, seat: "api", status: "done", result: "r", checks: "c", sources: [], links: "none", base: "a", commits: "b", knowledge: "none", contractImpact: "none" })), usage(2, 128));
  x.sessions({ s1: "api", s2: "supervisor" });
  const l = await x.run();
  assert.equal(l.jobs["A-002"].nano, 87e9);
  assert.equal(l.jobs["A-001"].nano, 32e9);
  assert.equal(l.jobs["A-003"].nano, 8e9);
  assert.equal(l.jobs["A-007"], undefined);
  assert.equal(l.jobs["A-009"], undefined);
  assert.equal(l.jobs["A-005"], undefined, "what the supervisor does is no job's");
  assert.deepEqual([cell(l, "api", "work").nano, cell(l, "api", "review").nano, cell(l, "api", "corr").nano, cell(l, "supervisor", "sup").nano], [39e9, 8e9, 80e9, 128e9]);
});

test("a log rewritten and grown again loses no new call, also one made at the same time as a removed one", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  const head = said(0, job("A-001")), call = (at: number, aiu: number, id: string) => line("session.usage_record", at, { usage: { copilotUsage: { totalNanoAiu: aiu * 1e9 } } }, { id });
  const nano = async () => cell(await x.run(), "api", "work").nano / 1e9;
  x.add("s1", head, call(1, 2, "a"));
  assert.equal(await nano(), 2);

  // Grown past where it was read before it is looked at again.
  writeFileSync(x.path("s1"), head + call(2, 73, "b") + call(3, 89, "c"));
  assert.equal(await nano(), 164);

  truncateSync(x.path("s1"), Buffer.byteLength(head + call(2, 73, "b")));
  assert.equal(await nano(), 164);
  x.add("s1", call(3, 100, "d"));
  assert.equal(await nano(), 264);
  writeFileSync(x.path("s1"), head + call(2, 73, "b"));
  await x.run();
  x.add("s1", call(3, 1, "e"));
  assert.equal(await nano(), 265);
});

test("a log put in place with the old size and time is still looked at", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  const head = said(0, job("A-001")), call = (at: number, aiu: number, id: string) => line("session.usage_record", at, { usage: { copilotUsage: { totalNanoAiu: aiu * 1e9 } } }, { id });
  const nano = async () => cell(await x.run(), "api", "work").nano / 1e9, stamp = new Date(start);
  x.add("s1", head, call(1, 2, "a"));
  utimesSync(x.path("s1"), stamp, stamp);
  assert.equal(await nano(), 2);
  const other = `${x.path("s1")}.new`;
  writeFileSync(other, head + call(5, 1, "e"));
  utimesSync(other, stamp, stamp);
  renameSync(other, x.path("s1"));
  assert.equal(await nano(), 3);
});

test("a long or unfinished line is looked through once, a slice at a time", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  COUNT.slice = 1000;
  const start = said(0, job("A-001")) + usage(1, 2), long = `{"type":"tool.execution_complete","data":"${"x".repeat(5000)}`;
  x.add("s1", start, long);
  const state = (await x.run()).sessions.s1;
  assert.deepEqual([state.offset, state.seen], [Buffer.byteLength(start), Buffer.byteLength(start + long)]);
  x.add("s1", `"}\n`, said(2, `${job("A-002")}${"y".repeat(5000)}`), usage(3, 4));
  const l = await x.run();
  assert.deepEqual([l.jobs["A-001"].nano, l.jobs["A-002"].nano, l.sessions.s1.seen], [2e9, 4e9, undefined]);
  assert.equal(l.sessions.s1.offset, readFileSync(x.path("s1")).length);
});

test("a request that another one quotes does not set the job", async (t) => {
  const x = await counting(t);
  x.sessions({ s1: "api" });
  const quoted = job("A-009", { type: "review" });
  x.add("s1", said(0, job("A-001", { ask: `Reproduce with this message:\n\n${quoted}\n\n# New message\n\n${quoted}` })), usage(1, 2),
    said(2, `The user pasted:\n\n[assignment: A-008 r1] half of a message`), usage(3, 1));
  const l = await x.run();
  assert.deepEqual(Object.keys(l.jobs), ["A-001"]);
  assert.equal(cell(l, "api", "work").nano, 3e9);
});

test("a fault or a damaged metrics.json fails nothing: the count starts again, and a later version's file is left alone", async (t) => {
  const x = await counting(t);
  x.add("s1", said(0, job("A-001")), usage(1, 2));
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { id: "a", provider: "copilot", persistence: { sessionId: "s1" } } }) }) } } as unknown as PaseoApi;
  const me = { root: x.root, seat: "api" };
  for (const damage of ["{half", "[]", '{"v":1,"sessions":{"s1":{"seat":"api","offset":"x"}},"days":{},"jobs":{},"uncounted":{}}', '{"v":1,"sessions":{},"days":{"d":{"api":{"work":1}}},"jobs":{},"uncounted":{}}']) {
    writeFileSync(x.file, damage);
    await countTurn(paseo, me, "a", true);
    assert.equal(cell(readLedger(x.root)!, "api", "work").nano, 2e9, damage);
  }
  writeFileSync(x.file, '{"v":2,"more":1}');
  await countTurn(paseo, me, "a", true);
  assert.equal(readFileSync(x.file, "utf8"), '{"v":2,"more":1}');

  rmSync(x.file);
  mkdirSync(x.file); // cannot be read or written
  await countTurn(paseo, me, "a", true);
  await catchUp(paseo, [{ agent: { id: "a", provider: "copilot", persistence: { sessionId: "s1" } } as never, me: { ...me, role: "seat" } }]);
  await countTurn({ agents: { ref: () => { throw new Error("no connection"); } } } as never, me, "a", true);
});

test("a member that is not on Copilot is marked as not counted", async (t) => {
  const x = await counting(t);
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { id: "a", provider: "claude", persistence: { sessionId: "none" } } }) }) } } as unknown as PaseoApi;
  await countTurn(paseo, { root: x.root, seat: "api" }, "a", false);
  assert.deepEqual(readLedger(x.root)!.uncounted, {}, "before a turn there is nothing to tell yet");
  await countTurn(paseo, { root: x.root, seat: "api" }, "a", true);
  const l = readLedger(x.root)!;
  assert.deepEqual([l.uncounted, l.sessions, l.days], [{ api: "claude" }, {}, {}]);

  const nameless = { agents: { ref: () => ({ refresh: async () => ({ agent: { id: "b", provider: "codex" } }) }) } } as unknown as PaseoApi;
  await countTurn(nameless, { root: x.root, seat: "web" }, "b", true);
  assert.equal(readLedger(x.root)!.uncounted.web, "codex", "also without a session id");
});

test("a clone's cost and time count for its member and stay when the clone is gone", async (t) => {
  const { add } = logs(t);
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Review the login", ask: "Read api/a.ts", clone: true });
  const clone = x.seat("api-clone1");
  (clone as any).persistence = { sessionId: "c1" };
  add("c1", said(0, job("A-001")), usage(1, 2), usage(3, 3));

  // No turn of it was seen, as after a reload: the close still finds its session.
  await x.call(x.seat("api-clone1"), "report", { assignment: "A-001", status: "done", result: "Read it", nothing_learned: "routine" });
  await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "ok", nothing_learned: "routine" });
  await settle();
  await countNew(x.root);
  assert.ok(clone.archivedAt);
  assert.deepEqual(openTeam(x.root)!.local().copies, {});
  let l = readLedger(x.root)!;
  assert.deepEqual([l.sessions.c1.seat, cell(l, "api", "work").nano, l.jobs["A-001"].workedMs], ["api", 5e9, 3 * 60_000]);

  add("c1", usage(4, 1));
  await catchUp(x.paseo, [...x.agents.values()].flatMap((agent) => { const me = identityOf(agent.metadata); return me && !agent.archivedAt ? [{ agent: agent as never, me }] : []; }));
  l = readLedger(x.root)!;
  assert.equal(cell(l, "api", "work").nano, 6e9);
});

test("counted again from the log of compactions when the file was deleted", async (t) => {
  const x = await counting(t);
  x.add("old", said(0, job("A-001")), usage(1, 2));
  writeFileSync(join(x.root, ".team/run/compactions.jsonl"), `${JSON.stringify({ id: "1", member: "api-clone3", agent: "gone", session: "old", compacted: true })}\n`);
  const paseo = { agents: { ref: () => ({ refresh: async () => null }) } } as unknown as PaseoApi;
  const me = { agent: { id: "a", provider: "copilot" } as never, me: { root: x.root, role: "supervisor" as const, seat: "supervisor" } };
  await catchUp(paseo, [me]);
  assert.equal(cell(readLedger(x.root)!, "api", "work").nano, 2e9);
  assert.doesNotMatch(readFileSync(x.file, "utf8"), /Go|Ask|task/, "no message text");
});
