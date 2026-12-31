// Permissions per member: Capsule's rules, or a mode of the provider that only the user picks.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { permissionRow } from "../client/permissions.ts";
import { entryOf, forgetMember } from "../server/permissions.ts";
import { eventsDir } from "../server/paseo-config.ts";
import { reach } from "../server/receivers.ts";
import { changeByUser } from "../server/staff.ts";
import { answerPermission, choosePermissions, keepSafe, noteRan } from "../server/switched.ts";
import { openTeam, readRoster } from "../server/team.ts";
import { CLAUDE_STARTED as CLAUDE_OPTIONS, request, setUp, type Agent } from "./paseo.ts";

const AGENT = "https://agentclientprotocol.com/protocol/session-modes#agent", PLAN = "https://agentclientprotocol.com/protocol/session-modes#plan";
const COPILOT = [{ id: AGENT, label: "Agent" }, { id: PLAN, label: "Plan" }, { id: "allow-all", label: "Allow All" }];
const CLAUDE = [{ id: "plan", label: "Plan Mode" }, { id: "default", label: "Always Ask" }, { id: "acceptEdits", label: "Accept File Edits" }, { id: "auto", label: "Auto mode" }, { id: "bypassPermissions", label: "Bypass" }];
/** The start options of a member in a mode of its own: the size, without Capsule's rules. */
const SIZE_ONLY = { extraArgs: { settings: '{"autoCompactWindow":193000}' } };

async function team(t: TestContext) {
  const x = setUp(t);
  Object.assign(x.providers[0]!, { modes: COPILOT });
  Object.assign(x.providers[1]!, { modes: CLAUDE });
  await x.create();
  const board = () => openTeam(x.root)!;
  const set = (a: Agent, mode: string) => Object.assign(a, { currentModeId: mode, availableModes: a.provider === "claude" ? CLAUDE : COPILOT });
  const setMode = async (id: string, _provider: string, mode: string) => { set(x.agents.get(id)!, mode); };
  const keeper = () => ({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals, setMode });
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api");
  for (const a of [sup, api]) set(a, AGENT);
  const look = (a = api, name = "api") => keepSafe(keeper(), board(), name, a.id);
  const choose = (mode: string | null, member = "api") => choosePermissions(keeper(), board(), member, mode);
  const answer = (mode: string, use: boolean, member = "api") => answerPermission(keeper(), board(), member, mode, use);
  const member = async (name = "api") => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members.find((m) => m.name === name)!;
  const asks = () => x.notes.filter((n) => n.title === "Was that you?");
  /** A Claude chat as Capsule starts one: with the rules, a conversation, and Claude Code running. */
  const toClaude = (a: Agent) => {
    Object.assign(a, { provider: "claude", model: "claude-sonnet-5-6", options: structuredClone(CLAUDE_OPTIONS), features: [], persistence: { sessionId: `${a.id}-1` }, started: true });
    set(a, "default");
    noteRan(board(), a.id, a.persistence!.sessionId);
    writeFileSync(join(board().team, "run", "chats.json"), JSON.stringify({ [a.id]: { provider: "claude", ran: a.persistence!.sessionId } }));
  };
  await look();
  return { ...x, sup, api, board, look, choose, answer, member, asks, toClaude, set };
}

test("nothing stored: the usual rules, nothing written, a chat is left as it is", async (t) => {
  const x = await team(t);
  await x.look();
  await x.look(x.sup, "supervisor");
  assert.deepEqual([x.api.currentModeId, x.api.reloads, (await x.member()).permissions, (await x.member()).sight], [AGENT, undefined, undefined, undefined]);
  assert.equal(existsSync(join(eventsDir(x.root), "permissions.json")), false);
  await x.ask(x.api, "r1", "git push origin main");
  assert.notDeepEqual(x.answers.at(-1)?.response?.behavior, "allow");
});

test("a Copilot member is switched both ways in its chat; in the chosen mode its requests are the user's and it gets no events", async (t) => {
  const x = await team(t);
  x.api.status = "running";
  await x.choose("allow-all");
  assert.equal(x.api.currentModeId, "allow-all");
  assert.deepEqual([entryOf(x.root, "api").pending, (await x.member()).sight, (await x.member()).permissions], [undefined, "mode", { chosen: { mode: "allow-all", label: "Allow All" } }]);
  const before = x.answers.length;
  await x.ask(x.api, "r1", "git push origin main");
  await x.ask(x.api, "r2", "cat api/a.ts");
  assert.equal(x.answers.length, before);
  assert.deepEqual(x.approvals.pending(x.root).map((r) => r.member), ["api", "api"]);
  assert.match(JSON.stringify(x.notes.at(-1)), /its provider's Allow All mode/);
  await changeByUser({ paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported }, x.board(), { action: "change", member: "api", brings_work: true });
  const to = await reach(x.paseo, x.board(), "api", { halted: () => false, chatDue: () => false });
  assert.match("no" in to ? to.no : "", /mode of its provider/);

  await x.choose(null);
  assert.deepEqual([x.api.currentModeId, (await x.member()).permissions, entryOf(x.root, "api").pending], [AGENT, undefined, undefined]);
  await x.ask(x.api, "r3", "cat api/a.ts");
  assert.equal(x.answers.at(-1)!.response.behavior, "allow");
});

test("a Claude member: the chosen mode waits for an idle chat, then reload and options; the rules come back the same way", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  x.api.status = "running";
  await x.choose("bypassPermissions");
  assert.deepEqual([x.api.options, x.api.currentModeId, entryOf(x.root, "api").pending, (await x.member()).sight], [CLAUDE_OPTIONS, "default", true, undefined]);
  await x.ask(x.api, "r1", "cat api/a.ts");
  assert.equal(x.answers.at(-1)!.response.behavior, "allow", "until then the rules judge");
  x.api.status = "idle";
  x.api.pendingPermissions = [];
  await x.look();
  assert.deepEqual([x.api.options, x.api.currentModeId, x.api.reloads, entryOf(x.root, "api").pending, (await x.member()).sight], [SIZE_ONLY, "bypassPermissions", 1, undefined, "mode"]);
  assert.equal(x.compactor.heldBack(x.api.id, (await x.paseo.agents.ref(x.api.id).refresh())!.agent, "a message"), false, "its messages are not held for missing rules");
  // Claude itself enters modes that ask.
  x.set(x.api, "plan");
  await x.look();
  assert.deepEqual([x.api.currentModeId, x.asks().length], ["plan", 0]);

  x.api.started = true;
  x.api.status = "running";
  await x.choose(null);
  assert.deepEqual([x.api.options, entryOf(x.root, "api").pending, (await x.member()).sight], [SIZE_ONLY, true, "no-rules"]);
  x.api.status = "idle";
  await x.look();
  assert.deepEqual([x.api.options, x.api.currentModeId, x.api.reloads, entryOf(x.root, "api"), (await x.member()).sight], [CLAUDE_OPTIONS, "default", 2, {}, undefined]);
  assert.equal(x.asks().length, 0);
});

for (const had of ["auto", "bypassPermissions"]) {
  test(`a Claude chat already in ${had} with the rules, as after an update, is taken as known; a later switch asks once`, async (t) => {
    const x = await team(t);
    x.toClaude(x.api);
    x.set(x.api, had);
    const record = () => JSON.parse(readFileSync(join(x.board().team, "run", "chats.json"), "utf8"))[x.api.id].mode;
    await x.look();
    await x.look();
    assert.deepEqual([x.asks(), record(), entryOf(x.root, "api"), (await x.member()).permissions, x.api.currentModeId], [[], had, {}, undefined, had]);
    // Claude enters Plan by itself and comes back.
    for (const mode of ["plan", had]) { x.set(x.api, mode); await x.look(); }
    assert.equal(x.asks().length, 0);
    x.set(x.api, had === "auto" ? "bypassPermissions" : "auto");
    await x.look();
    await x.look();
    assert.equal(x.asks().length, 1);
    assert.ok(entryOf(x.root, "api").ask);
  });
}

test("a chat first seen in a mode that asks is asked about when it is switched later", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  x.set(x.api, "plan");
  await x.look();
  x.set(x.api, "auto");
  await x.look();
  assert.equal(x.asks().length, 1);
});

test("a chat without the rules and nothing recorded is asked about", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  x.api.options = { extraArgs: null };
  x.set(x.api, "auto");
  await x.look();
  assert.equal(x.asks().length, 1);
  assert.equal(entryOf(x.root, "api").ask?.mode, "auto");
});

test("a Copilot chat in another mode than Agent with nothing recorded is set back and asked about", async (t) => {
  const x = await team(t);
  writeFileSync(join(x.board().team, "run", "chats.json"), "{}");
  x.set(x.api, PLAN);
  await x.look();
  assert.deepEqual([x.api.currentModeId, x.asks().length, entryOf(x.root, "api").ask?.mode], [AGENT, 1, PLAN]);
});

test("after a restart of the plugin a choice and a switch under way hold, in both directions", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  const setMode = async (id: string, _p: string, mode: string) => { x.set(x.agents.get(id)!, mode); };
  const windowOnly = { extraArgs: { settings: '{"autoCompactWindow":193000}' } };
  for (const [mode, expected] of [["auto", ["auto", windowOnly]], [null, ["default", CLAUDE_OPTIONS]]] as const) {
    x.api.status = "running";
    x.api.started = true;
    await x.choose(mode);
    const fresh = x.restart();
    const keeper = { paseo: x.paseo, compactor: fresh.compactor, approvals: x.approvals, setMode };
    x.api.status = "idle";
    await keepSafe(keeper, x.board(), "api", x.api.id);
    await keepSafe(keeper, x.board(), "api", x.api.id);
    assert.deepEqual([x.api.currentModeId, x.api.options, x.asks().length], [...expected, 0]);
  }
  assert.deepEqual(entryOf(x.root, "api"), {});
});

test("Paseo's passing Agent on the way to another mode is not taken for the user's pick", async (t) => {
  const x = await team(t);
  for (const [chosen, label, to] of [[PLAN, "Plan", "allow-all"], ["allow-all", "Allow All", PLAN]] as const) {
    await x.choose(chosen);
    const before = x.asks().length;
    x.set(x.api, AGENT);
    setTimeout(() => x.set(x.api, to), 50);
    await x.look();
    assert.deepEqual([x.api.currentModeId, x.asks().length], [chosen, before + 1]);
    assert.equal((await x.member()).permissions?.ask?.mode, to);
    assert.match(x.asks().at(-1)!.body, new RegExp(`switched it back to ${label}, the mode you picked`));
  }
});

test("a new heartbeat of Paseo is declined also in a chosen mode; a chat that is no member keeps its request", async (t) => {
  const x = await team(t);
  await x.choose("allow-all");
  const ask = async (who: Agent, id: string) => {
    who.pendingPermissions.push({ ...request("x", id), id, name: "other", mcp: { server: "paseo", tool: "create_heartbeat" }, detail: { type: "unknown" }, metadata: {} });
    await x.approvals.consider(x.paseo, who.id, id);
  };
  for (const [who, id] of [[x.api, "h1"], [x.sup, "h2"]] as const) {
    await ask(who, id);
    const answer = x.answers.find((a) => a.id === id)!.response;
    assert.equal(answer.behavior, "deny");
    assert.match((answer as { message: string }).message, /Capsule's trigger/);
  }
  const own: Agent = { id: "mine", status: "idle", metadata: {}, cwd: x.root, provider: "copilot", model: "m", pendingPermissions: [], features: [], queue: [] };
  x.agents.set(own.id, own);
  await ask(own, "h3");
  assert.deepEqual([x.answers.some((a) => a.id === "h3"), own.pendingPermissions.length, x.approvals.pending(x.root)], [false, 1, []]);
});

test("the shell command for a new heartbeat or schedule is declined in a chosen mode; other asked commands stay the user's", async (t) => {
  const x = await team(t);
  await x.choose("allow-all");
  const ask = async (command: string, id: string) => {
    x.api.pendingPermissions.push({ ...request(command, id), id });
    await x.approvals.consider(x.paseo, x.api.id, id);
    return x.answers.find((a) => a.id === id)?.response;
  };
  for (const [command, id] of [["paseo schedule create --every 5m x", "s1"], ["paseo heartbeat create --every 5m x", "s2"], ["cd api && npx paseo schedule create x", "s3"]] as const) {
    const answer = await ask(command, id);
    assert.equal(answer?.behavior, "deny", command);
    assert.match((answer as { message: string }).message, /Capsule's trigger/, command);
    assert.deepEqual(x.approvals.pending(x.root), [], command);
  }
  assert.equal(await ask("git push", "g1"), undefined);
  assert.deepEqual(x.approvals.pending(x.root).map((r) => r.member), ["api"]);
});

test("a mode switched in Paseo: asked once; a Copilot chat is set back meanwhile; keep is remembered", async (t) => {
  const x = await team(t);
  x.set(x.api, "allow-all");
  await x.look();
  await x.look();
  assert.deepEqual([x.api.currentModeId, x.asks().length, (await x.member()).permissions], [AGENT, 1, { ask: { mode: "allow-all", label: "Allow All" } }]);
  await x.answer("allow-all", false);
  assert.deepEqual((await x.member()).permissions, undefined);
  x.set(x.api, "allow-all");
  await x.look();
  assert.deepEqual([x.api.currentModeId, x.asks().length, (await x.member()).permissions], [AGENT, 1, undefined]);
  await assert.rejects(x.answer("allow-all", true), /no longer open/);
  x.set(x.api, PLAN);
  await x.look();
  assert.deepEqual([x.api.currentModeId, x.asks().length], [AGENT, 2]);
  await x.answer(PLAN, true);
  assert.deepEqual([x.api.currentModeId, (await x.member()).permissions], [PLAN, { chosen: { mode: PLAN, label: "Plan" } }]);
  x.set(x.api, "allow-all");
  await x.look();
  assert.equal(x.api.currentModeId, PLAN);
});

test("Claude: only a mode that never asks is asked about, and the rules hold until the answer", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  for (const mode of ["plan", "acceptEdits", "default"]) { x.set(x.api, mode); await x.look(); }
  assert.equal(x.asks().length, 0);
  x.set(x.api, "bypassPermissions");
  await x.look();
  assert.deepEqual([x.asks().length, x.api.options, (await x.member()).sight], [1, CLAUDE_OPTIONS, undefined]);
  await x.ask(x.api, "r1", "cat api/a.ts");
  assert.equal(x.answers.at(-1)!.response.behavior, "allow");
  await x.answer("bypassPermissions", true);
  assert.deepEqual([x.api.options, x.api.reloads, (await x.member()).sight], [SIZE_ONLY, 1, "mode"]);
});

test("no tool, team.toml or team file of a repository sets a mode", async (t) => {
  const x = await team(t);
  const toml = join(x.board().team, "team.toml");
  writeFileSync(toml, `${readFileSync(toml, "utf8")}\npermissions = "allow-all"\n`);
  writeFileSync(join(x.board().team, "permissions.json"), JSON.stringify({ v: 1, members: { api: { choice: { provider: "copilot", mode: "allow-all", label: "Allow All" } } } }));
  const payload = { mode: "allow-all", permissions: "allow-all", modeId: "allow-all" };
  for (const [agent, tool, input] of [
    [x.sup, "staff", { action: "change", member: "api", reason: "x", ...payload }],
    [x.sup, "assign", { seat: "api", summary: "x", ask: "y", ...payload }],
    [x.api, "report", { status: "done", result: "x", ...payload }],
  ] as const) await x.call(agent, tool, input).catch(() => {});
  await x.look();
  assert.deepEqual([x.api.currentModeId, (await x.member()).permissions], [AGENT, undefined]);
  // One kept in Capsule's folder for another team of this folder does not count either.
  mkdirSync(eventsDir(x.root), { recursive: true });
  writeFileSync(join(eventsDir(x.root), "permissions.json"), JSON.stringify({ v: 1, team: "another", members: { api: { choice: { provider: "copilot", mode: "allow-all", label: "Allow All" } } } }));
  assert.deepEqual(entryOf(x.root, "api"), {});
  assert.equal(x.seat("supervisor").currentModeId, AGENT);
});

/** As Paseo moves a Copilot chat to Claude: no rules in it, a new session, and Claude's default mode, Auto, sent along. */
const moveToClaude = (a: Agent, mode: string | undefined) => Object.assign(a, { provider: "claude", model: "claude-sonnet-5-6", options: {}, features: [], persistence: { sessionId: `${a.id}-moved` }, started: true, availableModes: CLAUDE, currentModeId: mode });

for (const first of ["auto", undefined] as const) {
  test(`the Auto that comes with a move to Claude is nobody's switch, also before the rules are back${first ? "" : ", with no mode shown at first"}`, async (t) => {
    const x = await team(t);
    moveToClaude(x.api, first);
    x.api.status = "running";
    await x.look();
    x.api.currentModeId = "auto";
    await x.look();
    await x.look();
    assert.deepEqual([x.asks().length, entryOf(x.root, "api").ask], [0, undefined]);
    assert.match(bodies(x).join(), /Capsule does not see what api does/);
    x.api.status = "idle";
    // Its turn is over, so its session can be reloaded.
    noteRan(x.board(), x.api.id, x.api.persistence!.sessionId);
    await x.look();
    await x.look();
    assert.deepEqual([x.api.options, x.asks().length], [CLAUDE_OPTIONS, 0]);
    x.api.currentModeId = "bypassPermissions";
    await x.look();
    await x.look();
    assert.equal(x.asks().length, 1);
  });
}

test("the Auto of a move is noted also when the rules are back first; Auto chosen again later is a switch", async (t) => {
  const x = await team(t);
  moveToClaude(x.api, "auto");
  x.api.options = structuredClone(CLAUDE_OPTIONS);
  await x.look();
  await x.look();
  assert.equal(x.asks().length, 0);
  x.api.currentModeId = "default";
  await x.look();
  x.api.currentModeId = "auto";
  await x.look();
  assert.equal(x.asks().length, 1);
});

test("a chat that went to Copilot and back between two looks arrived anew: its Auto is nobody's switch", async (t) => {
  const x = await team(t);
  const move = (toProvider: string, timestamp: string) => (x.api.history ??= []).push({ timestamp, item: { type: "provider_switch", toProvider } });
  moveToClaude(x.api, "default");
  x.api.options = structuredClone(CLAUDE_OPTIONS);
  move("claude", "2026-12-01T00:00:00Z");
  await x.look();
  await x.look();
  move("copilot", "2026-12-02T00:00:00Z");
  move("claude", "2026-12-02T00:00:01Z");
  Object.assign(x.api, { options: {}, currentModeId: "auto", status: "running", persistence: { sessionId: `${x.api.id}-again` } });
  await x.look();
  await x.look();
  assert.deepEqual([x.asks().length, entryOf(x.root, "api").ask], [0, undefined]);
  x.api.currentModeId = "bypassPermissions";
  await x.look();
  await x.look();
  assert.equal(x.asks().length, 1);
});

test("a moved chat first seen in Bypass is asked about: a move does not bring that mode", async (t) => {
  const x = await team(t);
  moveToClaude(x.api, "bypassPermissions");
  await x.look();
  assert.equal(x.asks().length, 1);
});

test("a move to another provider, a mode the provider dropped, and a new member of the name go back to the rules", async (t) => {
  const x = await team(t);
  await x.choose("allow-all");
  x.toClaude(x.api);
  await x.look();
  assert.deepEqual([entryOf(x.root, "api").choice, x.api.options], [undefined, CLAUDE_OPTIONS]);
  assert.match(x.notes.map((n) => n.title).join(), /The mode you picked for api has ended/);

  await x.choose("bypassPermissions", "supervisor").catch(() => {});
  x.api.started = true;
  await x.choose("auto");
  x.api.availableModes = CLAUDE.filter((m) => m.id !== "auto");
  x.api.currentModeId = "auto";
  await x.look();
  assert.deepEqual([entryOf(x.root, "api"), x.api.options, x.api.currentModeId], [{}, CLAUDE_OPTIONS, "default"]);

  await x.choose(PLAN, "supervisor");
  forgetMember(x.root, "supervisor");
  assert.deepEqual(entryOf(x.root, "supervisor"), {});
  await assert.rejects(x.choose("nonsense"), /no such mode/);
  await assert.rejects(x.choose("auto", "nobody"), /no member/);
});

test("a new chat of the member starts in the chosen mode, without the start options for Claude; a clone starts with the rules", async (t) => {
  for (const mode of ["bypassPermissions", null]) {
    const x = await team(t);
    await changeByUser({ paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported }, x.board(), { action: "change", member: "web", model: "claude/claude-sonnet-5-6" });
    await x.choose(mode, "web");
    await x.call(x.sup, "assign", { seat: "web", summary: "x", ask: "y" });
    const { config } = x.seat("web").config;
    assert.deepEqual([config.modeId, config.options], mode ? [mode, { extraArgs: { settings: '{"autoCompactWindow":193000}' } }] : [undefined, CLAUDE_OPTIONS]);
  }
  const x = await team(t);
  await choosePermissions({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals }, x.board(), "web", "allow-all");
  await x.call(x.sup, "assign", { seat: "web", summary: "x", ask: "y" });
  assert.deepEqual([x.seat("web").config.config.modeId, (await x.member("web")).permissions?.chosen?.mode], ["allow-all", "allow-all"]);
  await x.choose("allow-all");
  await x.call(x.sup, "assign", { seat: "api", summary: "Review", ask: "Read api/a.ts", clone: true });
  const clone = [...x.agents.values()].find((a) => a.metadata["capsule.identity"]?.seat?.startsWith("api-") || Object.values(a.metadata).some((m: any) => m?.seat?.startsWith("api-")))!;
  assert.equal(clone.config.config.modeId, undefined);
});

test("a Copilot chat switched to Plan is shown as unchecked and gets no events until it is back on Agent", async (t) => {
  const x = await team(t);
  await changeByUser({ paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported }, x.board(), { action: "change", member: "api", brings_work: true });
  const to = async () => { const r = await reach(x.paseo, x.board(), "api", { halted: () => false, chatDue: () => false }); return "no" in r ? r.no : "events"; };
  x.set(x.api, PLAN);
  assert.equal((await x.member()).sight, "switched");
  assert.match(await to(), /does not see/);
  const failing = async () => { throw new Error("no"); };
  await keepSafe({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals, setMode: failing }, x.board(), "api", x.api.id);
  assert.equal((await x.member()).sight, "switched");
  assert.match(await to(), /does not see/);
  x.set(x.api, AGENT);
  assert.deepEqual([(await x.member()).sight, await to()], [undefined, "events"]);
  const alert = x.approvals.alert.bind(x.approvals);
  const when: string[] = [];
  x.approvals.alert = async (...args) => { if (args[2] === "Was that you?" || args.includes("Was that you?")) when.push(x.api.currentModeId!); return alert(...args); };
  x.set(x.api, "allow-all");
  await x.look();
  assert.deepEqual(when, [AGENT]);
});

test("a Claude chat on its way back to the rules keeps its requests with the user until the options are back", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  await x.choose("bypassPermissions");
  x.api.started = true;
  x.api.status = "running";
  await x.choose(null);
  const before = x.answers.length;
  await x.ask(x.api, "r1", "cat api/a.ts");
  assert.deepEqual([x.answers.length, x.approvals.pending(x.root).length, (await x.member()).sight], [before, 1, "no-rules"]);
  x.api.status = "idle";
  x.api.pendingPermissions = [];
  await x.look();
  await x.ask(x.api, "r2", "cat api/a.ts");
  assert.equal(x.answers.at(-1)!.response.behavior, "allow");
});

test("a move to another provider and back between two looks ends the choice", async (t) => {
  const x = await team(t);
  await x.choose("allow-all");
  const later = (i: number) => new Date(Date.now() + i * 1000).toISOString();
  x.api.history = [{ timestamp: later(1), item: { type: "provider_switch", toProvider: "claude" } }, { timestamp: later(2), item: { type: "provider_switch", toProvider: "copilot" } }];
  x.set(x.api, AGENT);
  await x.look();
  assert.deepEqual([x.api.currentModeId, entryOf(x.root, "api")], [AGENT, {}]);
  assert.match(x.notes.map((n) => n.title).join(), /The mode you picked for api has ended/);
});

const bodies = (x: { notes: any[] }) => x.notes.map((n) => `${n.title}: ${n.body}`);

test("a chosen mode that ends in a running Claude chat: one message, which says the rules are being put back", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  await x.choose("auto");
  x.api.started = true;
  x.api.status = "running";
  x.api.availableModes = CLAUDE.filter((m) => m.id !== "auto");
  const before = x.notes.length;
  await x.look();
  await x.look();
  assert.deepEqual(bodies(x).slice(before), ["The mode you picked for api has ended: Its provider no longer has the Auto mode mode that you picked for it. Capsule cleared that choice. Until its rules are back in the chat, it is unchecked."]);
  assert.deepEqual(permissionRow(await x.member(), "Claude", []).lines.map((l) => l.text), ["Not in effect yet. This chat is unchecked.", "Capsule reloads the chat when it is idle; its history stays. To stop it now, open its chat."]);
  x.api.status = "idle";
  await x.look();
  assert.deepEqual([x.api.options, x.notes.length, (await x.member()).sight], [CLAUDE_OPTIONS, before + 1, undefined]);
});

test("choosing the rules for a running Claude chat claims nothing before they are there", async (t) => {
  const x = await team(t);
  x.toClaude(x.api);
  await x.choose("bypassPermissions");
  x.api.started = true;
  x.api.status = "running";
  const before = x.notes.length;
  await x.choose(null);
  assert.deepEqual(bodies(x).slice(before), ["Capsule does not see what api does: Capsule is putting its rules back on its Claude chat. Capsule sets them when its turn is over and nothing waits for it. Until then a push or deploy may run without asking you."]);
});

test("a set-back that fails says so, in the message and on the card, and no claim that the rules hold", async (t) => {
  const x = await team(t);
  x.set(x.api, PLAN);
  const failing = async () => { throw new Error("no"); };
  const look = () => keepSafe({ paseo: x.paseo, compactor: x.compactor, approvals: x.approvals, setMode: failing }, x.board(), "api", x.api.id);
  const before = x.notes.length;
  await look();
  await look();
  assert.deepEqual(bodies(x).slice(before), ["Was that you?: api's chat was switched to Plan in Paseo. Capsule could not switch it back to Agent: until it does, the chat is unchecked, and Capsule tries again. Answer under Needs you on the Team screen."]);
  assert.equal((await x.member()).permissions?.failed, true);
  assert.deepEqual(permissionRow(await x.member(), "Copilot", []).lines.slice(0, 2).map((l) => l.text), ["Putting them back failed. This chat is unchecked: it runs in Plan.", "Capsule tries again; you can also choose Agent in its chat."]);
  await x.look();
  assert.deepEqual([x.api.currentModeId, (await x.member()).permissions?.failed, (await x.member()).sight], [AGENT, undefined, undefined]);
});

test("a look that waits on the chat's history does not undo a newer pick", async (t) => {
  const x = await team(t);
  await x.choose("allow-all");
  await new Promise((r) => setTimeout(r, 5));
  const at = new Date().toISOString();
  x.api.history = [{ timestamp: at, item: { type: "provider_switch", toProvider: "claude" } }, { timestamp: at, item: { type: "provider_switch", toProvider: "copilot" } }];
  await new Promise((r) => setTimeout(r, 5));
  let release!: () => void, paused = false;
  const held = new Promise<void>((r) => { release = r; });
  x.fail.page = (async (_o: unknown, entries: unknown[]) => { if (!paused) { paused = true; await held; } return { entries }; }) as any;
  const look = x.look();
  while (!paused) await new Promise((r) => setTimeout(r, 1));
  const pick = x.choose(PLAN);
  while (entryOf(x.root, "api").choice?.mode !== PLAN) await new Promise((r) => setTimeout(r, 1));
  release();
  await Promise.all([look, pick]);
  assert.deepEqual([entryOf(x.root, "api").choice?.mode, x.api.currentModeId], [PLAN, PLAN]);
  assert.doesNotMatch(bodies(x).join(), /has ended/);
});

test("a chosen mode switched to Agent in Paseo is set back with a notice", async (t) => {
  const x = await team(t);
  await x.choose("allow-all");
  x.set(x.api, AGENT);
  await x.look();
  assert.equal(x.api.currentModeId, "allow-all");
  assert.match(x.notes.map((n) => n.title).join(), /Capsule switched api back to Allow All/);
});

test("modes not listed yet are reported as such", async (t) => {
  const x = await team(t);
  Object.assign(x.providers[1]!, { modes: [] });
  await changeByUser({ paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported }, x.board(), { action: "change", member: "web", model: "claude/claude-sonnet-5-6" });
  await assert.rejects(x.choose("auto", "web"), /not listed claude's modes yet/);
});
