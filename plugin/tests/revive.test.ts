// A member whose chat the user archived goes on in that chat when it gets work.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { setBudget } from "../server/budget.ts";
import { choosePermissions, keepSafe, repair } from "../server/switched.ts";
import { openTeam } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { CLAUDE_STARTED, setUp, spender, type Agent } from "./paseo.ts";

async function team(t: TestContext, member = "api") {
  t.mock.method(console, "error", () => undefined);
  const x = setUp(t);
  await x.create(member);
  const sup = x.seat("supervisor");
  const assign = (more: object = {}) => x.call(sup, "assign", { seat: member, summary: "Carts", ask: "do it", ...more });
  await assign();
  const api = x.seat(member);
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "n" });
  const chats = () => [...x.agents.values()].filter((a) => a.metadata[IDENTITY]?.seat.startsWith(member)) as (Agent & { reloads?: number; model: string })[];
  const got = (mark: string) => x.sent.filter((m) => m.to.startsWith(member) && m.text.includes(mark)).length;
  return { ...x, sup, api: api as Agent & { reloads?: number; model: string }, assign, chats, got, board: () => openTeam(x.root)! };
}

test("an archived chat is brought back and gets the work: no new chat", async (t) => {
  const x = await team(t);
  x.api.archivedAt = "2026-12-23";
  assert.match(await x.assign(), /^A-002 sent to api/);
  assert.equal(x.api.archivedAt, undefined);
  assert.equal(x.api.reloads, 1);
  assert.equal(x.chats().length, 1);
  assert.equal(x.got("A-002"), 1);
});

test("a chat that cannot be brought back stays archived, and the answer says the new one is new", async (t) => {
  const x = await team(t);
  x.api.archivedAt = "2026-12-23";
  x.fail.unarchive = "Provider session not found";
  assert.match(await x.assign(), new RegExp(`^A-002 started api in a new chat, without its earlier conversation: Paseo could not bring back its archived chat ${x.api.id}, which is still in Paseo`));
  assert.ok(x.api.archivedAt, "Paseo had unarchived it before it failed");
  assert.equal(x.chats().length, 2);
  assert.equal(x.got("A-002"), 1);
});

test("a deleted chat is replaced, and the answer says so without claiming it is still there", async (t) => {
  const x = await team(t);
  x.agents.delete(x.api.id);
  const said = await x.assign();
  assert.match(said, /^A-002 started api in a new chat, without its earlier conversation: Paseo did not show its earlier chat/);
  assert.doesNotMatch(said, /still in Paseo/);
  assert.equal(x.got("A-002"), 1);
});

const AGENT = "https://agentclientprotocol.com/protocol/session-modes#agent", ALL = "https://agentclientprotocol.com/protocol/session-modes#autopilot";
const COPILOT = [{ id: AGENT, label: "Agent" }, { id: ALL, label: "Allow All" }];
const CLAUDE = [{ id: "default", label: "Always Ask" }, { id: "bypassPermissions", label: "Bypass" }];

/** Paseo behind the real client, so that what a test sees of a lost or late answer is what the client throws. */
async function daemon(t: TestContext, x: Awaited<ReturnType<typeof team>>, asked: (request: { agentId: string; requestId: string }) => void) {
  const on: Record<string, (event?: any) => void> = {};
  const say = (message: object) => on.message!(JSON.stringify({ type: "session", message }));
  const listen = (name: string) => (handler: (event?: any) => void) => { on[name] = handler; return () => {}; };
  const client = new DaemonClient({ url: "ws://stand-in", clientId: "test", clientType: "cli", reconnect: { enabled: false }, transportFactory: (() => {
    setImmediate(() => on.open!());
    return { onOpen: listen("open"), onClose: listen("close"), onError: listen("error"), onMessage: listen("message"), close: () => {}, send: (frame: any) => {
      const sent = JSON.parse(frame), message = sent.type === "session" ? sent.message : sent;
      if (message.type === "hello") setImmediate(() => say({ type: "status", payload: { status: "server_info", serverId: "s" } }));
      if (message.type !== "refresh_agent_request") return;
      // As Paseo does: it unarchives, and then opens the session.
      delete x.agents.get(message.agentId)?.archivedAt;
      asked(message);
    } };
  }) as any });
  await client.connect();
  t.after(() => client.close());
  (x.compactor as any).host = Promise.resolve({ client, paseo: x.paseo });
  return {
    opened: (r: { agentId: string; requestId: string }) => say({ type: "status", payload: { status: "agent_refreshed", ...r } }),
    refuses: (r: { requestId: string }) => say({ type: "rpc_error", payload: { requestId: r.requestId, requestType: "refresh_agent_request", error: "Provider session not found" } }),
    lost: () => on.close!({ code: 1006 }),
  };
}

/** Time passes a second at a time until `until`, with what waits on files or answers running between. */
async function pass(t: TestContext, until: () => boolean, ticked: () => void = () => {}) {
  for (let s = 0; !until(); s++) {
    assert.ok(s < 1000, "still waiting");
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1000);
    ticked();
  }
}

/** `api`'s chat is archived, and one assignment is on its way to it while Paseo takes its time. */
async function slow(t: TestContext, member = "api") {
  const x = await team(t, member);
  x.api.archivedAt = "2026-12-23";
  const asks: { agentId: string; requestId: string }[] = [];
  const paseod = await daemon(t, x, (r) => asks.push(r));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let done = false;
  const said = x.assign().then((s) => ({ ok: s }), (e: Error) => ({ no: e.message })).finally(() => { done = true; });
  await pass(t, () => asks.length > 0);
  // One clock: the seconds since Paseo was asked, whatever is waited for.
  let seconds = 0;
  const until = (done: () => boolean) => pass(t, done, () => seconds++);
  const after = (s: number) => until(() => seconds >= s);
  return { ...x, ...paseod, asks, said, after, until, seconds: () => seconds, finished: () => until(() => done) };
}

test("an archived chat that takes 129 s opens: the same chat gets the work once, then what came meanwhile, and nobody else waits", async (t) => {
  const x = await slow(t);
  await x.after(10);
  let second: string | undefined, other: string | undefined;
  void x.assign({ summary: "Totals" }).then((s) => { second = s; }, (e: Error) => { second = e.message; });
  void x.call(x.sup, "assign", { seat: "web", summary: "Page", ask: "do it" }).then((s) => { other = s; });
  await x.until(() => !!other);
  assert.ok(x.seconds() < 60);
  // The second one has now waited far more than a call to Paseo gets.
  await x.after(129);
  assert.equal(second, undefined);
  x.opened(x.asks[0]!);
  await x.finished();
  await x.until(() => !!second);
  assert.match(((await x.said) as { ok: string }).ok, /^A-002 sent to api/);
  assert.deepEqual(x.sent.filter((m) => m.to === "api" && /A-00[23]/.test(m.text)).map((m) => /A-00\d/.exec(m.text)![0]), ["A-002", second!.slice(0, 5)]);
  assert.deepEqual([x.asks.length, x.chats().length], [1, 1]);
});

test("a refused chat that is not confirmed archived again is not replaced, and nothing is sent", async (t) => {
  const x = await team(t);
  x.api.archivedAt = "2026-12-23";
  x.fail.unarchive = "Provider session not found";
  x.fail.archive = true;
  await assert.rejects(x.assign(), /could not bring back api's archived chat .* did not confirm that it is archived again, so nothing was sent and no new chat was started/);
  assert.deepEqual([x.chats().length, x.got("A-002")], [1, 0]);
});

test("a refusal that comes after the client stopped waiting is still a refusal: a new chat", async (t) => {
  const x = await slow(t);
  await x.after(100);
  x.refuses(x.asks[0]!);
  await x.finished();
  assert.match(((await x.said) as { ok: string }).ok, /^A-002 started api in a new chat/);
  assert.deepEqual([x.chats().length, x.got("A-002")], [2, 1]);
  assert.ok(x.api.archivedAt);
});

// A member's name must not decide how the failure is read: `timeout` is a valid one.
for (const [what, member, happens] of [["no answer within 5 minutes", "api", async (x: Awaited<ReturnType<typeof slow>>) => x.after(300)], ["a lost connection", "timeout", async (x: Awaited<ReturnType<typeof slow>>) => { await x.after(10); x.lost(); }]] as const) {
  test(`${what}: the chat is left as it is, no second one is started and nothing is sent`, async (t) => {
    const x = await slow(t, member);
    let second: string | undefined;
    void x.assign({ summary: "Totals" }).then((s) => { second = s; }, (e: Error) => { second = e.message; });
    await happens(x);
    await x.finished();
    await x.until(() => !!second);
    const one = new RegExp(`^A-00\\d r1 was not sent to ${member}: Paseo gave no answer yet when ${member}'s archived chat was brought back, so nothing was sent and no new chat was started\\. The chat may open later: try again then\\. A-00\\d is recorded as cancelled; calling assign again opens a new assignment\\.$`);
    const first = ((await x.said) as { no: string }).no;
    assert.match(second!, one);
    assert.match(first, one);
    assert.deepEqual([x.chats().length, x.got("A-002"), x.got("Totals"), x.api.archivedAt], [1, 0, 0, undefined]);
    assert.match(x.board().rows().find((r) => r.id === "A-002")!.status, /^cancelled/);
    // The next try: into the old chat, once.
    assert.match(await x.assign({ ask: "once more" }), new RegExp(`^A-00\\d sent to ${member}`));
    assert.deepEqual([x.chats().length, x.got("once more"), x.got("A-002")], [1, 1, 0]);
  });
}

for (const [provider, from, to, modes] of [["copilot", ALL, null, COPILOT], ["claude", null, "bypassPermissions", CLAUDE]] as const) {
  test(`permissions changed while a ${provider} chat was archived: its work begins in the new mode, and nobody is asked`, async (t) => {
    const x = await team(t);
    Object.assign(x.providers.find((p) => p.provider === provider)!, { modes });
    if (provider === "claude") {
      Object.assign(x.api, { provider, model: "claude-sonnet-5-6", options: CLAUDE_STARTED, persistence: { sessionId: "s1" } });
      const toml = join(x.board().team, "team.toml"), written = readFileSync(toml, "utf8");
      writeFileSync(toml, written.replace(`model = "copilot/m"`, `model = "claude/claude-sonnet-5-6"`));
      assert.notEqual(readFileSync(toml, "utf8"), written);
    }
    Object.assign(x.api, { availableModes: modes, currentModeId: provider === "copilot" ? AGENT : "default" });
    const setMode = async (id: string, _provider: string, mode: string) => { x.agents.get(id)!.currentModeId = mode; };
    const keeper = { paseo: x.paseo, compactor: x.compactor, approvals: x.approvals, setMode };
    x.compactor.repair = (_paseo, id) => repair(keeper, id);
    if (from) await choosePermissions(keeper, x.board(), "api", from);
    x.api.archivedAt = "2026-12-23";
    await choosePermissions(keeper, x.board(), "api", to);
    let began: string | undefined;
    x.fail.hold = async (text) => { if (text.includes("A-002")) began = x.api.currentModeId; };
    assert.match(await x.assign(), /^A-002 sent to api/);
    assert.equal(began, to ?? AGENT);
    await keepSafe(keeper, x.board(), "api", x.api.id);
    assert.deepEqual(x.notes.filter((n) => n.title === "Was that you?"), []);
  });
}

test("what changes while a refused chat is tried is heeded: nothing starts for cancelled work", async (t) => {
  const x = await team(t);
  x.api.archivedAt = "2026-12-23";
  x.fail.unarchive = "Provider session not found";
  x.fail.reloading = async () => { await x.call(x.sup, "close", { assignment: "A-002", outcome: "cancelled", note: "no", nothing_learned: "routine" }); };
  assert.match(await x.assign(), /A-002 was changed or cancelled while this was being sent\. Nothing was sent/);
  assert.equal(x.chats().length, 1);
  assert.equal(x.got("A-002"), 0);
});

test("a budget that stops while a refused chat is tried holds the work", async (t) => {
  const x = await team(t);
  x.api.archivedAt = "2026-12-23";
  x.fail.unarchive = "Provider session not found";
  const used = spender(t, x.root);
  await setBudget(x.root, { aiu: 600 }, false, Date.now() - 36_000_000);
  x.fail.reloading = () => used({ aiu: 655 });
  assert.match(await x.assign(), /^A-002 waits for api: the team's budget is used up/);
  assert.equal(x.chats().length, 1);
});

test("a chat deleted while it is brought back is not said to be still in Paseo", async (t) => {
  const x = await team(t);
  x.api.archivedAt = "2026-12-23";
  x.fail.reloading = (id) => { x.agents.delete(id); };
  const said = await x.assign();
  assert.match(said, /Paseo did not show its earlier chat/);
  assert.doesNotMatch(said, /still in Paseo/);
  assert.equal(x.got("A-002"), 1);
});

test("a failed look at the member's chat starts no second one", async (t) => {
  const x = await team(t);
  x.fail.look = "no connection";
  await assert.rejects(x.assign(), /Paseo did not say whether api has a chat, so nothing was sent/);
  assert.equal(x.chats().length, 1);
  assert.equal(x.got("A-002"), 0);
});

test("a deactivated member's archived chat stays archived", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "staff", { action: "deactivate", member: "api", reason: "no work" });
  x.api.archivedAt = "2026-12-23";
  await assert.rejects(x.assign(), /deactivating|inactive/);
  assert.ok(x.api.archivedAt);
  assert.equal(x.api.reloads, undefined);
});

test("a clone's archived chat is not brought back", async (t) => {
  const x = await team(t);
  await x.assign({ clone: true, ask: "read a.ts" });
  const clone = x.seat("api-clone1") as Agent & { reloads?: number };
  clone.archivedAt = "2026-12-23";
  await x.assign({ seat: "api-clone1", ask: "read b.ts", follow_up: "A-002" }).catch(() => undefined);
  assert.ok(clone.archivedAt);
  assert.equal(clone.reloads, undefined);
});
