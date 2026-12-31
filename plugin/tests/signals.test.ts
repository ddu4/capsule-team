// Signals: facts counted without a model, told to the supervisor once, at a wake, on a message it gets anyway, or on the team page only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { pageView, teamPage } from "../server/page.ts";
import { reflogEnv } from "../server/git.ts";
import { bare, CHARS, commandsOf, detect, fit, LIMITS, limitsOf, longCommands, rearm, type Call, type Facts, type Signal } from "../server/signal-rules.ts";
import { acted, delivered, lookForStuck, readCalls, sentLines } from "../server/signals.ts";
import { IDENTITY } from "../shared/team.ts";
import { setUp } from "./paseo.ts";

const M = 60_000;
const call = (id: string, start: number, more: Partial<Call> = {}): Call => ({ id, tool: "execute", start, failed: false, ...more });
const member = (calls: Call[], more: object = {}) => ({ name: "api", turn: 1, waits: [] as [number, number][], calls, ...more });
const stuck = (calls: Call[], now: number, more: object = {}) => detect({ now, members: [member(calls, more)] }).map((s) => [s.signal, s.level, s.text]);

test("a command is stuck from 10 minutes on, without the time spent waiting for an approval", () => {
  const running = [call("a", 0, { command: "npm run e2e" })];
  assert.deepEqual(stuck(running, 10 * M - 1), []);
  assert.deepEqual(stuck(running, 10 * M), [["stuck", "wake", "api has had one command running for 10 minutes: `npm run e2e`. It may be hanging, or just slow."]]);
  // One cause: what waits for the user is not also a long command.
  assert.deepEqual(stuck(running, 12 * M, { waits: [[0, 3 * M]] }), []);
  assert.equal(stuck(running, 13 * M, { waits: [[0, 3 * M]] }).length, 1);
  assert.equal(stuck(running, 10 * M, { supervisor: true })[0][1], "page");
});

test("three failures of one tool are stuck after a minute, and a success of that tool starts the count again", () => {
  const failed = [1, 2, 3].map((i) => call(`f${i}`, i * M, { end: i * M, failed: true }));
  assert.deepEqual(stuck(failed.slice(0, 2), 10 * M), []);
  assert.deepEqual(stuck(failed, 3 * M + M - 1), []);
  assert.equal(stuck(failed, 4 * M)[0][2], "api: execute has failed 3 times in this turn and did not succeed right after. It may be stuck on it.");
  assert.deepEqual(stuck([...failed, call("ok", 3 * M + 1, { end: 4 * M })], 9 * M), []);
  assert.deepEqual(stuck([...failed, call("late", 4 * M + 1, { end: 4 * M + 2 })], 9 * M), []);
  // Failures that were repaired do not count with the ones after.
  const more = [5, 6, 7].map((i) => call(`g${i}`, i * M, { end: i * M, failed: true }));
  const repaired = [...failed.slice(0, 2), call("ok", 3 * M, { end: 3 * M }), ...more.slice(0, 1)];
  assert.deepEqual(stuck(repaired, 20 * M), []);
  assert.match(stuck([...repaired, ...more.slice(1)], 20 * M)[0][2], /failed 3 times/);
  assert.equal(stuck([...failed, call("other", 3 * M + 1, { tool: "read", end: 3 * M + 2 })], 9 * M).length, 1);
});

test("comes back at the third return and finished-not-closed at three for 30 minutes", () => {
  const back = (times: number, more: object = {}) => detect({ now: 0, returns: [{ id: "A-001", times, open: true, ...more }] });
  assert.equal(back(2).length, 0);
  assert.equal(back(3)[0].text, "A-001 has come back 3 times. The ask, the member or the split of work may not fit.");
  assert.equal(back(3, { open: false }).length + back(3, { said: true }).length, 0);
  const unclosed = (n: number, age: number) => detect({ now: 100 * M, unclosed: ["A-001", "A-002", "A-003"].slice(0, n).map((id) => ({ id, since: 100 * M - age })) });
  assert.equal(unclosed(2, 60 * M).length + unclosed(3, 30 * M - 1).length, 0);
  assert.equal(unclosed(3, 30 * M)[0].text, "3 assignments were reported done over 30 minutes ago and are still open: A-001, A-002, A-003. They may be overlooked.");
  // Quiet until fewer than three are left.
  const facts: Facts = { now: 100 * M, unclosed: [{ id: "A-001", since: 0 }, { id: "A-002", since: 0 }] };
  assert.deepEqual(rearm(facts, LIMITS, { unclosed: "told", "back:A-001": "told" }), { "back:A-001": "told" });
});

test("at most three lines and about 300 characters ride on a message, the most important first", () => {
  const signal = (name: Signal["signal"], key: string, text: string): Signal => ({ signal: name, level: "attach", key, mark: "1", about: [key], text });
  const short = ["b", "u", "c", "d"].map((k, i) => signal((["back", "unclosed", "changed", "back"] as const)[i], k, k));
  assert.equal(fit(short).text, "Capsule noticed:\n- c\n- b\n- d");
  const long = fit([signal("back", "x", "x".repeat(200)), signal("back", "y", "y".repeat(200)), signal("back", "z", "z".repeat(90))]);
  assert.deepEqual(long.taken.map((s) => s.key), ["x", "z"]);
  assert.equal(fit([signal("back", "w", "w".repeat(500))]).text.length, "Capsule noticed:\n- ".length + CHARS);
  assert.equal(bare(`news\n\n${long.text}`), "news");
});

test("a team sets its own limits; 0 switches a signal off; without the setting the defaults hold", () => {
  assert.deepEqual(limitsOf(undefined), LIMITS);
  assert.deepEqual(limitsOf({ command_minutes: 0, failures: "many", returns: 5 }), { ...LIMITS, command_minutes: 0, returns: 5 });
  assert.equal(detect({ now: 100 * M, members: [member([call("a", 0, { command: "x" })])] }, limitsOf({ command_minutes: 0 })).length, 0);
});

/** The canonical timeline as Paseo gives it for Copilot: the tool is named by its kind, a call has a row when it starts and one when it ends,
 * a failed command is "completed", and a wait for a command's output is a read that names the shell only when it has returned. */
const row = (at: number, callId: string, status: string, detail: object, name = "execute") => ({ timestamp: new Date(at).toISOString(), item: { type: "tool_call", callId, name, status, detail } });
const shell = (at: number, callId: string, status: string, command: string, output?: string) => row(at, callId, status, { type: "shell", command, ...(output ? { output } : {}) });
const wait = (at: number, callId: string, status: string, content?: string) => row(at, callId, status, { type: "read", filePath: "Reading shell output", ...(content ? { content } : {}) }, "read");

test("a command followed over several waits is one command", async () => {
  const t0 = Date.parse("2026-12-24T10:00:00Z");
  const entries = [
    shell(t0, "c1", "running", "npm run e2e"), shell(t0 + M, "c1", "completed", "npm run e2e", "starting\n<command with shellId: 7 is still running after 60 seconds. The command is still running.>"),
    wait(t0 + M + 1000, "r1", "running"), wait(t0 + 6 * M, "r1", "completed", "more\n<command with shellId: 7 is still running after 300 seconds.>"),
    wait(t0 + 6 * M + 1000, "r2", "running"),
  ];
  const paseo = { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries }) } }) } } as any;
  const calls = await readCalls(paseo, "a", t0);
  assert.equal(calls.length, 3);
  const [one, ...rest] = commandsOf(calls, t0 + 10 * M);
  assert.deepEqual([one.command, one.since, rest.length], ["npm run e2e", t0, 0]);
  assert.equal(longCommands({ calls, waits: [] }, t0 + 10 * M, 10).length, 1);
  assert.equal(longCommands({ calls, waits: [] }, t0 + 10 * M - 1, 10).length, 0);
  // Ended, or no longer waited for: nothing to say.
  entries.push(wait(t0 + 8 * M, "r2", "completed", "done\n<shellId: 7 completed with exit code 0>"));
  assert.equal(commandsOf(await readCalls(paseo, "a", t0), t0 + 20 * M).length, 0);
  entries.pop(), entries.pop();
  assert.equal(longCommands({ calls: await readCalls(paseo, "a", t0), waits: [] }, t0 + 20 * M, 10).length, 0);
});

const skillOfSignals = '\n[skills]\nunblock = ""\n';

/** A team in which no skill is named for a signal, unless `skill` asks for the built-in one. */
async function team(t: TestContext, skill = false) {
  const x = setUp(t);
  const turns = new Map<string, any[]>();
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  (x.paseo.agents as any).ref = (id: string) => ({ ...ref(id), timeline: { refetch: async () => ({ entries: turns.get(id) ?? [] }) } });
  await x.create();
  if (!skill) appendFileSync(join(x.root, ".team/team.toml"), skillOfSignals);
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  const assign = (seat: string, ask: string, more: object = {}) => x.call(sup, "assign", { seat, summary: ask, ask, ...more });
  const report = (seat: string, id: string, extra: { must_fix?: string } & Record<string, unknown> = {}) => x.call(x.seat(seat), "report", { assignment: id, status: "done", result: "ok", nothing_learned: "routine", ...extra,
    ...(extra.must_fix && extra.must_fix !== "none" ? { must_fix: [{ point: extra.must_fix, shown: "seen" }] } : {}) });
  const toSup = () => x.sent.filter((s) => s.to === "supervisor").map((s) => s.text);
  const look = () => lookForStuck(x.paseo, board(), x.root, x.approvals, x.compactor);
  const state = () => JSON.parse(readFileSync(join(x.root, ".team/run/signals.json"), "utf8"));
  /** A member in a turn that started 30 minutes ago, with one command running for 20. */
  const hanging = (seat: string) => {
    const agent = x.seat(seat), now = Date.now();
    agent.status = "running";
    mkdirSync(join(x.root, ".team/run"), { recursive: true });
    writeFileSync(join(x.root, ".team/run/watch.json"), JSON.stringify({ silent: {}, stuck: [], ranAt: { [agent.id]: now - 30 * M } }));
    turns.set(agent.id, [shell(now - 20 * M, "c1", "running", "npm run e2e")]);
  };
  /** A member's turn starts. */
  const turn = (seat: string) => x.watch.turnStarted(x.seat(seat).id, x.seat(seat).metadata[IDENTITY]);
  return { ...x, turns, sup, board, assign, report, toSup, look, state, hanging, turn };
}

test("every signal to the supervisor ends with one clause that says what to do", () => {
  const failed = [1, 2, 3].map((i) => call(`f${i}`, i * M, { end: i * M, failed: true }));
  const found = [
    detect({ now: 20 * M, members: [member([call("a", 0, { command: "x" })])] }),
    detect({ now: 20 * M, members: [member(failed)] }),
    detect({ now: 20 * M, members: [member([], { silent: { since: "1", ms: 11 * M } })] }),
    detect({ now: 0, changed: [{ id: "A-002", of: "A-001", member: "web", type: "review", revision: 1, files: ["a"] }] }),
    detect({ now: 0, returns: [{ id: "A-001", times: 3, open: true }] }),
    detect({ now: 100 * M, unclosed: ["A-001", "A-002", "A-003"].map((id) => ({ id, since: 0 })) }),
  ].flat();
  assert.deepEqual(found.map((s) => s.signal), ["stuck", "stuck", "silent", "changed", "back", "unclosed"]);
  for (const s of found) assert.match(s.act ?? "", /^[^.]*(assign|close)[^.]*\.$/, s.text);
});

test("a signal names the skill for acting on signals only while the job has one", async (t) => {
  for (const skill of [true, false]) {
    const k = await team(t, skill);
    await k.assign("api", "Add login");
    k.hanging("api");
    await k.look();
    const [wake] = k.toSup().filter((s) => s.startsWith("Capsule signal:"));
    assert.equal(wake.includes("Skill act-on-signals: read .team/skills/act-on-signals/SKILL.md"), skill, wake);
  }
});

test("a stuck seat wakes the supervisor once, also after a restart, and only when the message went out", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  k.hanging("api");
  k.fail.send = true;
  await assert.rejects(k.look());
  k.fail.send = false;
  await k.look();
  await k.look();
  const wakes = k.toSup().filter((s) => s.startsWith("Capsule signal:"));
  assert.deepEqual(wakes, ["Capsule signal: api has had one command running for 20 minutes: `npm run e2e`. It may be hanging, or just slow. If it hangs, interrupt it: assign follow_up with now: true."]);
  // What was told is in a file, so a reload finds it.
  assert.deepEqual(Object.keys(k.state().told), ["stuck:api"]);
  assert.match(sentLines(k.root).join("\n"), /^In all: stuck 1 sent, 0 followed\n\d+ min ago, stuck \(api\), nothing followed yet$/);
  await k.assign("api", "Stop that test", { follow_up: "A-001" });
  assert.match(sentLines(k.root).join("\n"), /stuck 1 sent, 1 followed\n.*followed: follow-up A-001$/);
  const items = await teamPage({ paseo: k.paseo, approvals: k.approvals, watch: k.watch, compactor: k.compactor }, k.board(), k.root);
  assert.match(pageView(items, sentLines(k.root)).groups.at(-1)!.title, /Signals sent/);
});

test("a turn that shows nothing for 10 minutes wakes once per silence, and not while something runs or the computer sleeps", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  k.hanging("api");
  const agent = k.seat("api") as any, call = shell(Date.now(), "c1", "completed", "ls");
  k.turns.set(agent.id, [call]);
  agent.updatedAt = "first";
  const wakes = () => k.toSup().filter((s) => s.includes("no sign of life"));
  let now = Date.now();
  const pass = async (minutes: number) => { for (let i = 0; i < minutes * 2; i++) await lookForStuck(k.paseo, k.board(), k.root, k.approvals, k.compactor, (now += M / 2)); };
  await pass(0.5);
  await pass(9.5);
  assert.deepEqual(wakes(), []);
  // Eight hours without a look count for nothing: the last half minute has to pass awake.
  now += 8 * 60 * M;
  await pass(0.5);
  assert.deepEqual(wakes(), []);
  await pass(0.5);
  assert.equal(wakes().length, 1);
  assert.match(wakes()[0], /^Capsule signal: api has shown no sign of life for 10 minutes, with no command running and no approval waiting\./);
  await pass(20);
  assert.equal(wakes().length, 1);
  agent.updatedAt = "second";
  await pass(9);
  assert.equal(wakes().length, 1);
  await pass(2);
  assert.equal(wakes().length, 2);

  for (const busy of [
    () => k.turns.set(agent.id, [shell(Date.now(), "c2", "running", "sleep 3000")]),
    () => k.turns.set(agent.id, [{ timestamp: new Date().toISOString(), item: { type: "compaction", status: "loading" } }]),
    () => { k.turns.set(agent.id, [call]); agent.pendingPermissions = [{ id: "p" }]; },
  ]) {
    agent.updatedAt += "x";
    busy();
    await pass(30);
    assert.equal(wakes().length, 2);
  }
});

test("a silent supervisor is told to the user, not to itself", async (t) => {
  const k = await team(t);
  k.hanging("supervisor");
  k.turns.set(k.sup.id, []);
  (k.sup as any).updatedAt = "then";
  let now = Date.now(), mute: any;
  for (let i = 0; i <= 20; i++) mute = await lookForStuck(k.paseo, k.board(), k.root, k.approvals, k.compactor, (now += M / 2));
  assert.equal(mute?.signal, "silent");
  assert.equal(k.toSup().filter((s) => s.startsWith("Capsule signal:")).length, 0);
});

test("the supervisor's own long command is for the page, and nothing is sent without one", async (t) => {
  const k = await team(t);
  k.hanging("supervisor");
  await k.look();
  assert.equal(k.toSup().filter((s) => s.startsWith("Capsule signal:")).length, 0);
});

test("the third return rides on the next thing the supervisor gets, once", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  const again = async () => { await k.report("api", "A-001"); return k.assign("api", "More", { follow_up: "A-001" }); };
  assert.doesNotMatch(await again(), /Capsule noticed/);
  assert.doesNotMatch(await again(), /Capsule noticed/);
  assert.match(await again(), /\n\nCapsule noticed:\n- A-001 has come back 3 times\. The ask, the member or the split of work may not fit\. Change the request or the member with assign, or close as cancelled\.$/);
  await k.report("api", "A-001");
  assert.doesNotMatch(k.toSup().at(-1)!, /Capsule noticed/);
  assert.doesNotMatch(await k.assign("api", "Yet more", { follow_up: "A-001" }), /Capsule noticed/);
  assert.equal(k.state().counts.back.sent, 1);
});

test("a report carries the lines for work that is finished and not closed, only when it went out", async (t) => {
  const k = await team(t);
  for (const [i, seat] of ["api", "web", "api", "web"].entries()) await k.assign(seat, `Job ${i + 1}`);
  const old = new Date(Date.now() - 40 * M);
  for (const [seat, id] of [["api", "A-001"], ["web", "A-002"], ["api", "A-003"]]) {
    await k.report(seat, id);
    utimesSync(join(k.root, ".team/out", `${id}-${seat}.md`), old, old);
  }
  k.fail.send = true;
  await k.report("web", "A-004").catch(() => undefined);
  k.fail.send = false;
  assert.deepEqual(sentLines(k.root), [], "not told: the message did not go out");
  await k.report("web", "A-004");
  assert.match(k.toSup().at(-1)!, /^\[assignment: A-004[^]*\n\nCapsule noticed:\n- 3 assignments were reported done over 30 minutes ago and are still open: A-001, A-002, A-003\. They may be overlooked\. Check their reports, then close\.$/);
  assert.doesNotMatch(await k.call(k.sup, "close", { assignment: "A-004", status: "done" }), /Capsule noticed/);
});

test("a review that changed a file is told with its report; its findings file and Capsule's own are not counted", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  const edit = (path: string, i: number) => row(Date.now(), `e${i}`, "completed", { type: "edit", filePath: join(k.root, path) }, "edit");
  const reviewed = async (id: string, files: string[]) => {
    await k.assign("web", "Read it", { type: "review", of: "A-001" });
    const agent = k.seat("web");
    k.turn("web");
    k.turns.set(agent.id, [{ timestamp: new Date().toISOString(), item: { type: "user_message", text: `[type: review] [assignment: ${id} r1]` } }, ...files.map(edit)]);
    mkdirSync(join(k.root, ".team/out"), { recursive: true });
    writeFileSync(join(k.root, ".team/out/notes.md"), "F1: NOTE: fine");
    await k.report("web", id, { must_fix: "none", findings: ".team/out/notes.md" });
    return k.toSup().at(-1)!;
  };
  assert.doesNotMatch(await reviewed("A-002", [".team/out/notes.md", ".team/run/x.json", ".team/seats/web.md"]), /Capsule noticed/);
  writeFileSync(join(k.root, ".gitignore"), ".m0/\n");
  assert.doesNotMatch(await reviewed("A-003", [".m0/try/out.txt"]), /Capsule noticed/, "git ignores it");
  assert.match(await reviewed("A-004", [".team/out/notes.md", "api/login.ts", ".m0/try/out.txt"]), /\n\nCapsule noticed:\n- The review A-004 by web changed files: api\/login\.ts\. A review is meant to leave them alone\. Look with git; to undo, assign that to their owner\.$/);
  renameSync(join(k.root, ".git"), join(k.root, ".no-git"));
  assert.match(await reviewed("A-005", ["api/login.ts"]), /A review is meant to leave them alone\. To undo, assign that to their owner\.$/);
});

test("a follow-up before any report only changes the request: the work has not come back", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  const change = (ask: string) => k.assign("api", ask, { follow_up: "A-001" });
  for (const ask of ["Also logout", "And a test", "And docs", "Sorry, no docs"]) assert.doesNotMatch(await change(ask), /Capsule noticed/);
  for (const n of [1, 2]) {
    await k.report("api", "A-001");
    assert.doesNotMatch(await change(`Fix ${n}`), /Capsule noticed/);
    assert.doesNotMatch(await change(`Fix ${n}, and this`), /Capsule noticed/);
  }
  await k.report("api", "A-001");
  assert.match(await change("Fix 3"), /A-001 has come back 3 times/);
});

test("state that cannot be saved takes nothing back: the assignment stands, the report goes once, and it is not told again", async (t) => {
  const k = await team(t);
  mkdirSync(join(k.root, ".team/run/signals.json"), { recursive: true });
  t.mock.method(console, "error", () => {});
  await k.assign("api", "Add login");
  const again = async () => { await k.report("api", "A-001"); return k.assign("api", "More", { follow_up: "A-001" }); };
  await again(), await again();
  assert.match(await again(), /^A-001 [^]*Capsule noticed:\n- A-001 has come back 3 times/);
  assert.doesNotMatch(k.board().rows()[0].status, /cancelled/);
  const before = k.toSup().length;
  await k.report("api", "A-001");
  assert.equal(k.toSup().length, before + 1);
  await k.assign("web", "Add page");
  k.hanging("web");
  await k.look(), await k.look();
  assert.equal(k.toSup().filter((s) => s.startsWith("Capsule signal:")).length, 1);

  // The same on a message that carries lines: it has gone out, so the send has not failed.
  for (const [i, seat] of ["web", "web", "web"].entries()) await k.assign(seat, `Job ${i + 3}`);
  const old = new Date(Date.now() - 40 * M);
  k.seat("web").queue.length = 0;
  for (const id of ["A-002", "A-003", "A-004"]) {
    await k.report("web", id);
    utimesSync(join(k.root, ".team/out", `${id}-web.md`), old, old);
  }
  const sentBefore = k.toSup().length;
  assert.match(await k.report("web", "A-005"), /^Reported A-005/);
  assert.equal(k.toSup().length, sentBefore + 1);
  assert.match(k.toSup().at(-1)!, /Capsule noticed:/);
});

test("a command that waits for an approval wakes nobody until that is answered", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  k.hanging("api");
  k.seat("api").pendingPermissions.push({ id: "p1" });
  await k.look();
  assert.equal(k.toSup().filter((s) => s.startsWith("Capsule signal:")).length, 0);
  k.seat("api").pendingPermissions.length = 0;
  await k.look();
  assert.equal(k.toSup().filter((s) => s.startsWith("Capsule signal:")).length, 1);
});

test("a wait that could be for either of two shells names no command", () => {
  const calls = [call("a", 0, { command: "npm run dev", end: M, shell: "1", open: true }), call("b", 2 * M, { command: "npm run e2e", end: 3 * M, shell: "2", open: true }), call("r", 4 * M, { reading: true })];
  assert.deepEqual(stuck(calls, 11 * M), []);
  assert.deepEqual(stuck(calls, 12 * M).map((s) => s[2]), ["api is waiting for one of its commands; each has run for 10 minutes or more. It may be hanging, or just slow."]);
});

test("the round that stops a gate is a return too: two rounds and a linked assignment are three", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login", { review: "web" });
  for (const review of ["A-002", "A-003"]) {
    await k.report("api", "A-001");
    await k.report("web", review, { must_fix: "hash the password" });
  }
  assert.match(await k.assign("api", "Also add logout", { of: "A-001" }), /Capsule noticed:\n- A-001 has come back 3 times/);
});

test("only the handed-in findings file is exempt under .team/out, also with a space in its name", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  const edit = (path: string, i: number) => row(Date.now(), `e${i}`, "completed", { type: "edit", filePath: join(k.root, path) }, "edit");
  mkdirSync(join(k.root, ".team/out"), { recursive: true });
  writeFileSync(join(k.root, ".team/out/my findings.md"), "F1: NOTE: fine");
  k.turn("web");
  k.turns.set(k.seat("web").id, [{ timestamp: new Date().toISOString(), item: { type: "user_message", text: "[type: review] [assignment: A-002 r1]" } },
    ...[".team/out/my findings.md", ".team/out/A-001-extra.md"].map(edit)]);
  await k.report("web", "A-002", { must_fix: "none", findings: ".team/out/my findings.md" });
  assert.match(k.toSup().at(-1)!, /changed files: \.team\/out\/A-001-extra\.md\./);
});

test("an apply_patch edit, which the timeline gives without a file, is told by the file that was allowed, and not at all without one", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  // As recorded live with a GPT model: no path, and the file's new text where the patch would be.
  const patch = (callId: string, newString = "F1: NOTE: fine\n") => () => row(Date.now(), callId, "completed", { type: "edit", filePath: "apply_patch", oldString: "", newString }, "edit");
  const allow = async (callId: string, path: string, from?: string) => {
    const who = k.seat("web"), file = join(k.root, path), diff = from && `\ndiff --git a${join(k.root, from)} b${file}\n`;
    who.pendingPermissions.push({ id: `${callId}:${path}`, provider: "copilot", kind: "tool", name: "edit", title: from ? "Move and update file" : "Edit file", detail: { type: "edit", filePath: "apply_patch" }, actions: [{ id: "allow_once", behavior: "allow" }],
      metadata: { toolCallId: callId, rawRequest: { toolCall: { kind: "edit", locations: [{ path: file }], rawInput: { fileName: file, ...(diff ? { diff } : {}) } } } } });
    await k.approvals.consider(k.paseo, who.id, `${callId}:${path}`);
    assert.equal(who.pendingPermissions.length, 0, "allowed");
  };
  mkdirSync(join(k.root, ".team/out"), { recursive: true });
  const reviewed = async (id: string, entries: (() => object)[], allowed: [string, string, string?][] = []) => {
    await k.assign("web", "Read it", { type: "review", of: "A-001" });
    k.turn("web");
    k.turns.set(k.seat("web").id, [{ timestamp: new Date().toISOString(), item: { type: "user_message", text: `[type: review] [assignment: ${id} r1]` } }, ...entries.map((e) => e())]);
    for (const [callId, path, from] of allowed) await allow(callId, path, from);
    writeFileSync(join(k.root, ".team/out/notes.md"), "F1: NOTE: fine");
    await k.report("web", id, { must_fix: "none", findings: ".team/out/notes.md" });
    return k.toSup().at(-1)!;
  };
  assert.doesNotMatch(await reviewed("A-002", [patch("c1")], [["c1", ".team/out/notes.md"]]), /Capsule noticed/);
  assert.match(await reviewed("A-003", [patch("c2")], [["c2", ".team/out/notes.md"], ["c2", "web/a.ts"]]), /The review A-003 by web changed files: web\/a\.ts\. /);
  assert.doesNotMatch(await reviewed("A-004", [patch("c3", "*** Update File: web/in-the-text.md\n")]), /Capsule noticed/);
  // A patch that does reach the timeline names its files itself.
  const whole = () => row(Date.now(), "c4", "completed", { type: "edit", filePath: "apply_patch", unifiedDiff: "*** Begin Patch\n*** Update File: web/b.ts\n@@\n-a\n+b\n*** End Patch" }, "edit");
  assert.match(await reviewed("A-005", [whole]), /changed files: web\/b\.ts\. /);
  // A move takes the source away, also when it goes to a file that does not count.
  assert.match(await reviewed("A-006", [patch("c5")], [["c5", ".team/out/notes.md", "web/old.ts"]]), /changed files: web\/old\.ts\. /);
});

test("a close as done follows neither a stuck member nor changed files; an assignment, a follow-up and a cancel do", async (t) => {
  const k = await team(t);
  mkdirSync(join(k.root, ".team/run"), { recursive: true });
  const all = (["stuck", "changed"] as const).map((signal) => ({ signal, level: "wake", key: signal, mark: "1", about: ["A-001"], text: `${signal}.` }));
  writeFileSync(join(k.root, ".team/run/signals.json"), JSON.stringify({ waking: all }));
  delivered(k.root, all.map((s) => `Capsule signal: ${s.text}`).join("\n"));
  acted(k.root, "closed", ["A-001"]);
  assert.deepEqual([k.state().counts.stuck.followed, k.state().counts.changed.followed], [0, 0]);
  acted(k.root, "cancelled", ["A-001"]);
  assert.deepEqual([k.state().counts.stuck.followed, k.state().counts.changed.followed], [1, 1]);
  assert.match(sentLines(k.root).at(-1)!, /^\d+ min ago, [^:]*\), followed: cancelled A-001$/);
});

test("one of a thing is not named in the plural", () => {
  const facts = { now: M, members: [member([call("a", 0, { command: "npm run e2e" })])], unclosed: [{ id: "A-001", since: 0 }] };
  assert.deepEqual(detect(facts, { ...LIMITS, command_minutes: 1, unclosed: 1, unclosed_minutes: 1 }).map((s) => s.text.split(":")[0]),
    ["api has had one command running for 1 minute", "1 assignment was reported done over 1 minute ago and is still open"]);
});

test("after two blocking rounds, the follow-up that starts the gate over is the third return", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login", { review: "web" });
  for (const review of ["A-002", "A-003"]) {
    await k.report("api", "A-001");
    await k.report("web", review, { must_fix: "hash the password" });
  }
  assert.match(await k.assign("api", "Fix A-001-F2", { follow_up: "A-001" }), /Capsule noticed:\n- A-001 has come back 3 times/);
  await k.report("api", "A-001");
  assert.doesNotMatch(await k.assign("api", "Again", { follow_up: "A-001" }), /Capsule noticed/);
  assert.equal(k.state().counts.back.sent, 1);
});

test("the handed-in findings file is exempt however its path was written", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  const edit = (filePath: string, i: number) => row(Date.now(), `e${i}`, "completed", { type: "edit", filePath }, "edit");
  mkdirSync(join(k.root, ".team/out"), { recursive: true });
  writeFileSync(join(k.root, ".team/out/my findings.md"), "F1: NOTE: fine");
  k.turn("web");
  const turn = [{ timestamp: new Date().toISOString(), item: { type: "user_message", text: "[type: review] [assignment: A-002 r1]" } }, edit("./.team/out/my findings.md", 1)];
  k.turns.set(k.seat("web").id, turn);
  await k.report("web", "A-002", { must_fix: "none", findings: ".team/out/my findings.md" });
  assert.doesNotMatch(k.toSup().at(-1)!, /changed files/);
  await k.assign("web", "Again", { follow_up: "A-002" });
  k.turn("web");
  k.turns.set(k.seat("web").id, [{ timestamp: new Date().toISOString(), item: { type: "user_message", text: "[type: review] [assignment: A-002 r2]" } }, edit("./api/login.ts", 2)]);
  await k.report("web", "A-002", { must_fix: "none", findings: ".team/out/my findings.md" });
  assert.match(k.toSup().at(-1)!, /changed files: api\/login\.ts\./);
});

const commit = (root: string, member: string, path: string) => {
  const git = (...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, ...reflogEnv(member) } });
  writeFileSync(join(root, path), "changed");
  git("add", path), git("commit", "-q", "-m", path);
};
const header = (r: number) => ({ timestamp: new Date().toISOString(), item: { type: "user_message", text: `[type: review] [assignment: A-002 r${r}]` } });
/** A team with one commit already. */
async function inTurns(t: TestContext) {
  const k = await team(t);
  commit(k.root, "user", "seed.txt");
  return k;
}

test("a turn whose start was not seen tells of nothing, edits included", async (t) => {
  const k = await inTurns(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "What about login?", { type: "consult", of: "A-001" });
  const web = k.seat("web");
  const asked = { timestamp: new Date().toISOString(), item: { type: "user_message", text: "[type: consult] [assignment: A-002 r1]" } };
  k.turn("web");
  k.turns.set(web.id, [asked, row(Date.now(), "e1", "completed", { type: "edit", filePath: join(k.root, "api/login.ts") }, "edit")]);
  k.watch.turnEnded(web.id, web.metadata[IDENTITY], false);
  await k.report("web", "A-002", { must_fix: "none" });
  assert.doesNotMatch(k.toSup().join("\n"), /changed files/);
});

test("older commits that a switch of branch brings under HEAD are not the review's", async (t) => {
  const k = await inTurns(t);
  const git = (...args: string[]) => spawnSync("git", ["-C", k.root, ...args], { env: { ...process.env, ...reflogEnv("web") } });
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  const main = git("branch", "--show-current").stdout.toString().trim();
  git("checkout", "-q", "-b", "other");
  commit(k.root, "web", "old.txt");
  git("checkout", "-q", main);
  await k.assign("web", "What about login?", { type: "consult", of: "A-001" });
  k.turn("web");
  git("checkout", "-q", "other");
  await k.report("web", "A-002", { must_fix: "none" });
  assert.doesNotMatch(k.toSup().join("\n"), /changed files/);
});

for (const revision of [1, 2]) test(`a consult queued behind a task is not told of the task's commits (r${revision})`, async (t) => {
  for (const sameTurn of [false, true]) {
    const k = await inTurns(t);
    await k.assign("api", "Add login");
    await k.report("api", "A-001");
    if (revision === 2) {
      await k.assign("web", "What about it?", { type: "consult", of: "A-001" });
      k.turn("web");
      await k.report("web", "A-002", { must_fix: "none" });
    }
    await k.assign("web", "Add page");
    k.turn("web"); // for the task
    if (revision === 1) await k.assign("web", "What about it?", { type: "consult", of: "A-001" });
    else await k.assign("web", "And now?", { follow_up: "A-002" });
    const task = revision === 1 ? "A-002" : "A-003", consult = revision === 1 ? "A-003" : "A-002";
    commit(k.root, "web", "page.txt");
    await k.report("web", task);
    if (!sameTurn) k.turn("web");
    k.turns.set(k.seat("web").id, [{ timestamp: new Date().toISOString(), item: { type: "user_message", text: `[type: consult] [assignment: ${consult} r${revision}]` } }]);
    await k.report("web", consult, { must_fix: "none" });
    assert.doesNotMatch(k.toSup().join("\n"), /changed files/, sameTurn ? "same turn" : "a turn of its own");
  }
});

test("a review that commits in its own turn is told, also when the request has left the timeline", async (t) => {
  const k = await inTurns(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  commit(k.root, "web", "before-the-turn.txt");
  k.turn("web");
  commit(k.root, "web", "late.txt");
  await k.report("web", "A-002", { must_fix: "none" });
  assert.match(k.toSup().at(-1)!, /changed files: late\.txt\./);
  await k.assign("web", "Read it again", { follow_up: "A-002" });
  k.turn("web");
  k.turns.set(k.seat("web").id, [header(2)]);
  await k.report("web", "A-002", { must_fix: "none" });
  assert.doesNotMatch(k.toSup().at(-1)!, /changed files/);
});

test("a turn that reports two assignments tells of no commit", async (t) => {
  const k = await inTurns(t);
  await k.assign("web", "Add page");
  k.turn("web");
  await k.assign("web", "What about login?", { type: "consult" });
  commit(k.root, "web", "page.txt");
  await k.report("web", "A-002", { must_fix: "none" });
  await k.report("web", "A-001");
  assert.doesNotMatch(k.toSup().join("\n"), /changed files/);
});

test("the rework of a consult that its reviewer asked for is judged too", async (t) => {
  const k = await inTurns(t);
  await k.assign("web", "What about login?", { type: "consult", review: "api" });
  k.turn("web");
  await k.report("web", "A-001", { must_fix: "none" });
  k.turn("api");
  await k.report("api", "A-002", { must_fix: "say which file" });
  k.turn("web");
  commit(k.root, "web", "rework.txt");
  await k.report("web", "A-001", { result: "F1: fixed" });
  k.turn("api");
  // The second round is a new request: a verdict under the old number is sent back, not lost.
  assert.match(String(await k.report("api", "A-002", { must_fix: "none" })), /open request is A-003/);
  await k.report("api", "A-003", { must_fix: "none" });
  assert.match(k.toSup().join("\n"), /changed files: rework\.txt\./);
});

test("a second review is not told what the first one changed", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  const asked = (r: number, at: number) => ({ timestamp: new Date(at).toISOString(), item: { type: "user_message", text: `[type: review] [assignment: A-002 r${r}]` } });
  k.turn("web");
  const first = [asked(1, Date.now()), row(Date.now(), "e1", "completed", { type: "edit", filePath: join(k.root, "api/login.ts") }, "edit")];
  k.turns.set(k.seat("web").id, first);
  await k.report("web", "A-002", { must_fix: "none" });
  assert.match(k.toSup().at(-1)!, /changed files: api\/login\.ts/);
  await k.assign("web", "Read it again", { follow_up: "A-002" });
  k.turn("web");
  k.turns.set(k.seat("web").id, [...first, asked(2, Date.now())]);
  await k.report("web", "A-002", { must_fix: "none" });
  assert.doesNotMatch(k.toSup().at(-1)!, /changed files/);
});

test("an action after many later signals still counts for the signal it follows", async (t) => {
  const k = await team(t);
  mkdirSync(join(k.root, ".team/run"), { recursive: true });
  const waking = Array.from({ length: 60 }, (_, i) => ({ signal: "stuck", level: "wake", key: `stuck:${i}`, mark: "1", about: [`a${i}`], text: `fact ${i}.` }));
  writeFileSync(join(k.root, ".team/run/signals.json"), JSON.stringify({ waking }));
  delivered(k.root, waking.map((s) => `Capsule signal: ${s.text}`).join("\n"));
  acted(k.root, "cancelled", ["a0"]);
  assert.equal(k.state().counts.stuck.followed, 1);
});

test("a team with a broken or missing state file still works", async (t) => {
  const k = await team(t);
  mkdirSync(join(k.root, ".team/run"), { recursive: true });
  writeFileSync(join(k.root, ".team/run/signals.json"), "{ broken");
  assert.match(await k.assign("api", "Add login"), /^A-001 started api\. Its report will arrive as a message\.$/);
});
