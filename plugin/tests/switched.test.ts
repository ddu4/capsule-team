// A chat that the user moved to another provider in Paseo's picker: Capsule sets it up again, or says that it does not see it.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { roleOf } from "../server/instructions.ts";
import { keepSafe, noteRan, repair } from "../server/switched.ts";
import { CLAUDE_OPTIONS as RULES_ONLY, openTeam, readRoster } from "../server/team.ts";
import { chooseShorten } from "../server/shorten.ts";
import { news } from "../server/told.ts";
import { CLAUDE_STARTED as CLAUDE_OPTIONS, sessionFile, setUp, type Agent } from "./paseo.ts";

let session = 0;
/** Set by `team`: the plugin hears that a turn of the chat completed. */
let completed: (a: Agent) => void;
const shown = (a: Agent, item: { type: string; [key: string]: unknown }) => (a.history ??= []).push({ timestamp: new Date().toISOString(), item });
const answers = (a: Agent) => { shown(a, { type: "assistant_message", text: "done" }); completed(a); };
/** As Paseo 0.22.3 does it: a new session on the other provider, without the start options; Claude Code runs for the switch's own turn, which completes. Without a session, as Paseo 0.23.0 moves a chat that gets no message. */
function move(a: Agent, provider: string, model = "m2", more: Partial<Agent> = {}) {
  Object.assign(a, { provider, model, options: {}, features: [], persistence: { sessionId: `s${++session}` }, started: provider === "claude" }, more);
  shown(a, { type: "provider_switch", toProvider: provider });
  if (a.persistence) answers(a);
}

async function team(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor"), board = () => openTeam(x.root)!;
  completed = (a) => noteRan(board(), a.id, a.persistence?.sessionId);
  const look = (a = sup, name = "supervisor") => keepSafe({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals }, board(), name, a.id);
  const sight = async (name = "supervisor") => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members.find((m) => m.name === name)!.sight;
  const warnings = () => x.notes.filter((n) => String(n.key).startsWith("capsule-chat-"));
  await look();
  return { ...x, sup, board, look, sight, warnings };
}

test("an idle chat moved to Claude is reloaded once, gets Capsule's rules, and is told its role again", async (t) => {
  const x = await team(t);
  assert.equal(news(x.board(), { root: x.root, role: "supervisor", seat: "supervisor" }, x.sup.id), undefined);
  move(x.sup, "claude");
  assert.equal(await x.sight(), "no-rules");
  await x.look();
  assert.deepEqual([x.sup.options, x.sup.reloads, await x.sight()], [CLAUDE_OPTIONS, 1, undefined]);
  assert.match(x.warnings().map((n) => n.title).join(), /^Capsule set its rules for supervisor$/);
  assert.match(news(x.board(), { root: x.root, role: "supervisor", seat: "supervisor" }, x.sup.id)!.text, /new instructions/);
  await x.look();
  assert.deepEqual([x.sup.reloads, x.warnings().length], [1, 1]);
});

test("a working chat, a waiting request, a compaction, a queued message or background work: nothing is reloaded, the user is told once, and it is set up afterwards", async (t) => {
  const busy: [string, (x: Awaited<ReturnType<typeof team>>) => () => void][] = [
    ["a turn", (x) => { x.sup.status = "running"; return () => { x.sup.status = "idle"; }; }],
    ["a request", (x) => { x.sup.pendingPermissions.push({ id: "r1" }); return () => { x.sup.pendingPermissions = []; }; }],
    ["a compaction", (x) => { const m = t.mock.method(x.compactor, "active", () => true); return () => m.mock.restore(); }],
    ["a queued message", (x) => { x.sup.queue.push({ id: "q1", text: "hi" }); return () => { x.sup.queue = []; }; }],
    ["background work", (x) => { x.sup.running = [{ kind: "shell" }]; return () => { x.sup.running = []; }; }],
  ];
  for (const [what, start] of busy) {
    const x = await team(t);
    move(x.sup, "claude");
    const end = start(x);
    await x.look();
    await x.look();
    assert.deepEqual([x.sup.reloads, x.sup.options, x.warnings().map((n) => n.title)], [undefined, {}, ["Capsule does not see what supervisor does"]], what);
    assert.match(x.warnings()[0].body, /may run without asking you/, what);
    end();
    await x.look();
    assert.deepEqual(x.sup.options, CLAUDE_OPTIONS, what);
  }
});

test("a held queue does not keep the chat from being set up", async (t) => {
  const x = await team(t);
  move(x.sup, "claude");
  x.sup.queue.push({ id: "q1", text: "hi" });
  x.sup.held = true;
  await x.look();
  assert.deepEqual([x.sup.options, x.sup.queue.length], [CLAUDE_OPTIONS, 1]);
});

test("a chat that was moved while the plugin was off is set up too", async (t) => {
  const x = await team(t);
  move(x.sup, "claude");
  // As after a restart, and as for a team that has no record of its chats yet.
  const { rmSync } = await import("node:fs");
  rmSync(join(x.root, ".team/run/chats.json"));
  const fresh = x.restart();
  await keepSafe({ paseo: x.paseo, compactor: fresh.compactor, approvals: x.approvals }, x.board(), "supervisor", x.sup.id);
  assert.deepEqual(x.sup.options, {}, "nothing says that this session has a conversation");
  answers(x.sup);
  await keepSafe({ paseo: x.paseo, compactor: fresh.compactor, approvals: x.approvals }, x.board(), "supervisor", x.sup.id);
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
});

test("a chat moved twice is safe on each provider: Auto Accept off on Copilot, the rules again on Claude", async (t) => {
  const x = await team(t);
  move(x.sup, "claude");
  await x.look();
  move(x.sup, "copilot", "m", { features: [{ id: "auto_accept", value: true }], currentModeId: "https://agentclientprotocol.com/protocol/session-modes#agent" });
  await x.look();
  assert.deepEqual([x.sup.options, x.sup.features, await x.sight()], [{ auto_accept: false }, [{ id: "auto_accept", value: false }], undefined]);
  // What the user sets later in the chat stays.
  x.sup.features = [{ id: "auto_accept", value: true }];
  await x.look();
  assert.equal(x.sup.features[0].value, true);
  move(x.sup, "claude");
  await x.look();
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
});

test("on Paseo 0.23.0, which moves a chat before it has a session, a second move to Claude gets the rules too", async (t) => {
  for (const seen of [true, false]) await t.test(`Capsule looked while it was on Copilot: ${seen}`, async (t) => {
    const x = await team(t);
    const fresh = { persistence: undefined, started: false };
    move(x.sup, "claude", "m2", fresh);
    await x.look();
    assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
    move(x.sup, "copilot", "m", fresh);
    if (seen) await x.look();
    move(x.sup, "claude", "m2", fresh);
    await x.look();
    assert.deepEqual([x.sup.options, await x.sight()], [CLAUDE_OPTIONS, undefined]);
  });
});

test("on Paseo 0.23.0 a chat that was given up on is tried again after it moved", async (t) => {
  const x = await team(t);
  const fresh = { persistence: undefined, started: false };
  move(x.sup, "claude");
  x.fail.options = "no such option";
  for (let i = 0; i < 4; i++) await x.look();
  x.fail.options = undefined;
  move(x.sup, "copilot", "m", fresh);
  await x.look();
  move(x.sup, "claude", "m2", fresh);
  await x.look();
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
});

test("on Paseo 0.23.0 a chat moved together with a message is not reloaded before its first turn", async (t) => {
  const x = await team(t);
  // Claude Code is already open for the turn that is about to start, so Paseo refuses the options.
  move(x.sup, "claude", "m2", { persistence: undefined, started: true, lastUserMessageAt: new Date().toISOString() });
  await x.look();
  assert.deepEqual([x.sup.reloads, x.sup.options, x.warnings().map((n) => n.title)], [undefined, {}, ["Capsule does not see what supervisor does"]]);
  x.sup.status = "running";
  x.sup.persistence = { sessionId: "first" };
  await x.look();
  answers(x.sup);
  x.sup.status = "idle";
  await x.look();
  assert.deepEqual([x.sup.reloads, x.sup.options], [1, CLAUDE_OPTIONS]);
});

test("a chat whose first turn was stopped or failed is never reloaded, also after a restart of the plugin", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const [what, leave] of [
    ["stopped before it had a session", () => {}],
    ["stopped, with a session that came later", (a: Agent) => { a.persistence = { sessionId: "late" }; }],
    ["failed to start", (a: Agent) => { a.status = "error"; a.persistence = { sessionId: "failed" }; shown(a, { type: "assistant_message", text: "[System Error] Claude Code process exited with code 1" }); }],
    // The timeline of a stopped or failed turn can hold what came before it, and Paseo writes nothing for a stop.
    ["failed after output", (a: Agent) => { a.status = "error"; a.persistence = { sessionId: "partial" }; shown(a, { type: "reasoning", text: "hm" }); shown(a, { type: "tool_call", callId: "c1", status: "canceled" }); shown(a, { type: "assistant_message", text: "[System Error] Claude Code process exited with code 1" }); }],
    ["stopped after output", (a: Agent) => { a.persistence = { sessionId: "cut" }; shown(a, { type: "assistant_message", text: "Let me" }); }],
  ] as const) {
    const x = await team(t);
    // What an earlier session completed says nothing of this one.
    noteRan(x.board(), x.sup.id, "earlier");
    move(x.sup, "claude", "m2", { persistence: undefined, started: true, lastUserMessageAt: new Date().toISOString() });
    x.sup.status = "running";
    await x.look();
    x.sup.status = "idle";
    leave(x.sup);
    await x.look();
    t.mock.timers.tick(60_000);
    await x.look();
    // A plugin that remembers nothing.
    const fresh = await import(`../server/switched.ts?restarted=${what}`) as typeof import("../server/switched.ts");
    await fresh.keepSafe({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals }, x.board(), "supervisor", x.sup.id);
    assert.deepEqual([x.sup.reloads, x.sup.options, x.warnings().map((n) => n.title)], [undefined, {}, ["Capsule does not see what supervisor does"]], what);
    // Its next turn completes: now there is a conversation to reopen, also for a plugin started after it.
    x.sup.status = "idle";
    x.sup.persistence ??= { sessionId: "next" };
    answers(x.sup);
    await fresh.keepSafe({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals }, x.board(), "supervisor", x.sup.id);
    assert.deepEqual([x.sup.reloads, x.sup.options], [1, CLAUDE_OPTIONS], what);
  }
});

const user = { type: "user", isSidechain: false, message: { content: "hi" } };

test("a chat stopped while its first turn ran is reloaded at once, since its session file holds the message", async (t) => {
  const x = await team(t);
  move(x.sup, "claude", "m2", { persistence: undefined, started: true, lastUserMessageAt: new Date().toISOString() });
  x.sup.status = "running";
  await x.look();
  x.sup.status = "idle";
  x.sup.persistence = { sessionId: "cut" };
  // No turn completed. A long line first, over the block that is read at once.
  sessionFile(x.root, "cut", { type: "queue-operation", content: "x".repeat(200_000) }, user);
  await x.look();
  assert.deepEqual([x.sup.reloads, x.sup.options], [1, CLAUDE_OPTIONS]);
});

test("a session file without a message of the main chain keeps the chat from being reloaded, whatever was noted", async (t) => {
  for (const [what, ...lines] of [
    ["only a subagent's line", { ...user, isSidechain: true }],
    ["a half-written line", '{"type":"user","message":{"content":"h'],
    ["only other lines", { type: "queue-operation" }, { type: "system" }, { type: "summary", text: '"type":"user"' }],
    ["nothing", ""],
  ] as const) {
    const x = await team(t);
    move(x.sup, "claude", "m2", { persistence: { sessionId: "none" }, started: true });
    sessionFile(x.root, "none", ...lines);
    // As if a turn had been noted for the wrong session.
    noteRan(x.board(), x.sup.id, "none");
    await x.look();
    assert.deepEqual([x.sup.reloads, x.sup.options], [undefined, {}], what);
    sessionFile(x.root, "none", ...lines, "\n", user);
    await x.look();
    assert.deepEqual([x.sup.reloads, x.sup.options], [1, CLAUDE_OPTIONS], what);
  }
});

test("a session that changed between the look at its file and the reload is not reloaded", async (t) => {
  const x = await team(t);
  move(x.sup, "claude", "m2", { persistence: { sessionId: "read" }, started: true });
  sessionFile(x.root, "read", user);
  let reads = 0;
  // The second read of the queue is the last one before the reload.
  Object.defineProperty(x.sup, "held", { configurable: true, get: () => { if (++reads === 2) x.sup.persistence = { sessionId: "other" }; return false; } });
  await x.look();
  assert.deepEqual([reads, x.sup.reloads, x.sup.options], [2, undefined, {}]);
  // The next look goes by the file of the session the chat has now.
  sessionFile(x.root, "other", user);
  await x.look();
  assert.deepEqual([x.sup.reloads, x.sup.options], [1, CLAUDE_OPTIONS]);
});

test("messages held for a chat that only a turn can set up go out once, and the rules come after that turn", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const seen of [true, false]) {
    const x = await team(t), wake = gate(x), from = x.sent.length;
    Object.assign((x.compactor as unknown as { waits: object }).waits, { limit: 3_600_000 });
    move(x.sup, "claude", "m2", { persistence: undefined, started: true, lastUserMessageAt: new Date().toISOString() });
    if (seen) {
      x.sup.status = "running";
      await x.look();
      x.sup.status = "idle";
    }
    await wake("XYZZY");
    await rest();
    // Never seen working, its first turn may still be on its way.
    assert.equal(times(got(x, from), "XYZZY"), seen ? 1 : 0);
    t.mock.timers.tick(31_000);
    await rest();
    assert.deepEqual([times(got(x, from), "XYZZY"), x.sup.reloads, x.sup.options], [1, undefined, {}]);
    x.sup.persistence = { sessionId: "next" };
    answers(x.sup);
    await x.look();
    assert.deepEqual([x.sup.reloads, x.sup.options, times(got(x, from), "XYZZY")], [1, CLAUDE_OPTIONS, 1]);
  }
});

test("on Paseo 0.23.0 a second move between two looks is told apart by the chat's history", async (t) => {
  const x = await team(t);
  const fresh = { persistence: undefined, started: false };
  // Each move leaves its line in the chat's history.
  let moves = 0;
  const toClaude = () => {
    move(x.sup, "claude", "m2", fresh);
    const at = `2026-12-28T00:0${++moves}:00Z`;
    x.fail.page = () => ({ entries: [{ timestamp: at, item: { type: "provider_switch", toProvider: "claude" } }] });
  };
  toClaude();
  await x.look();
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
  move(x.sup, "copilot", "m", fresh);
  toClaude();
  await x.look();
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);

  // A success that could not be said is not said of the chat that follows, which has no rules yet.
  const alert = x.approvals.alert;
  x.approvals.alert = async () => false;
  move(x.sup, "copilot", "m", fresh);
  toClaude();
  await x.look();
  x.approvals.alert = alert;
  const before = x.warnings().length;
  move(x.sup, "copilot", "m", fresh);
  toClaude();
  x.sup.status = "running";
  await x.look();
  assert.deepEqual(x.warnings().slice(before).map((n) => n.title), ["Capsule does not see what supervisor does"]);
});

test("a provider Capsule is not tested with is said once, only for a chat that was moved there", async (t) => {
  const x = await team(t);
  move(x.sup, "codex");
  await x.look();
  await x.look();
  assert.deepEqual([x.warnings().map((n) => n.title), await x.sight()], [["Capsule may not see what supervisor does"], "untested"]);
  assert.match(x.warnings()[0].body, /Move it back to Copilot or Claude/);
  // A chat without a move in its history.
  const api = { ...x.sup, id: "a-codex", provider: "codex", persistence: { sessionId: "n" }, history: [] };
  x.agents.set(api.id, api);
  await x.look(api, "api");
  assert.equal(x.warnings().length, 1);
});

test("a clone's model is kept, though team.toml has no entry for it", async (t) => {
  const x = await team(t);
  const sup = x.sup;
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  x.seat("api").status = "running";
  await x.call(sup, "assign", { seat: "api", summary: "Review", ask: "Read api/a.ts", clone: true });
  const [name, id] = Object.entries(x.board().local().seats!).find(([n]) => n.includes("clone"))!;
  const clone = x.agents.get(id)!;
  clone.status = "idle";
  await x.look(clone, name);
  move(clone, "claude", "claude-sonnet-5-6");
  await x.look(clone, name);
  assert.deepEqual([x.board().copies()[name].model, clone.options], ["claude/claude-sonnet-5-6", CLAUDE_OPTIONS]);
});

test("if Paseo does not take the rules, the user is told how to get a safe chat, and it is given up after three looks", async (t) => {
  const x = await team(t);
  move(x.sup, "claude", "m2", { started: false });
  x.fail.options = "no such option";
  for (let i = 0; i < 5; i++) await x.look();
  assert.deepEqual([x.warnings().map((n) => n.title), await x.sight()], [["Capsule does not see what supervisor does"], "no-rules"]);
  assert.match(x.warnings()[0].body, /no such option\). Move it back to Copilot in Paseo's picker/);
  assert.equal(x.sup.reloads, 6);
});

test("while Paseo is moving the chat nothing counts as failed", async (t) => {
  const x = await team(t);
  move(x.sup, "claude");
  x.fail.options = "Cannot update settings while agent a is switching providers without specifying expectedProvider";
  for (let i = 0; i < 4; i++) await x.look();
  assert.equal(x.sup.reloads, undefined);
  delete x.fail.options;
  await x.look();
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
});

/** What the chat's timeline says of a move, for a chat Capsule has no record of. */
function movedBefore(x: Awaited<ReturnType<typeof team>>, toProvider: string) {
  rmSync(join(x.root, ".team/run/chats.json"));
  x.fail.page = () => ({ entries: [{ item: { type: "provider_switch", toProvider } }, { item: { type: "assistant_message", text: "done" } }] });
}

test("a turn or a request that arrives while Capsule reads keeps the chat from being reloaded", async (t) => {
  for (const arrive of [(a: Agent) => { a.status = "running"; }, (a: Agent) => { a.pendingPermissions.push({ id: "late" }); }]) {
    const x = await team(t);
    move(x.sup, "claude");
    let reads = 0;
    // The second read of the queue is the last one before the reload.
    Object.defineProperty(x.sup, "held", { configurable: true, get: () => { if (++reads === 2) arrive(x.sup); return false; } });
    await x.look();
    assert.deepEqual([reads, x.sup.reloads], [2, undefined]);
  }
});

test("what cannot be read keeps the chat from being reloaded and is said", async (t) => {
  for (const broken of [(x: Awaited<ReturnType<typeof team>>) => { x.fail.inventory = "no connection"; }, (x: Awaited<ReturnType<typeof team>>) => { x.fail.list = true; }]) {
    const x = await team(t);
    move(x.sup, "claude");
    broken(x);
    await x.look();
    await x.look();
    assert.equal(x.sup.reloads, undefined);
    assert.deepEqual(x.warnings().map((n) => n.title), ["Capsule does not see what supervisor does"]);
    assert.match(x.warnings()[0].body, /could not tell whether it is safe.*move it back to Copilot/);
  }
});

test("a chat for which Paseo never listed background work is set up", async (t) => {
  const x = await team(t);
  move(x.sup, "claude");
  x.fail.inventory = "Background work inventory is unavailable";
  await x.look();
  assert.deepEqual(x.sup.options, CLAUDE_OPTIONS);
});

test("a notification that was not delivered is tried again until it is", async (t) => {
  for (const provider of ["claude", "codex"]) {
    const x = await team(t);
    move(x.sup, provider);
    x.sup.status = "running";
    const down = t.mock.method(x.approvals, "alert", async () => false);
    await x.look();
    assert.equal(down.mock.callCount(), 1);
    down.mock.restore();
    await x.look();
    await x.look();
    assert.equal(x.warnings().length, 1, provider);
  }
});

test("a first look finds a move in the chat's history: Auto Accept off, another provider said, team.toml and the role right", async (t) => {
  const accepting = { features: [{ id: "auto_accept", value: true }] };
  const plain = await team(t);
  rmSync(join(plain.root, ".team/run/chats.json"));
  Object.assign(plain.sup, accepting);
  await plain.look();
  assert.equal(plain.sup.features[0].value, true, "a chat that was never moved keeps what the user set");

  const x = await team(t), role = () => roleOf(x.board(), { root: x.root, role: "supervisor", seat: "supervisor" })!;
  const toml = () => readFileSync(join(x.root, ".team/team.toml"), "utf8");
  move(x.sup, "claude");
  movedBefore(x, "claude");
  await x.look();
  assert.match(toml(), /supervisor = "claude\/m2"/);
  assert.match(role(), /TaskStop/);
  move(x.sup, "copilot", "m", accepting);
  movedBefore(x, "copilot");
  await x.look();
  assert.equal(x.sup.features[0].value, false);
  assert.match(toml(), /supervisor = "copilot\/m"/);
  assert.match(role(), /stop_bash/);
  move(x.sup, "codex");
  movedBefore(x, "codex");
  await x.look();
  assert.ok(x.warnings().some((n) => n.title === "Capsule may not see what supervisor does"));
});

/** The plugin's wiring of the gate, with short waits. */
function gate(x: Awaited<ReturnType<typeof team>>, compactor = x.compactor) {
  // The stand-in has no second connection of the plugin's own, which held messages are sent over.
  Object.assign(compactor, { host: Promise.resolve({ paseo: x.paseo, client: {} }) });
  Object.assign((compactor as unknown as { waits: object }).waits, { look: 5, retry: 5, limit: 150 });
  compactor.repair = (paseo, id) => repair({ paseo, compactor, approvals: x.approvals }, id);
  compactor.whose = (id) => x.watch.whose(id);
  x.watch.add(x.root);
  return (text: string, to = x.sup) => compactor.wake(x.paseo, to.id, text);
}
const rest = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test("what is taken back while the chat is looked at does not go out as an empty message", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude");
  let taken: string[] = [];
  x.compactor.repair = async (paseo, id) => {
    taken.push(...(await x.compactor.unsay(paseo, id, (part) => part.includes("one"))).taken);
    return true;
  };
  await wake("one");
  await rest();
  assert.deepEqual([taken.length, x.sent.slice(from).map((m) => m.text), x.compactor.active(x.sup.id)], [1, [], false]);
});
/** What was sent to a member since `from`, without what Capsule added. */
const got = (x: Awaited<ReturnType<typeof team>>, from: number, to = "supervisor") => x.sent.slice(from).filter((m) => m.to === to).map((m) => m.text).join("\n");
const times = (text: string, what: string) => text.split(what).length - 1;

test("Copilot chats and Claude chats with the rules get messages at once", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  assert.equal(await wake("one"), "sent");
  move(x.sup, "claude", "m2", { options: CLAUDE_OPTIONS });
  assert.equal(await wake("two"), "sent");
  assert.deepEqual([times(got(x, from), "one"), times(got(x, from), "two"), x.compactor.gated(x.sup.id), x.warnings().length], [1, 1, false, 0]);
});

test("an assignment to a member moved while the plugin was off is sent only after the repair", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "assign", { seat: "api", summary: "First", ask: "y" });
  const api = x.seat("api");
  api.status = "idle";
  move(api, "claude");
  // Nothing has looked at the chat since.
  gate(x);
  const from = x.sent.length, seen: number[] = [];
  const set = x.compactor.repair!;
  x.compactor.repair = async (paseo, id) => { seen.push(x.sent.length - from); await set(paseo, id); };
  await x.call(x.sup, "assign", { seat: "api", follow_up: "A-001", ask: "second" });
  await rest();
  assert.deepEqual([seen[0], api.options, times(got(x, from, "api"), "Ask: second")], [0, CLAUDE_OPTIONS, 1]);
});

test("reports to a supervisor in the turn of its move wait, then go out once each and in order, after the rules", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude");
  x.sup.status = "running";
  assert.deepEqual([await wake("report one"), await wake("report two")], ["compacting", "compacting"]);
  await rest();
  assert.deepEqual([x.sent.length, x.sup.reloads, x.compactor.view(x.root, x.sup.id).held !== null, x.compactor.active(x.sup.id)], [from, undefined, true, false]);
  x.sup.status = "idle";
  x.compactor.turnOver(x.sup.id, false);
  await rest();
  const text = got(x, from);
  assert.deepEqual([x.sup.options, times(text, "report one"), times(text, "report two"), text.indexOf("report one") < text.indexOf("report two")], [CLAUDE_OPTIONS, 1, 1, true]);
  assert.equal(x.compactor.view(x.root, x.sup.id).held, null);
});

test("a chat that Paseo does not show is never taken for safe", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  // No limit in reach: at the limit held messages go out whatever the chat shows, and a slow machine gets there.
  Object.assign((x.compactor as unknown as { waits: object }).waits, { limit: 3_600_000 });
  move(x.sup, "claude");
  x.fail.options = "no such option";
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  let broken = 1;
  t.mock.method(x.paseo.agents, "ref", (id: string) => {
    const real = ref(id);
    return { ...real, refresh: async () => { if (broken-- > 0) throw new Error("no connection"); return real.refresh(); } };
  });
  await wake("go");
  // The last look before a send fails, the next one shows the chat without the rules.
  for (let i = 0; i < 8; i++) { broken = 1; await rest(8); }
  assert.equal(x.sent.length, from);
});

test("a repair that cannot be made: the messages wait, the user is told, and they are sent once, only after the limit", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude", "m2", { started: false });
  x.fail.options = "no such option";
  x.sup.status = "running";
  await wake("held one");
  await rest(250);
  assert.equal(x.sent.length, from, "not while its turn runs");
  x.sup.status = "idle";
  x.compactor.turnOver(x.sup.id, false);
  await rest(70);
  assert.equal(x.sent.length, from, "not before the limit");
  assert.ok(x.warnings().length && x.notes.some((n) => n.key === `capsule-held-${x.sup.id}` && /at the latest \d+ minutes after its turn ends[\s\S]*Copilot in Paseo's picker/.test(n.body as string)));
  await rest(300);
  assert.equal(times(got(x, from), "held one"), 1);
});

test("a warning reaches a user who is looking at the chat, and the messages go out at the limit", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude", "m2", { started: false });
  x.fail.options = "no such option";
  const send = x.notifications.send.bind(x.notifications);
  // As Paseo does: a notification that opens the chat in front of the user is dropped.
  t.mock.method(x.notifications, "send", async (n: any) => (n.open?.type === "agent" && n.open.agentId === x.sup.id ? { status: "suppressed", reason: "focused" } : send(n)));
  await wake("held-zq");
  await rest(300);
  assert.ok(x.notes.some((n) => n.key === `capsule-held-${x.sup.id}`));
  assert.equal(times(got(x, from), "held-zq"), 1);
});

test("a warning that does not arrive is tried again and does not hold the messages past the limit", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude", "m2", { started: false });
  x.fail.options = "no such option";
  let tried = 0;
  t.mock.method(x.notifications, "send", async (n: any) => { if (n.key === `capsule-held-${x.sup.id}`) tried++; return { status: "failed" }; });
  // Long enough that a slow machine does not reach it before the second try.
  Object.assign((x.compactor as unknown as { waits: object }).waits, { limit: 3_000 });
  await wake("held-zq");
  for (const until = Date.now() + 2_000; tried < 2 && Date.now() < until;) await rest(5);
  assert.equal(x.sent.length, from);
  assert.ok(tried > 1, `tried ${tried}`);
  for (const until = Date.now() + 20_000; !times(got(x, from), "held-zq") && Date.now() < until;) await rest(20);
  await rest(100);
  assert.equal(times(got(x, from), "held-zq"), 1);
});

test("a follow-up that reads the queue while the held batch goes out reaches the chat exactly once", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude");
  x.sup.status = "running";
  assert.equal(await wake("first-zq"), "compacting");
  // Time between two looks, so that the follow-up takes its turn while no repair waits for one.
  Object.assign((x.compactor as unknown as { waits: object }).waits, { look: 100 });
  await rest(30);
  let release = () => {}, reading = false;
  const gated = new Promise<void>((done) => { release = done; });
  // Only the follow-up's own reading waits; the repair reads the queue too.
  const slow = { ...x.paseo, agents: { ...x.paseo.agents, ref: (id: string) => {
    const real = x.paseo.agents.ref(id);
    return { ...real, queue: { ...real.queue, list: async () => { reading = true; await gated; return real.queue.list(); } } };
  } } } as typeof x.paseo;
  const second = x.compactor.wake(slow, x.sup.id, "second-zq", false, { id: "A-001", waits: false });
  while (!reading) await rest(5);
  // Safe again without a repair, which would wait in the same line as the follow-up.
  move(x.sup, "copilot", "m");
  x.sup.status = "idle";
  x.compactor.turnOver(x.sup.id, false);
  await rest(300);
  assert.equal(times(got(x, from), "first-zq"), 1, "the held batch went out meanwhile");
  release();
  await second;
  await rest(100);
  assert.equal(times(got(x, from), "second-zq"), 1);
});

test("held messages survive a plugin reload", async (t) => {
  const x = await team(t), wake = gate(x), from = x.sent.length;
  move(x.sup, "claude");
  x.sup.status = "running";
  await wake("kept one");
  x.compactor.stop();
  const fresh = x.restart();
  gate(x, fresh.compactor);
  fresh.compactor.recover(x.root);
  fresh.compactor.release(x.root);
  assert.ok(fresh.compactor.holds(x.sup.id, "kept one"));
  x.sup.status = "idle";
  await rest(150);
  assert.deepEqual([x.sup.options, times(got(x, from), "kept one")], [CLAUDE_OPTIONS, 1]);
});

test("the watch's look at a team reaches every chat of it", async (t) => {
  const x = await team(t);
  const seen: string[] = [];
  x.watch.keepChat = async (_paseo, _board, name) => void seen.push(name);
  await x.call(x.sup, "assign", { seat: "api", summary: "x", ask: "y" });
  x.watch.add(x.root);
  await x.watch.look();
  assert.deepEqual(seen.sort(), ["api", "supervisor"]);
  assert.ok(readFileSync(join(x.root, ".team/run/chats.json"), "utf8").includes(x.sup.id));
});

test("a running Claude chat gets the size by one reload, only while it is idle, and keeps Capsule's rules", async (t) => {
  const x = await team(t);
  move(x.sup, "claude");
  await x.look();
  // A chat that was started with the rules and no size.
  Object.assign(x.sup, { options: structuredClone(RULES_ONLY), started: true, reloads: 0 });
  const size = () => JSON.parse(x.sup.options.extraArgs.settings).autoCompactWindow, warned = x.warnings().length;
  const member = async () => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members.find((m) => m.name === "supervisor")!;
  x.sup.status = "running";
  await x.look();
  assert.deepEqual([x.sup.reloads, size(), (await member()).shorten?.claude], [0, undefined, { window: 193_000, waits: true }]);
  x.sup.status = "idle";
  x.sup.running = [{ kind: "shell" }];
  await x.look();
  assert.deepEqual([x.sup.reloads, size()], [0, undefined], "a reload would end what runs in the background");
  x.sup.running = [];
  await x.look();
  await x.look();
  assert.deepEqual([x.sup.reloads, x.sup.options, x.warnings().length, await x.sight()], [1, CLAUDE_OPTIONS, warned, undefined]);

  for (const [at, window] of [[80_000, 113_000], ["own", undefined]] as const) {
    chooseShorten(x.board(), "supervisor", at, x.sup.model, x.sup.persistence?.sessionId, "claude");
    x.sup.started = true;
    await x.look();
    assert.deepEqual([size(), await x.sight()], [window, undefined], String(at));
  }
  assert.deepEqual(x.sup.options, RULES_ONLY);
});
