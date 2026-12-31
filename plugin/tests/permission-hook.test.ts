// Paseo 0.23.0 lists a request only once the permission hooks have returned; Paseo 0.22.3 lists it first. The plugin's own hooks answer it on both.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import contribute from "../index.server.ts";
import { setDecides } from "../server/decide-setting.ts";
import { request, setUp, type Agent } from "./paseo.ts";
import { git } from "./core/helpers/target.ts";

const rest = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => unknown) {
  for (const stop = Date.now() + 12_000; !ok() && Date.now() < stop;) await rest(20);
  assert.ok(ok());
}

async function team(t: TestContext, decides: boolean) {
  t.mock.method(console, "error", () => {});
  const x = setUp(t);
  await (decides ? x.createNew() : x.create());
  if (decides) setDecides(x.root, true);
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Change the login", ask: "Change api/a.ts" });
  const hooks = new Map<string, (input: any, context: any) => Promise<any>>(), notes: any[] = [];
  const stop = contribute({ handle: () => {}, addHook: (name: string, fn: any) => void hooks.set(name, fn), notifications: { send: async (n: any) => { notes.push(n); return { status: "sent" }; } } } as never) as () => Promise<void>;
  t.after(stop);
  const context = { paseo: x.paseo };
  const open = (who: Agent) => hooks.get("agent.open.before")!({ request: { agentId: who.id, provider: who.provider, reason: "resume", cwd: who.cwd, env: {}, tools: [], metadata: who.metadata, capabilities: {} } }, context);
  /** As Paseo 0.23.0 does it: the request is pending only after the hook has returned. */
  const arrive = async (who: Agent, id: string, command: string, more: object = {}) => {
    const asked = { ...request(command, id), id, ...more };
    const hook = hooks.get("agent.permission.before")!({ agent: who, request: asked }, context);
    assert.equal(await Promise.race([hook.then(() => "returned"), rest(150).then(() => "held")]), "returned", "the hook waits for nobody");
    who.pendingPermissions.push(asked);
  };
  const answer = (id: string) => x.answers.find((a) => a.id === id)?.response;
  return { ...x, sup, api: x.seat("api"), hooks, context, open, arrive, answer, notes };
}

test("allowed at once, denied with a reason, and passed to the user with a standing offer, each after the hook returned", async (t) => {
  const x = await team(t, false);
  await x.arrive(x.api, "a1", "ls");
  await until(() => x.answer("a1"));
  assert.equal(x.answer("a1").behavior, "allow");
  await x.arrive(x.api, "d1", "x", { name: "other", title: "Send agent prompt", mcp: { server: "paseo", tool: "send_agent_prompt" }, detail: { type: "unknown" }, metadata: {} });
  await until(() => x.answer("d1"));
  assert.deepEqual([x.answer("d1").behavior, /report tool/.test(x.answer("d1").message)], ["deny", true]);
  git(["remote", "add", "origin", "https://example.com/acme/shop.git"], x.root);
  await x.arrive(x.api, "u1", "git push origin main");
  await until(() => x.notes.some((n) => /Needs your approval[\s\S]*always allow pushing/.test(n.body)));
  await rest(100);
  assert.equal(x.answer("u1"), undefined);
});

test("a question to the supervisor reaches it, and its answer and its passing on to the user work", async (t) => {
  const x = await team(t, true);
  const tools = (await x.open(x.sup) as any).tools as any[], decide = tools.find((d) => d.name === "decide");
  assert.ok(decide, "the supervisor has the tool");
  await x.arrive(x.api, "s1", "git push origin main");
  const asked = () => x.sent.filter((m) => m.to === "supervisor" && m.text.startsWith("[notice: permissions]")).at(-1)?.text.match(/^#([0-9a-f]{6}) /m)?.[1];
  await until(asked);
  await decide.execute(decide.input.parse({ answers: [{ id: asked(), answer: "allow", why: "asked for" }] }), { agent: x.sup, paseo: x.paseo });
  await until(() => x.answer("s1"));
  assert.equal(x.answer("s1").behavior, "allow");
  const first = asked();
  await x.arrive(x.api, "s2", "git push origin feature/x");
  await until(() => asked() !== first);
  await decide.execute(decide.input.parse({ answers: [{ id: asked(), answer: "user", why: "you say: ask me before you push" }] }), { agent: x.sup, paseo: x.paseo });
  await until(() => x.notes.some((n) => /ask me before you push/.test(n.body)));
  assert.equal(x.answer("s2"), undefined);
});

test("a request the user answers before Capsule has seen it gets no second answer", async (t) => {
  const x = await team(t, false);
  await x.arrive(x.api, "r1", "ls");
  x.api.pendingPermissions = [];
  await x.hooks.get("agent.permission.after")!({ requestId: "r1", resolution: { behavior: "deny", message: "no" } }, x.context);
  await rest(150);
  assert.equal(x.answer("r1"), undefined);
});

/** A team whose Paseo can be kept from answering, and a request that the hook saw and Paseo does not list yet. */
async function unlisted(t: TestContext) {
  const x = await team(t, false), api = x.api, paseo = { down: false };
  api.status = "running";
  const flaky = { ...x.paseo, agents: { ...x.paseo.agents, ref: (id: string) => {
    const ref = x.paseo.agents.ref(id);
    return { ...ref, refresh: async () => { if (paseo.down) throw new Error("no connection"); return ref.refresh(); } };
  } } } as typeof x.paseo;
  x.approvals.unlistedMs = [10, 10];
  const asked = { ...request("ls", "u1"), id: "u1" };
  const arrive = () => void x.approvals.arrived(flaky, api.id, { agent: api, request: asked });
  const publish = () => void api.pendingPermissions.push(asked);
  return { ...x, api, flaky, connection: paseo, arrive, publish };
}

test("nothing is answered while Paseo does not say that it lists the request, and it is once it does", async (t) => {
  const x = await unlisted(t);
  x.connection.down = true;
  x.arrive();
  // Longer than Capsule waits for an answer about a request it knows to be listed.
  await rest(2_500);
  assert.equal(x.answers.length, 0);
  x.publish();
  x.connection.down = false;
  await until(() => x.answers.length);
  assert.equal(x.answers[0].response.behavior, "allow");
});

test("a request the user answers while Paseo does not answer Capsule gets no second answer", async (t) => {
  const x = await unlisted(t);
  x.connection.down = true;
  x.arrive();
  await rest(2_500);
  await x.approvals.resolved(x.flaky, "u1", { behavior: "deny", message: "no" });
  x.publish();
  x.connection.down = false;
  await rest(200);
  assert.equal(x.answers.length, 0);
});

test("a request listed later than other hooks usually take is still judged while the turn runs", async (t) => {
  const x = await unlisted(t);
  x.arrive();
  await rest(200);
  assert.deepEqual([x.answers.length, x.approvals.pending(x.root)], [0, []]);
  x.publish();
  await until(() => x.answers.length);
});

test("a request that Paseo has not listed yet is not on the Team page, from its arrival, and is once listed", async (t) => {
  const x = await unlisted(t);
  git(["remote", "add", "origin", "https://example.com/acme/shop.git"], x.root);
  const asked = { ...request("git push origin main", "v1"), id: "v1" };
  void x.approvals.arrived(x.flaky, x.api.id, { agent: x.api, request: asked });
  assert.deepEqual(x.approvals.pending(x.root, true), []);
  await rest(5);
  assert.deepEqual(x.approvals.pending(x.root, true), []);
  x.api.pendingPermissions.push(asked);
  await until(() => x.approvals.pending(x.root).length);
  assert.match(x.approvals.pending(x.root)[0].reason, /push/);
});

test("a request that Paseo never lists is given up when the turn is over", async (t) => {
  const x = await unlisted(t);
  x.arrive();
  await rest(100);
  x.api.status = "idle";
  await rest(100);
  x.publish();
  await rest(100);
  assert.equal(x.answers.length, 0);
});

test("a request that Paseo lists late, after another plugin's hook, is still answered", async (t) => {
  const x = await team(t, false);
  const asked = { ...request("ls", "l1"), id: "l1" };
  await x.hooks.get("agent.permission.before")!({ agent: x.api, request: asked }, x.context);
  await rest(1_300);
  x.api.pendingPermissions.push(asked);
  await until(() => x.answer("l1"));
});
