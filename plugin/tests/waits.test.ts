import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Approvals } from "../server/approvals.ts";
import { Compactor } from "../server/compaction.ts";
import { openTeam, identityOf } from "../server/team.ts";
import { Watch } from "../server/watch.ts";
import { COMPACT } from "../shared/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { request, settle, setUp } from "./paseo.ts";

const MIN = 60_000;

async function team(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login" });
  await x.call(sup, "assign", { seat: "web", ask: "Add the login page" });
  const api = x.seat("api"), web = x.seat("web");
  x.watch.add(x.root);
  x.watch.turnStarted(api.id, identityOf(api.metadata)!); // the team was in a turn lately
  const notices = () => x.sent.filter((s) => s.text.includes("[notice: wait]")).map((s) => s.text);
  const look = async (watch = x.watch) => { await watch.look(); await settle(); };
  const after = async (minutes: number, watch = x.watch) => { t.mock.timers.tick(minutes * MIN); await look(watch); };
  const answer = async (who: typeof api, id: string) => {
    await x.paseo.agents.ref(who.id).respondToPermission({ requestId: id, response: { behavior: "allow" } });
    await settle();
  };
  return { ...x, sup, api, web, notices, look, after, answer };
}

test("one message names every member that waits, only after 5 minutes, and only once", async (t) => {
  const x = await team(t);
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(1);
  await x.ask(x.web, "p2", "git push origin web");
  await x.after(3);
  assert.deepEqual(x.notices(), []);
  await x.after(2);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /- api, since \d\d:\d\d: .+\n- web, since \d\d:\d\d: /);
  assert.match(x.notices()[0], /Give other work to others\. Do not interrupt/);
  await x.after(30);
  assert.equal(x.notices().length, 1);
});

test("answered before the message is due, or the supervisor's own request: none", async (t) => {
  const x = await team(t);
  await x.ask(x.api, "p1", "git push origin main");
  await x.ask(x.sup, "p2", "git push origin sup");
  await x.after(2);
  await x.answer(x.api, "p1");
  await x.after(10);
  assert.deepEqual(x.notices(), []);
});

test("a request's arguments are never spelled out", async (t) => {
  const x = await team(t);
  const word = "hunter2-private-argument";
  x.api.pendingPermissions.push({ ...request(`git push origin ${word}`), id: "p1", actions: [], metadata: { toolCallId: "p1", rawRequest: { toolCall: { kind: "execute", rawInput: { command: `git push origin ${word}`, commands: [`git push origin ${word}`] } } } } });
  await x.approvals.consider(x.paseo, x.api.id, "p1");
  await x.after(6);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /wants to run a command/);
  assert.ok(!x.notices()[0].includes(word));
});

test("a later wait is named only when it has waited 5 minutes itself", async (t) => {
  const x = await team(t);
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(2);
  await x.ask(x.web, "p2", "git push origin web");
  await x.after(4);
  assert.equal(x.notices().length, 1);
  assert.doesNotMatch(x.notices()[0], /- web,/);
  await x.after(2);
  assert.equal(x.notices().length, 2);
  assert.match(x.notices()[1], /- web,/);
});

test("Paseo not answering for a member does not forget what was told", async (t) => {
  const x = await team(t);
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(6);
  const real = x.paseo.agents.ref.bind(x.paseo.agents);
  const down = t.mock.method(x.paseo.agents, "ref", (id: string) => (id === x.api.id ? { ...real(id), refresh: async () => { throw new Error("no connection"); } } : real(id)));
  await x.after(1);
  down.mock.restore();
  await x.after(1);
  assert.equal(x.notices().length, 1);
});

test("an unread message that cannot be taken back is not joined by a second one", async (t) => {
  const x = await team(t);
  x.sup.status = "running";
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(6);
  await x.ask(x.web, "p2", "git push origin web");
  x.fail.withdraw = true;
  await x.after(6);
  assert.equal(x.sup.queue.length, 1);
  x.fail.withdraw = false;
  await x.after(1);
  assert.equal(x.sup.queue.length, 1);
  assert.match(x.sup.queue[0].text, /- web,/);
});

test("a wait that stays after its message was taken back is told once the team may hear it", async (t) => {
  const x = await team(t);
  x.sup.status = "running";
  await x.ask(x.api, "p1", "git push origin main");
  await x.ask(x.web, "p2", "git push origin web");
  await x.after(6);
  x.watch.hold(x.root);
  await x.answer(x.api, "p1");
  assert.equal(x.sup.queue.length, 0);
  x.watch.release(x.root);
  await x.after(1);
  assert.equal(x.sup.queue.length, 1);
  assert.match(x.sup.queue[0].text, /- web,/);
});

/** The supervisor's next message needs a compaction first. Returns how that compaction ends. */
function compactionDue(x: Awaited<ReturnType<typeof team>>) {
  const session = x.sup.id, log = join(x.root, "copilot/session-state", session, "events.jsonl");
  process.env.COPILOT_HOME = join(x.root, "copilot");
  const emit = (type: string, data: object) => appendFileSync(log, `${JSON.stringify({ type, data, timestamp: new Date().toISOString() })}\n`);
  write(log, "");
  emit("session.usage_record", { usage: { model: x.sup.model, inputTokens: 100_000, outputTokens: 0, cacheExpiresAt: new Date(0).toISOString() } });
  const sup = x.sup as typeof x.sup & { runtimeInfo?: object };
  const use = (model: string) => { sup.model = model; sup.runtimeInfo = { model, sessionId: session }; emit("session.model_change", { newModel: model }); };
  use(sup.model);
  const host = Promise.resolve({ paseo: x.paseo, client: { applyAgentConfig: async (_: string, c: { modelId: string }) => use(c.modelId) } });
  Object.assign(x.compactor, { host, waits: { poll: 2, confirm: 100, turn: 2_000, retry: 30, flush: 1, stop: 10, hook: 2 } });
  return async () => {
    emit("session.compaction_start", {});
    emit("session.compaction_complete", { success: true, trigger: "manual", postCompactionTokens: 10_000, compactionTokensUsed: { model: COMPACT.model } });
    x.compactor.turnOver(session, false);
    for (let i = 0; i < 200 && x.compactor.active(session); i++) await settle();
    assert.equal(x.compactor.active(session), false);
  };
}

test("a compaction holds no wait notice: what was answered or cannot be seen meanwhile does not go out", async (t) => {
  const x = await team(t);
  const finish = compactionDue(x);
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(6);
  assert.ok(x.compactor.active(x.sup.id), "the supervisor is compacting");
  // The request ends without anyone hearing of it, and Paseo does not answer for the member.
  x.api.pendingPermissions = [];
  const real = x.paseo.agents.ref.bind(x.paseo.agents);
  const down = t.mock.method(x.paseo.agents, "ref", (id: string) => (id === x.api.id ? { ...real(id), refresh: async () => { throw new Error("no connection"); } } : real(id)));
  await finish();
  await x.after(1);
  down.mock.restore();
  await x.after(1);
  assert.deepEqual(x.notices(), []);
});

test("a team held while its supervisor compacts hears of the wait after the release", async (t) => {
  const x = await team(t);
  const finish = compactionDue(x);
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(6);
  x.watch.hold(x.root);
  await finish();
  await x.after(1);
  assert.deepEqual(x.notices(), []);
  x.watch.release(x.root);
  await x.after(1);
  assert.equal(x.notices().length, 1);
});

test("a queue that cannot be read does not make the last message forgotten", async (t) => {
  const x = await team(t);
  x.sup.status = "running";
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(6);
  x.fail.list = true;
  await x.answer(x.api, "p1");
  await x.after(1);
  x.fail.list = false;
  await x.after(1);
  assert.equal(x.sup.queue.length, 0);
});

test("a busy supervisor finds the message waiting; it is taken back when the request is answered, and reduced when one of two is", async (t) => {
  const x = await team(t);
  x.sup.status = "running";
  await x.ask(x.api, "p1", "git push origin main");
  await x.ask(x.web, "p2", "git push origin web");
  await x.after(6);
  assert.equal(x.sup.queue.length, 1);
  await x.answer(x.api, "p1");
  assert.equal(x.sup.queue.length, 1);
  assert.doesNotMatch(x.sup.queue[0].text, /- api,/);
  assert.match(x.sup.queue[0].text, /- web,/);
  await x.answer(x.web, "p2");
  assert.equal(x.sup.queue.length, 0);
  await x.after(30);
  assert.equal(x.sup.queue.length, 0);
});

test("a later wait joins the message that is still unread", async (t) => {
  const x = await team(t);
  x.sup.status = "running";
  await x.ask(x.api, "p1", "git push origin main");
  await x.after(6);
  await x.ask(x.web, "p2", "git push origin web");
  await x.after(6);
  assert.equal(x.sup.queue.length, 1);
  assert.match(x.sup.queue[0].text, /- api,[^\n]+\n- web,/);
});

test("after a restart or a long sleep: at most one message, and none for a request that is gone", async (t) => {
  const x = await team(t);
  await x.ask(x.api, "p1", "git push origin main");
  await x.ask(x.web, "p2", "git push origin web");
  await x.look();
  const asked = new Date().toTimeString().slice(0, 5);
  x.web.pendingPermissions = []; // ended while Paseo was away
  t.mock.timers.tick(8 * 60 * MIN);
  const host = Promise.reject<never>(new Error("no second connection"));
  host.catch(() => undefined);
  const reload = () => {
    x.watch.stop();
    const approvals = new Approvals(x.notifications);
    const watch = new Watch(x.notifications, Promise.resolve({ paseo: x.paseo }), approvals, new Compactor(x.notifications, host), { settle: 0, look: 1e8, queue: 120_000, permission: 300_000, gate: 30 * 60_000 });
    watch.add(x.root);
    t.after(() => watch.stop());
    return { approvals, watch };
  };
  const first = reload();
  await first.approvals.consider(x.paseo, x.api.id, "p1"); // as the recovery does
  await x.look(first.watch);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], new RegExp(`- api, since ${asked}:`));
  assert.doesNotMatch(x.notices()[0], /- web,/);
  first.watch.stop();
  const again = reload();
  await again.approvals.consider(x.paseo, x.api.id, "p1");
  await x.after(10, again.watch);
  assert.equal(x.notices().length, 1);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(x.root, ".team/run/watch.json"), "utf8")).waits), ["p1"]);
});

test("a team the user stopped, or an inactive member: none; a clone is named as one", async (t) => {
  const x = await team(t);
  await x.ask(x.api, "p1", "git push origin main");
  x.watch.hold(x.root);
  await x.after(6);
  assert.deepEqual(x.notices(), []);
  x.watch.release(x.root);
  const board = openTeam(x.root)!;
  const copies = t.mock.method(Object.getPrototypeOf(board), "copies", () => ({ api: { of: "web" } }));
  await x.look();
  assert.match(x.notices()[0], /- api \(a clone of web\), since/);
  copies.mock.restore();
  await x.ask(x.web, "p2", "git push origin web");
  const seats = Object.getPrototypeOf(board).seats;
  t.mock.method(Object.getPrototypeOf(board), "seats", function (this: unknown) { return seats.call(this).map((s: { name: string }) => (s.name === "web" ? { ...s, staffing: "dormant" } : s)); });
  await x.after(6);
  assert.equal(x.notices().length, 1);
});
