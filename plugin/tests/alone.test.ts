// Two copies of the plugin never act at once, and a team made under the earlier id goes on.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createPaseoApi } from "@getpaseo/client";
import contribute from "../index.server.ts";
import { Alone, fenced, look, waitingLine, type Stretch } from "../server/alone.ts";
import { identityOf } from "../server/team.ts";
import { writeTextAtomic } from "../server/core/kn.ts";
import { COUNT } from "../server/metrics.ts";
import { holdWrites } from "../server/write-gate.ts";
import { EARLIER_ID, IDENTITY, listTeams, readRoster, setAbout } from "../shared/team.ts";
import { request, setUp } from "./paseo.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";

const rest = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => unknown) {
  for (const stop = Date.now() + 12_000; !ok() && Date.now() < stop;) await rest(20);
  assert.ok(ok());
}

/** A Paseo home whose config.json lists these plugins; `manifest` null is a folder without one. */
function paseoWith(t: TestContext) {
  const root = tmpdir(t, "alone-");
  process.env.PASEO_HOME = join(root, "paseo");
  const config = join(root, "paseo/config.json");
  const set = (plugins: Record<string, { manifest?: string | null; enabled?: boolean }>) => {
    const listed = Object.fromEntries(Object.entries(plugins).map(([id, p]) => {
      const folder = join(root, "plugins", id);
      rmSync(folder, { recursive: true, force: true });
      if (p.manifest !== null) write(join(folder, "paseo-plugin.json"), p.manifest === "broken" ? "{" : JSON.stringify({ id: p.manifest ?? id }));
      return [id, { source: "directory", path: folder, ...(p.enabled === undefined ? {} : { enabled: p.enabled }) }];
    }));
    write(config, JSON.stringify({ plugins: listed }));
  };
  return { root, config, set };
}

test("a member is known by either key, and the new one counts if they differ", () => {
  const before = { root: "/x", role: "seat", seat: "api" }, now = { ...before, seat: "web" };
  assert.equal(identityOf({ [EARLIER_ID]: before })?.seat, "api");
  assert.equal(identityOf({ [IDENTITY]: now })?.seat, "web");
  assert.equal(identityOf({ [IDENTITY]: before, [EARLIER_ID]: before })?.seat, "api");
  assert.equal(identityOf({ [IDENTITY]: now, [EARLIER_ID]: before })?.seat, "web");
  assert.equal(identityOf({ [IDENTITY]: { seat: 1 }, [EARLIER_ID]: before })?.seat, "api");
  assert.equal(identityOf({}), undefined);
});

test("a new member carries both keys, so that a copy under the earlier id knows it too", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "s", ask: "a" });
  for (const a of x.agents.values()) {
    assert.ok(a.metadata[IDENTITY].seat);
    assert.deepEqual(a.metadata[EARLIER_ID], a.metadata[IDENTITY]);
  }
});

test("what counts as another copy that is on", (t) => {
  const p = paseoWith(t), seen = () => look().other;
  p.set({});
  assert.equal(seen(), undefined, "never had another");
  p.set({ [EARLIER_ID]: {} });
  assert.deepEqual(seen(), { ids: [EARLIER_ID] });
  p.set({ [EARLIER_ID]: { enabled: false }, [IDENTITY]: {} });
  assert.equal(seen(), undefined, "switched off");
  assert.equal(look().earlierOff, true);
  p.set({ [IDENTITY]: {} });
  assert.equal(seen(), undefined, "removed");
  // Found by what its folder holds, so also under another id, and not where the earlier entry now holds this plugin.
  p.set({ old: { manifest: EARLIER_ID }, [IDENTITY]: {} });
  assert.deepEqual(seen(), { ids: ["old"] });
  p.set({ [EARLIER_ID]: { manifest: IDENTITY } });
  assert.equal(seen(), undefined, "updated in place");
  p.set({ [IDENTITY]: {}, twice: { manifest: IDENTITY } });
  assert.deepEqual(seen(), { ids: [IDENTITY, "twice"] });
  p.set({ other: {}, [IDENTITY]: {} });
  assert.equal(seen(), undefined, "somebody else's plugin");
  p.set({ [EARLIER_ID]: { manifest: null } });
  assert.deepEqual(seen(), { ids: [EARLIER_ID] });
});

test("what cannot be read makes it wait, and the line says what and what to do", (t) => {
  const p = paseoWith(t);
  rmSync(p.config, { force: true });
  assert.deepEqual(look().other, { unreadable: p.config });
  write(p.config, "{");
  assert.match(waitingLine(look().other!), new RegExp(`${p.config} cannot be read[\\s\\S]*goes on by itself`));
  p.set({ some: { manifest: "broken" } });
  const line = waitingLine(look().other!);
  assert.match(line, /plugins\/some\/paseo-plugin\.json cannot be read[\s\S]*turn that plugin off/);
  assert.doesNotMatch(line, new RegExp(EARLIER_ID), "somebody who never had it reads nothing about it");
  const under = look().text;
  assert.ok(look({ under, plugins: [{ id: "some", enabled: true }] }).other, "whatever the daemon says about it");
  p.set({ some: { manifest: "broken", enabled: false } });
  assert.equal(look().other, undefined, "switched off, it is no longer in the way");
});

test("switched off in config.json while the daemon still runs it, it counts as on", (t) => {
  const p = paseoWith(t);
  p.set({ [EARLIER_ID]: { enabled: false } });
  const under = look().text;
  assert.deepEqual(look({ under, plugins: [{ id: EARLIER_ID, enabled: true }] }).other, { ids: [EARLIER_ID] });
});

test("it starts when the other is off, stops when it comes, and waits before it sends again", async (t) => {
  const p = paseoWith(t), runs: { stretch: Stretch; stopped: boolean }[] = [];
  p.set({ [EARLIER_ID]: {} });
  const alone = new Alone((stretch) => { const run = { stretch, stopped: false, stop: () => { run.stopped = true; } }; runs.push(run); return run; }, async () => undefined, { settle: 100, every: 10_000 });
  t.after(() => alone.close());
  assert.equal(alone.now(), undefined);
  p.set({ [EARLIER_ID]: { enabled: false } });
  const first = alone.now()!;
  assert.ok(first, "judging starts at once");
  let ready = false;
  void first.stretch.ready.then((r) => (ready = r));
  await rest(30);
  assert.equal(ready, false);
  await rest(150);
  assert.equal(ready, true);
  p.set({ [EARLIER_ID]: {} });
  assert.equal(first.stretch.open(), false, "seen at the next call, without waiting for a tick");
  assert.equal(runs[0].stopped, true);
  p.set({});
  assert.notEqual(alone.now(), first);
  assert.equal(first.stretch.open(), false, "what stopped stays stopped");
});

test("without anything from before, the first start does not wait", async (t) => {
  paseoWith(t).set({ [IDENTITY]: {} });
  const alone = new Alone((stretch) => ({ stretch, stop: () => {} }), async () => undefined, { settle: 60_000 });
  t.after(() => alone.close());
  assert.equal(await Promise.race([alone.now()!.stretch.ready, rest(200).then(() => "waits")]), true);
});

test("nothing can be called on a Paseo that is fenced off, however deep", () => {
  let open = true;
  const calls: string[] = [];
  const client = new Proxy({}, { get: (_o, key) => (key === "then" ? undefined : (..._a: unknown[]) => { calls.push(String(key)); return Promise.resolve({ entries: [] }); }) });
  const paseo = fenced(createPaseoApi(client as never), () => open);
  const ref = paseo.agents.ref("a"), queue = ref.queue;
  calls.length = 0;
  open = false;
  for (const call of [() => paseo.agents.list(), () => ref.send("x"), () => ref.archive(), () => queue.list(), () => paseo.workspaces.list(), () => paseo.agents.ref("b"), () => paseo.providers.snapshot()]) assert.throws(call, /stands by/);
  assert.deepEqual(calls, []);
});

/** A team whose plugin runs, with the hooks and handlers Paseo would call. */
async function running(t: TestContext, times?: { settle?: number; every?: number }, first: Record<string, { manifest?: string | null; enabled?: boolean }> = {}, connected = false) {
  t.mock.method(console, "error", () => {});
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "Change the login", ask: "Change api/a.ts" });
  const p = paseoWith(t);
  p.set(first);
  const hooks = new Map<string, (input: any, context: any) => Promise<any>>(), handlers = new Map<string, (input: any, context: any) => Promise<any>>();
  const agents = { ...x.paseo.agents, list: async () => ({ entries: [...x.agents.values()].map((agent) => ({ agent })) }) };
  const host = Promise.resolve({ client: { listPlugins: async () => [], close: async () => {} }, paseo: { ...x.paseo, agents }, blocked: () => undefined }) as never;
  const stop = contribute({ handle: (rpc: { name: string }, fn: any) => void handlers.set(rpc.name, fn), addHook: (name: string, fn: any) => void hooks.set(name, fn), notifications: x.notifications } as never, { ...times, ...(connected ? { host } : {}) }) as () => Promise<void>;
  t.after(async () => { await stop(); holdWrites(); });
  const context = { paseo: x.paseo }, api = x.seat("api"), sup = x.seat("supervisor");
  const open = () => hooks.get("agent.open.before")!({ request: { agentId: api.id, provider: api.provider, reason: "resume", cwd: api.cwd, env: { KEPT: "1" }, tools: [], metadata: api.metadata, capabilities: {} } }, context);
  const judge = async (id: string) => {
    const asked = { ...request("ls", id), id };
    api.pendingPermissions.push(asked);
    await hooks.get("agent.permission.before")!({ agent: api, request: asked }, context);
  };
  const answered = (id: string) => x.answers.find((a) => a.id === id)?.response.behavior;
  const call = (rpc: { name: string }, input: object) => handlers.get(rpc.name)!(input, context);
  return { x, p, hooks, context, api, sup, open, judge, answered, call };
}

test("while the copy under the earlier id is on, nothing is given, judged, sent or changed", async (t) => {
  const k = await running(t, undefined, { [EARLIER_ID]: {} });
  const sent = k.x.sent.length;
  const opened = await k.open();
  assert.deepEqual(opened.tools, []);
  assert.equal(opened.env.KEPT, "1");
  assert.equal(opened.env.GIT_REFLOG_ACTION, "capsule:api", "what keeps a commit its member's holds whoever judges");
  await k.judge("w1");
  await k.hooks.get("agent.turn.before")!({ agent: k.sup, turnId: "t" }, k.context);
  await k.hooks.get("agent.turn.after")!({ agent: k.api, turnId: "t", outcome: { kind: "completed" } }, k.context);
  await k.hooks.get("agent.archive.after")!({ agent: k.api }, k.context);
  await rest(200);
  assert.equal(k.x.answers.length, 0);
  assert.equal(k.x.sent.length, sent);
  const list = await k.call(listTeams, {});
  assert.deepEqual(list.teams, []);
  assert.match(list.waiting, new RegExp(`${EARLIER_ID}[\\s\\S]*paseo plugin disable ${EARLIER_ID}[\\s\\S]*goes on by itself`));
  await assert.rejects(k.call(readRoster, { workspaceId: "w1" }), /another copy/);
  await assert.rejects(k.call(setAbout, { workspaceId: "w1", seat: "api", about: "x" }), /another copy/);
});

test("the copy under the earlier id switched on again: what runs ends, also for a chat that has its tools", async (t) => {
  const k = await running(t);
  const tools = (await k.open()).tools as { name: string; execute: (input: unknown, context: object) => Promise<{ text: string; isError?: boolean }> }[];
  await k.judge("a1");
  await until(() => k.answered("a1"));
  k.p.set({ [EARLIER_ID]: {} });
  const result = await tools.find((d) => d.name === "report")!.execute({ assignment: "A-001", status: "done", result: "r", checks: "c" }, { agent: k.api, paseo: k.x.paseo });
  assert.equal(result.isError, true);
  assert.match(result.text, /Nothing was done: end your turn\.$/);
  await k.judge("a2");
  await rest(200);
  assert.equal(k.answered("a2"), undefined);
  assert.match((await k.call(listTeams, {})).waiting, /another copy/);

  // And off again: the same chat's tools work.
  k.p.set({ [EARLIER_ID]: { enabled: false } });
  await k.judge("a3");
  await until(() => k.answered("a3"));
});

test("right after it was switched off, commands are judged and only sends wait", async (t) => {
  const k = await running(t, { settle: 700, every: 50 }, { [EARLIER_ID]: {} });
  k.p.set({ [EARLIER_ID]: { enabled: false } });
  const started = Date.now();
  await k.judge("s1");
  await until(() => k.answered("s1"));
  assert.ok(Date.now() - started < 600, "judged before the wait is over");
  assert.ok((await k.open()).tools.length, "a chat opened now has its tools");
  await k.call(setAbout, { workspaceId: "w1", seat: "api", about: "Keeps the API." });
  assert.ok(Date.now() - started >= 600, "what changes the team waited");
});

test("a request still open when it was switched off is judged once sends may begin", async (t) => {
  const k = await running(t, { settle: 700, every: 50 }, { [EARLIER_ID]: {} }, true);
  k.api.pendingPermissions.push({ ...request("ls", "p1"), id: "p1" });
  k.p.set({ [EARLIER_ID]: { enabled: false } });
  const started = Date.now();
  await k.judge("s1");
  await until(() => k.answered("s1"));
  assert.equal(k.answered("p1"), undefined, "the earlier one may still be answering it");
  await until(() => k.answered("p1"));
  assert.ok(Date.now() - started >= 600);
});

test("switched on while this one is being stopped: nothing more goes out or is written", async (t) => {
  const p = paseoWith(t);
  p.set({});
  t.after(() => holdWrites());
  const alone = new Alone((stretch) => ({ stretch, stop: () => {} }), async () => undefined, { every: 60_000 });
  holdWrites(() => (alone.now(), !!alone.other));
  const { stretch } = alone.now()!;
  alone.close();
  assert.equal(stretch.open(), true, "it may still send what it owes");
  p.set({ [EARLIER_ID]: {} });
  assert.equal(stretch.open(), false);
  assert.throws(() => writeTextAtomic(join(p.root, "late"), "x"), /this was not written/);
  assert.equal(existsSync(join(p.root, "late")), false);
});

test("a count still under way when the copy under the earlier id comes writes nothing", async (t) => {
  const k = await running(t);
  let let_go!: () => void, held = 0;
  const gate = new Promise<void>((r) => (let_go = r));
  const real = k.x.paseo.agents.ref.bind(k.x.paseo.agents);
  t.mock.method(k.x.paseo.agents, "ref", (id: string) => {
    const ref = real(id);
    return { ...ref, refresh: async () => { held++; await gate; return ref.refresh(); } };
  });
  const files = () => readdirSync(join(k.x.root, ".team"), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort().map((f) => [f, readFileSync(f, "utf8")]);
  void k.hooks.get("agent.turn.after")!({ agent: k.api, outcome: { status: "completed" }, turnId: "t1" }, k.context);
  await until(() => held);
  k.p.set({ [EARLIER_ID]: {} });
  await k.call(listTeams, {});
  const before = files();
  let_go();
  await rest(COUNT.flush + 500);
  assert.deepEqual(files(), before);
});

test("somebody without it: an unreadable config.json is told on the Team page, and it goes on once it can be read", async (t) => {
  const k = await running(t);
  if (process.getuid?.() === 0) return t.skip("root reads anything");
  Object.assign(k.x.paseo.workspaces, { list: async () => ({ entries: [] }) });
  chmodSync(k.p.config, 0o000);
  const list = await k.call(listTeams, {});
  assert.match(list.waiting, /config\.json cannot be read[\s\S]*goes on by itself/);
  assert.doesNotMatch(list.waiting, new RegExp(EARLIER_ID));
  chmodSync(k.p.config, 0o644);
  assert.equal((await k.call(listTeams, {})).waiting, undefined);
});
