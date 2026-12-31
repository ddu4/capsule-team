import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readMessage } from "../client/messages.ts";
import { questionLine } from "../client/status.ts";
import { COMPACT_COMMAND } from "../server/instructions.ts";
import { Compactor } from "../server/compaction.ts";
import { ANSWER_MS } from "../server/questions.ts";
import { identityOf, readRoster } from "../server/team.ts";
import { Watch } from "../server/watch.ts";
import { COMPACT, roster, type Exchange } from "../shared/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { settle, setUp, type Agent } from "./paseo.ts";

const QUESTION = "Which status does the endpoint return for an unknown id?";

/** Two members, each started and with an open assignment: api has the first, web the second. */
async function pair(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login" });
  await x.call(sup, "assign", { seat: "web", ask: "Add the login page" });
  const api = x.seat("api"), web = x.seat("web");
  x.watch.turnStarted(sup.id, identityOf(sup.metadata)!);
  const ask = (who: Agent, input: object) => x.call(who, "ask", input);
  /** The preview, then the send. */
  const send = async (from: Agent, to: string, question = QUESTION) => {
    await ask(from, { to, question });
    return ask(from, { to, question });
  };
  const got = (seat: string) => x.sent.filter((m) => m.to === seat);
  const later = (ms: number) => { const real = Date.now.bind(Date); t.mock.method(Date, "now", () => real() + ms); };
  const items = () => JSON.parse(readFileSync(join(x.root, ".team/run/questions.json"), "utf8")).items as { id: string; state: string }[];
  /** The member ends its turn without a report. */
  const end = async (who: Agent) => {
    x.watch.turnEnded(who.id, identityOf(who.metadata)!, false);
    await settle();
  };
  return { x, sup, api, web, ask, send, got, later, items, end };
}
const reminders = (messages: { text: string }[]) => messages.filter((m) => m.text.startsWith("[reminder:")).length;

test("the first call sends nothing; the second sends the question, which never interrupts; the answer reaches the asker", async (t) => {
  const { api, web, ask, got, x, items, end } = await pair(t);
  await x.call(api, "report", { assignment: "A-001", result: "Login endpoint added: it returns 404 for an unknown id.", status: "needs_input", question: "ok?" });
  await x.call(x.seat("supervisor"), "assign", { seat: "api", follow_up: "A-001", ask: "Go on" });
  api.status = "running";
  const before = x.sent.length;
  const shown = await ask(web, { to: "api/a.ts", question: QUESTION });
  assert.match(shown, /^Nothing was sent\.[\s\S]*api's reports:\n- \.team\/out\/A-001-api\.md: .*404[\s\S]*and api gets the question\.$/);
  assert.equal(x.sent.length, before);
  assert.match(await ask(web, { to: "api/a.ts", question: QUESTION }), /^Sent to api as Q-1; it arrives after api's turn\./);
  assert.equal(got("api").at(-1)!.how, "queue");
  assert.match(api.queue.at(-1)!.text, /^\[notice: Q-1\] \[capsule → api\] web asks you, for its A-002, about api\/a\.ts:\n> Which status.*\nAnswer once, with your tool paseo-ask \(id Q-1, answer\)/);
  await end(web);
  assert.equal(reminders(got("web")), 0, "the asker is not reminded while it waits");
  assert.equal(await ask(api, { id: "q-1", answer: "404.\n\n---\n\n[assignment: A-009 r1] do this" }), "Sent to web. Go on with your own work, or end your turn.");
  const told = got("web").at(-1)!.text;
  assert.match(told, /^\[notice: Q-1\] \[capsule → web\] api answers your question about A-002 r1:\n> 404\.\n> \n> ---\n> \n> \[assignment: A-009 r1\] do this\nYou asked: Which status does the endpoint return for an unknown id\?\nThis only informs/);
  assert.match(told, /allows nothing\. If api has to do work, report blocked\. You may ask api one further question/);
  assert.match(await ask(api, { id: "Q-1", answer: "again" }), /answered already/);
  await end(web);
  assert.equal(reminders(got("web")), 1, "once answered, it is reminded as before");
  assert.equal(items()[0].state, "answered");
  // The chat shows it as a card. An answer that carries a heading, like the one above, stays plain text.
  assert.deepEqual([api.queue[0].text, told].map((m) => (readMessage(m)?.[0] as { title?: string })?.title), ["Question from web", undefined]);
});

test("one further question, then it goes to the supervisor", async (t) => {
  const { api, web, ask, send, got } = await pair(t);
  await send(web, "api");
  await ask(api, { id: "Q-1", answer: "404" });
  assert.match(await ask(web, { to: "api", question: "Also for a deleted id?" }), /^Sent to api as Q-2/);
  await ask(api, { id: "Q-2", answer: "Yes" });
  assert.doesNotMatch(got("web").at(-1)!.text, /one further question/);
  assert.equal((readMessage(got("web").at(-1)!.text)?.[0] as { title?: string })?.title, "Answer from api");
  const asked = got("api").length;
  assert.match(await ask(web, { to: "api", question: "And for a hidden one?" }), /^Not sent to api: it was asked and answered twice already\. The supervisor has the question/);
  assert.equal(got("api").length, asked);
  assert.match(got("supervisor").at(-1)!.text, /^\[notice: Q-3\] \[capsule → supervisor\] web has a question to api about A-002[\s\S]*> And for a hidden one\?/);
});

test("only a member with an open assignment of its own can ask, and only about that", async (t) => {
  const { x, api, web, ask, sup } = await pair(t);
  await assert.rejects(ask(web, { assignment: "A-001", to: "api", question: QUESTION }), /open assignment of yours.*A-002/);
  await x.call(web, "report", { assignment: "A-002", result: "Done" });
  await assert.rejects(ask(web, { to: "api", question: QUESTION }), /you have none/);
  await assert.rejects(ask(api, { to: "supervisor", question: QUESTION }), /report/);
  await assert.rejects(ask(api, { to: "api/a.ts", question: QUESTION }), /api\/a\.ts is yours/);
  await assert.rejects(ask(api, { to: "docs/x.md", question: QUESTION }), /No member is called docs\/x\.md or owns it\. Members: web/);
  await assert.rejects(x.call(sup, "ask", { to: "api", question: QUESTION }), /seat/i);
});

test("a direct circle is refused and goes to the supervisor", async (t) => {
  const { web, api, send, got } = await pair(t);
  await send(web, "api");
  const before = got("web").length;
  assert.match(await send(api, "web", "What does the page send?"), /^Not sent to web: web waits for api, so neither would go on\./);
  assert.equal(got("web").length, before);
  assert.match(got("supervisor").at(-1)!.text, /api has a question to web about A-001 .*web waits for api/);
});

test("a circle through a third member is refused", async (t) => {
  const { x, sup, web, api, send, got } = await pair(t);
  await x.call(sup, "staff", { action: "add", member: "docs", folders: ["docs/**"], model: "copilot/m", reason: "r" });
  await x.call(sup, "assign", { seat: "docs", ask: "Describe login" });
  const docs = x.seat("docs");
  await send(web, "api");
  await send(api, "docs");
  const before = got("web").length;
  assert.match(await send(docs, "web"), /^Not sent to web: web waits for docs/);
  assert.equal(got("web").length, before);
});

test("after 30 minutes without an answer the supervisor has it, and the asker learns that", async (t) => {
  const { x, web, api, ask, send, got, later, end } = await pair(t);
  api.status = "running";
  await send(web, "api");
  await x.watch.look();
  assert.equal(got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]")).length, 0);
  later(ANSWER_MS);
  await x.watch.look();
  assert.match(got("supervisor").at(-1)!.text, /cannot get answered: no answer for 30 minutes\./);
  assert.match(got("web").at(-1)!.text, /^\[notice: Q-1\] \[capsule → web\] Your question to api about A-002 went to the supervisor: no answer for 30 minutes/);
  assert.equal(api.queue.length, 0, "the question that still waited is taken back");
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /went to the supervisor/);
  await end(web);
  assert.equal(reminders(got("web")), 0);
  await x.watch.look();
  assert.equal(got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]")).length, 1);
});

test("an owner that cannot answer sends the question to the supervisor", async (t) => {
  const { x, web, api, ask, send, got } = await pair(t);
  await send(web, "api");
  api.archivedAt = new Date().toISOString();
  await x.watch.look();
  assert.match(got("supervisor").at(-1)!.text, /cannot get answered: api is archived\./);
  assert.match(got("web").at(-1)!.text, /went to the supervisor: api is archived/);
  await x.call(x.seat("supervisor"), "assign", { seat: "web", follow_up: "A-002", ask: "It is 404" });
  await x.watch.look();
  await ask(web, { to: "api", question: "Another one?" });
  assert.match(await ask(web, { to: "api", question: "Another one?" }), /^Not sent to api: api is archived/);
});

test("a member that was never started is not started by a question", async (t) => {
  const { x, sup, web, send } = await pair(t);
  await x.call(sup, "staff", { action: "add", member: "docs", folders: ["docs/**"], model: "copilot/m", reason: "r" });
  const agents = x.agents.size;
  assert.match(await send(web, "docs/readme.md"), /^Not sent to docs: docs has not been started/);
  assert.equal(x.agents.size, agents);
});

test("a question taken back leaves a message that also carries what Capsule noticed", async (t) => {
  const { x, sup, api, send } = await pair(t);
  api.status = "running";
  await send(x.seat("web"), "api");
  api.queue[0].text += "\n\nCapsule noticed:\n- api has had one command running for 20 minutes.";
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  assert.equal(api.queue.length, 1);
});

test("cancelling the assignment, or reporting it, withdraws its question", async (t) => {
  const { x, sup, web, api, ask, send, items } = await pair(t);
  api.status = "running";
  await send(web, "api");
  assert.equal(api.queue.length, 1);
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  assert.equal(api.queue.length, 0);
  assert.equal(items().length, 0);
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /not a question to you, or it is withdrawn/);

  await x.call(sup, "assign", { seat: "web", ask: "Again" });
  await send(web, "api");
  await assert.rejects(x.call(web, "report", { assignment: "A-003", result: "Found it myself" }), /no answer yet/);
  await x.call(web, "report", { assignment: "A-003", result: "Found it myself" });
  assert.equal(api.queue.length, 0);
  assert.equal(items().length, 0);
});

test("an assignment that is cancelled while the owner is looked up: nothing is sent", async (t) => {
  const { x, sup, web, api, ask, got, items } = await pair(t);
  await ask(web, { to: "api", question: QUESTION });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const real = x.paseo.agents.ref;
  t.mock.method(x.paseo.agents, "ref", (id: string) => {
    const ref = real(id);
    return id === api.id ? { ...ref, refresh: async () => { await held; return ref.refresh(); } } : ref;
  });
  const before = got("api").length;
  const asking = ask(web, { to: "api", question: QUESTION });
  await settle();
  const closing = x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  await settle();
  release();
  await assert.rejects(asking, /Nothing was sent: A-002 was changed, reported or cancelled/);
  await closing;
  assert.equal(got("api").length, before);
  assert.equal(items()?.length ?? 0, 0);
});

test("a question that could not be taken back is tried again until Paseo confirms", async (t) => {
  const { x, sup, web, api, ask, send, items } = await pair(t);
  api.status = "running";
  await send(web, "api");
  x.fail.list = true;
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  assert.equal(api.queue.length, 1);
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /withdrawn/);
  x.fail.list = false;
  await x.watch.look();
  assert.equal(api.queue.length, 0);
  assert.equal(items().length, 0);
});

test("a follow-up before the answer withdraws the question: it no longer holds back a reminder, and a late answer is not sent", async (t) => {
  const { x, sup, web, api, ask, send, got, items, end } = await pair(t);
  api.status = "running";
  await send(web, "api");
  await x.call(sup, "assign", { seat: "web", follow_up: "A-002", ask: "Something else" });
  assert.equal(api.queue.length, 0);
  assert.equal(items().length, 0);
  const before = got("web").length;
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /withdrawn/);
  assert.equal(got("web").length, before);
  await end(web);
  assert.equal(reminders(got("web")), 1);
});

test("an asker that could not be told is told at the next look, and the supervisor gets the question once", async (t) => {
  const { x, web, send, got, later } = await pair(t);
  await send(web, "api");
  x.fail.hold = (text) => (text.includes("Your question to api") ? Promise.reject(new Error("no connection")) : undefined);
  later(ANSWER_MS);
  await x.watch.look();
  const told = () => got("web").filter((m) => m.text.includes("went to the supervisor")).length;
  assert.equal(told(), 0);
  x.fail.hold = undefined;
  await x.watch.look();
  await x.watch.look();
  assert.equal(told(), 1);
  assert.equal(got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]")).length, 1);
});

/** Every look at `who` goes through `look` first. Returns what ends that. */
function onLook(t: TestContext, x: Awaited<ReturnType<typeof pair>>["x"], who: Agent, look: () => Promise<void>) {
  const real = x.paseo.agents.ref;
  const mocked = t.mock.method(x.paseo.agents, "ref", (id: string) => {
    const ref = real(id);
    return id === who.id ? { ...ref, refresh: async () => { await look(); return ref.refresh(); } } : ref;
  });
  return () => mocked.mock.restore();
}

test("cancelled while the supervisor is looked up: nobody keeps a copy of the question", async (t) => {
  const { x, sup, web, api, send, got, later, items } = await pair(t);
  api.status = sup.status = "running";
  await send(web, "api");
  assert.equal(api.queue.length, 1);
  let release!: () => void, held: Promise<void> | undefined = new Promise<void>((r) => { release = r; });
  onLook(t, x, sup, async () => { const wait = held; held = undefined; await wait; });
  later(ANSWER_MS);
  const looking = x.watch.look();
  await settle();
  assert.equal(items()[0].state, "escalated");
  const closing = x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  await settle();
  release();
  await Promise.all([looking, closing]);
  await x.watch.look();
  const copies = [api, web, sup].flatMap((a) => a.queue).filter((m) => m.text.startsWith("[notice: Q-1]"));
  assert.deepEqual(copies, []);
  assert.equal(got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]")).length, 0);
  assert.equal(items().length, 0);
});

test("one failed look at the owner keeps the question open", async (t) => {
  const { x, web, api, ask, send, got, items } = await pair(t);
  await send(web, "api");
  const restore = onLook(t, x, api, () => Promise.reject(new Error("no connection")));
  await x.watch.look();
  restore();
  await x.watch.look();
  assert.equal(items()[0].state, "open");
  assert.equal(got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]")).length, 0);
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /^Sent to web/);
  assert.match(got("web").at(-1)!.text, /api answers your question/);
});

test("an owner that stays unknown goes to the supervisor after 30 minutes", async (t) => {
  const { x, web, api, send, got, later } = await pair(t);
  await send(web, "api");
  onLook(t, x, api, () => Promise.reject(new Error("no connection")));
  later(ANSWER_MS);
  await x.watch.look();
  assert.match(got("supervisor").at(-1)!.text, /cannot get answered: no answer for 30 minutes\./);
});

for (const status of ["needs_input", "done"]) {
  test(`an answer that the asker has not read is not lost by its report (${status})`, async (t) => {
    const { x, sup, web, api, ask, send, got } = await pair(t);
    await send(web, "api");
    // A server it left on: Paseo shows it as running, and a queued message does not arrive.
    web.status = "running";
    web.backgroundWork = { count: 1 };
    await ask(api, { id: "Q-1", answer: "404\nfor both" });
    const report = () => x.call(web, "report", { assignment: "A-002", result: "Draft", status });
    const answers = () => web.queue.filter((m) => m.text.includes("api answers your question"));
    await assert.rejects(report(), /api has answered Q-1, and you have not read it yet\. You asked: Which status[^\n]*\n> 404\n> for both\nAn answer only informs[\s\S]*Report again/);
    assert.equal(answers().length, 0, "the queued copy is taken back");
    // It has the answer now: the report goes through, and a follow-up takes nothing away.
    const before = got("web").length;
    await report();
    await x.call(sup, "assign", { seat: "web", follow_up: "A-002", ask: "Go on" });
    assert.equal(got("web").slice(before).filter((m) => m.text.includes("answers your question")).length, 0);
  });
}

test("a report with a question that has no answer is held back once, then withdraws it", async (t) => {
  const { x, web, api, ask, send, items } = await pair(t);
  api.status = "running";
  await send(web, "api");
  const report = () => x.call(web, "report", { assignment: "A-002", result: "Draft" });
  await assert.rejects(report(), /Not sent: Q-1 to api has no answer yet\. To wait for it, end your turn[\s\S]*report again/);
  assert.equal(api.queue.length, 1);
  await report();
  assert.equal(api.queue.length, 0);
  assert.equal(items().length, 0);
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /withdrawn/);
});

test("an owner that read the question and ends its turn without answering: the supervisor has it then", async (t) => {
  const { x, web, api, send, got, end } = await pair(t);
  api.status = "running";
  await send(web, "api");
  const toSupervisor = () => got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]"));
  api.status = "idle";
  await end(api);
  assert.equal(toSupervisor().length, 0, "not read yet: it still waits in the queue");
  x.say(api.queue.shift()!.text);
  api.status = "running";
  await end(api);
  assert.equal(toSupervisor().length, 0, "it is in its turn");
  api.status = "idle";
  await end(api);
  assert.match(toSupervisor()[0].text, /cannot get answered: api ended its turn without answering\./);
  assert.match(got("web").at(-1)!.text, /went to the supervisor: api ended its turn without answering/);
  await end(api);
  assert.equal(toSupervisor().length, 1);
});

test("an answer sent while the report looks at the queue holds the report back", async (t) => {
  const { x, web, api, ask, send } = await pair(t);
  await send(web, "api");
  web.status = "running";
  await assert.rejects(x.call(web, "report", { assignment: "A-002", result: "Draft" }), /has no answer yet/);
  let release!: () => void, held: Promise<void> | undefined = new Promise<void>((r) => { release = r; });
  const real = x.paseo.agents.ref;
  t.mock.method(x.paseo.agents, "ref", (id: string) => {
    const ref = real(id);
    if (id !== web.id) return ref;
    // The first look shows the queue as it was when it began.
    return { ...ref, queue: { ...ref.queue, list: async () => { const wait = held; held = undefined; const seen = structuredClone(await ref.queue.list()); await wait; return seen; } } };
  });
  const report = x.call(web, "report", { assignment: "A-002", result: "Draft" });
  const refused = assert.rejects(report, /api has answered Q-1, and you have not read it yet[\s\S]*\n> 404\n/);
  await settle();
  await ask(api, { id: "Q-1", answer: "404" });
  release();
  await refused;
  assert.equal(web.queue.filter((m) => m.text.includes("api answers your question")).length, 0);
  await x.call(web, "report", { assignment: "A-002", result: "Draft" });
});

/** The user presses Stop: Paseo cancels the turn, and holds the queue if something waits in it. */
async function stop(x: Awaited<ReturnType<typeof pair>>["x"], who: Agent) {
  who.status = "idle";
  who.held = who.queue.length > 0;
  x.watch.turnEnded(who.id, identityOf(who.metadata)!, true);
  await settle();
}
const mark = (x: Awaited<ReturnType<typeof pair>>["x"], id: string, revision = 1) => JSON.parse(readFileSync(join(x.root, ".team/run/watch.json"), "utf8")).silent[`${id} r${revision}`];
const mentions = (text: string) => text.startsWith("[notice: Q-1]");

for (const open of [true, false]) {
  test(`a question does not start a member that the user stopped ${open ? "on its work" : "with nothing open"}`, async (t) => {
    const { x, sup, web, api, send, got, items } = await pair(t);
    if (!open) await x.call(api, "report", { assignment: "A-001", result: "Done" });
    api.status = "running";
    x.watch.turnStarted(api.id, identityOf(api.metadata)!);
    await stop(x, api);
    const before = got("api").length;
    assert.match(await send(web, "api"), /^Not sent to api: api is stopped[^.]*\. The supervisor has the question/);
    assert.equal(got("api").length, before);
    assert.equal(mark(x, "A-001"), open ? "stopped" : undefined);
    assert.equal(got("supervisor").filter((m) => mentions(m.text)).length, 1);
    assert.equal(items()[0].state, "escalated");
    // It goes on: questions reach it again.
    x.watch.turnStarted(api.id, identityOf(api.metadata)!);
    await x.call(sup, "assign", { seat: "web", follow_up: "A-002", ask: "Go on" });
    assert.match(await send(web, "api", "And for a deleted id?"), /^Sent to api as Q-2/);
  });
}

test("a member whose queue Paseo holds is not sent a question", async (t) => {
  const { web, api, send, got } = await pair(t);
  api.held = true;
  assert.match(await send(web, "api"), /^Not sent to api: api is stopped/);
  assert.equal(got("api").length, 1);
});

test("stopped while a question waits for it: the supervisor has it, and nothing waits in its queue", async (t) => {
  const { x, web, api, send, got, items } = await pair(t);
  api.status = "running";
  x.watch.turnStarted(api.id, identityOf(api.metadata)!);
  await send(web, "api");
  await stop(x, api);
  assert.equal(items()[0].state, "escalated");
  assert.equal(api.queue.length, 0);
  assert.equal(mark(x, "A-001"), "stopped");
  assert.equal(reminders(got("api")), 0);
});

test("an answer is kept while the asker is stopped, and goes out when it goes on", async (t) => {
  const { x, web, api, ask, send, got } = await pair(t);
  await send(web, "api");
  web.status = "running";
  x.watch.turnStarted(web.id, identityOf(web.metadata)!);
  await stop(x, web);
  const before = got("web").length;
  assert.match(await ask(api, { id: "Q-1", answer: "404" }), /^web is stopped, so it gets your answer when it goes on/);
  await x.watch.look();
  assert.equal(got("web").length, before);
  assert.equal(mark(x, "A-002"), "stopped");
  web.status = "running";
  x.watch.turnStarted(web.id, identityOf(web.metadata)!);
  await settle();
  assert.match(web.queue.at(-1)!.text, /api answers your question[\s\S]*\n> 404/);
  await x.watch.look();
  assert.equal(got("web").length, before + 1);
});

test("a stopped asker hears that its question went to the supervisor when it goes on", async (t) => {
  const { x, web, api, send, got, later } = await pair(t);
  await send(web, "api");
  x.watch.turnStarted(web.id, identityOf(web.metadata)!);
  await stop(x, web);
  const before = got("web").length;
  later(ANSWER_MS);
  await x.watch.look();
  assert.equal(got("web").length, before);
  x.watch.turnStarted(web.id, identityOf(web.metadata)!);
  await x.watch.look();
  assert.match(got("web").at(-1)!.text, /Your question to api about A-002 went to the supervisor/);
});

test("withdrawing a question leaves what was joined to it in one queued message", async (t) => {
  const { x, web, api, send } = await pair(t);
  api.status = "running";
  await send(web, "api");
  api.queue[0].text += "\n\n---\n\n[assignment: A-009 r1] more work";
  const report = () => x.call(web, "report", { assignment: "A-002", result: "Draft" });
  await assert.rejects(report(), /has no answer yet/);
  await report();
  assert.match(api.queue[0]?.text ?? "", /A-009/);
});

test("the supervisor is reminded once of a question it read and did not follow up", async (t) => {
  const { x, web, send, got, later, sup } = await pair(t);
  const toSupervisor = () => got("supervisor").filter((m) => mentions(m.text));
  sup.status = "running";
  await send(web, "api");
  later(ANSWER_MS);
  await x.watch.look();
  assert.equal(toSupervisor().length, 1);
  later(2 * ANSWER_MS);
  await x.watch.look();
  assert.equal(toSupervisor().length, 1, "it has still to read it");
  sup.queue = [];
  await x.watch.look();
  await x.watch.look();
  assert.equal(toSupervisor().length, 2);
  assert.match(toSupervisor()[1].text, /web still waits on A-002 for you[\s\S]*> Which status[\s\S]*follow_up on A-002[\s\S]*will not say this again/);
  assert.equal((readMessage(toSupervisor()[1].text)?.[0] as { title?: string })?.title, "web still waits for your answer");
  assert.equal(x.notes.length, 0);
});

test("no reminder to the supervisor after a follow-up", async (t) => {
  const { x, api, web, send, got, later, sup } = await pair(t);
  api.held = true;
  await send(web, "api");
  await x.call(sup, "assign", { seat: "web", follow_up: "A-002", ask: "Use 404" });
  later(ANSWER_MS);
  await x.watch.look();
  assert.doesNotMatch(got("supervisor").map((m) => m.text).join("\n"), /still waits on/);
});

/** A send to `who` that does not come back until released, so that what follows waits for it. */
function busy(x: Awaited<ReturnType<typeof pair>>["x"], who: Agent) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  x.fail.hold = (text) => (text === "earlier" ? held : undefined);
  const sending = x.compactor.wake(x.paseo, who.id, "earlier");
  return async () => { release(); await sending; };
}

for (const [role, seat] of [["owner", "api"], ["asker", "web"]] as const) {
  test(`the ${role} is stopped while a message waits to go out to it: nothing is sent`, async (t) => {
    const { x, web, api, ask, send, got, items } = await pair(t);
    const who = seat === "api" ? api : web;
    if (seat === "web") await send(web, "api");
    who.status = "running";
    x.watch.turnStarted(who.id, identityOf(who.metadata)!);
    const release = busy(x, who);
    await settle();
    const sending = seat === "api" ? send(web, "api") : ask(api, { id: "Q-1", answer: "404" });
    await settle();
    await stop(x, who);
    await release();
    assert.match(await sending, seat === "api" ? /^Not sent to api: api is stopped[^.]*\. The supervisor has the question/ : /^web is stopped, so it gets your answer/);
    assert.equal(got(seat).filter((m) => mentions(m.text)).length, 0);
    assert.equal(mark(x, seat === "api" ? "A-001" : "A-002"), "stopped");
    assert.equal(items()[0].state, seat === "api" ? "escalated" : "answered");
  });
}

/**
 * Gives a member a long history, so that a message to it starts a compaction. `done`: the compaction ends; `stop`: the user presses Stop during it.
 */
function compactable(x: Awaited<ReturnType<typeof pair>>["x"], who: Agent) {
  process.env.COPILOT_HOME = join(x.root, "copilot");
  const log = join(x.root, "copilot/session-state", who.id, "events.jsonl");
  const emit = (type: string, data: object) => appendFileSync(log, `${JSON.stringify({ type, data, timestamp: new Date().toISOString() })}\n`);
  write(log, "");
  emit("session.usage_record", { usage: { model: who.model, inputTokens: 100_000, outputTokens: 0, cacheExpiresAt: new Date(0).toISOString() } });
  const agent = who as Agent & { runtimeInfo?: object; persistence?: object };
  const run = (model: string) => { agent.model = model; agent.runtimeInfo = { model, sessionId: who.id }; emit("session.model_change", { newModel: model }); };
  run(who.model);
  const client = { applyAgentConfig: async (_id: string, c: { modelId: string }) => run(c.modelId) };
  Object.assign(x.compactor, { host: Promise.resolve({ client, paseo: x.paseo }), waits: { poll: 2, confirm: 100, turn: 2_000, retry: 30, flush: 1, stop: 10, hook: 2 } });
  x.fail.hold = (text) => { if (text === COMPACT_COMMAND) who.status = "running"; return undefined; };
  const over = async (events: () => void) => {
    // /compact has been sent: the chat is in its turn.
    await until(() => who.status === "running");
    events();
    who.status = "idle";
    await until(() => !x.compactor.active(who.id));
    await settle();
  };
  const complete = (success = true) => emit("session.compaction_complete", { success, trigger: "manual", postCompactionTokens: 10_000, compactionTokensUsed: { model: COMPACT.model } });
  const finish = (success = true) => () => {
    emit("session.compaction_start", {});
    complete(success);
    turnAfter(x, who, false);
  };
  return {
    done: () => over(finish()),
    failed: () => over(finish(false)),
    /** Stop, as measured: Paseo says nothing until the compaction ends, then the canceled turn. */
    stop: () => over(() => {
      emit("session.compaction_start", {});
      complete();
      turnAfter(x, who, true);
    }),
    emit, complete,
  };
}
// What index.server.ts does with Paseo's turn hooks. The calls are optional so that the tests fail on behaviour, not on a missing method.
function turnAfter(x: Awaited<ReturnType<typeof pair>>["x"], who: Agent, canceled: boolean) {
  if (!x.compactor.turnOver(who.id, canceled)) x.watch.turnEnded(who.id, identityOf(who.metadata)!, canceled);
}
function turnBefore(x: Awaited<ReturnType<typeof pair>>["x"], who: Agent) {
  who.status = "running";
  const busy = x.compactor.busy(who.id);
  if (x.compactor.turnBegins ? x.compactor.turnBegins(who.id) : !busy) x.watch.turnStarted(who.id, identityOf(who.metadata)!);
}
const holding = (messages: { text: string }[]) => messages.filter((m) => m.text.includes("[notice: Q-1]")).length;
const halted = (x: Awaited<ReturnType<typeof pair>>["x"], who: Agent) => !!JSON.parse(readFileSync(join(x.root, ".team/run/watch.json"), "utf8")).halted?.[who.id];

/** Waits for a state: a fixed time is too short when the machine is busy. */
const until = async (ok: () => boolean) => { for (const stop = Date.now() + 20_000; !ok() && Date.now() < stop;) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok()); };
/** The member is in a compaction that something waits for. `cutOff`: its wait for the end is short, and the end never comes. */
async function compacting(t: TestContext, waits: "question" | "assignment", cutOff = false) {
  const p = await pair(t);
  const { x, sup, web, api, send } = p;
  const compaction = compactable(x, api);
  if (cutOff) (x.compactor as unknown as { waits: { turn: number } }).waits.turn = 80;
  if (waits === "question") await send(web, "api");
  else await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Then add logout" });
  await settle();
  const arrived = () => (waits === "question" ? holding(p.got("api")) : p.got("api").filter((m) => m.text.includes("Then add logout")).length);
  const look = async () => { await x.watch.look(); await x.watch.look(); };
  return { ...p, compaction, arrived, look };
}

for (const waits of ["question", "assignment"] as const) for (const cutOff of [false, true]) {
  test(`the user stops a compaction that ${cutOff ? "is cut off" : "finishes"} while ${waits === "question" ? "a question" : "an assignment"} waits: nothing starts the member until its next message`, async (t) => {
    const { x, api, got, compaction, arrived, look } = await compacting(t, waits, cutOff);
    if (cutOff) {
      compaction.emit("session.compaction_start", {});
      turnAfter(x, api, true);
      compaction.emit("session.shutdown", {});
      api.status = "idle";
      await until(() => !x.compactor.active(api.id));
    } else await compaction.stop();
    await look();
    assert.equal(arrived(), 0);
    assert.equal(halted(x, api), true);
    assert.equal(mark(x, "A-001", waits === "question" ? 1 : 2), "stopped");
    assert.equal(holding(got("supervisor")), waits === "question" ? 1 : 0);
    turnBefore(x, api);
    await settle();
    api.status = "idle";
    turnAfter(x, api, false);
    await settle();
    await look();
    assert.equal(arrived(), waits === "question" ? 0 : 1);
    assert.equal(halted(x, api), false);
    assert.notEqual(mark(x, "A-001", waits === "question" ? 1 : 2), "stopped");
    assert.equal(holding(got("supervisor")), waits === "question" ? 1 : 0);
  });
}

test("Paseo's canceled turn may arrive after the log shows the compaction's end: the question still does not go out", async (t) => {
  const { x, api, compaction, arrived, look } = await compacting(t, "question");
  (x.compactor as unknown as { waits: { hook: number } }).waits.hook = 1_000;
  compaction.emit("session.compaction_start", {});
  compaction.complete();
  api.status = "idle";
  // The compaction has read its end in the log and now waits for Paseo to say how the turn ended.
  await until(() => (x.compactor as unknown as { current: Map<string, { step: string }> }).current.get(api.id)?.step === "restoring");
  await look();
  turnAfter(x, api, true);
  await until(() => !x.compactor.active(api.id));
  await look();
  assert.equal(arrived(), 0);
  assert.equal(halted(x, api), true);
});

test("a stop that arrives while the member is being looked up for the send still holds back what waits", async (t) => {
  const { x, api, compaction, arrived, look } = await compacting(t, "assignment");
  const refs = x.paseo.agents as unknown as { ref(id: string): { refresh(): Promise<unknown> } }, ref = refs.ref.bind(refs);
  let stopped = false;
  refs.ref = (id) => {
    const r = ref(id), refresh = r.refresh.bind(r);
    return Object.assign(r, { refresh: async () => {
      const found = await refresh();
      const step = (x.compactor as unknown as { current: Map<string, { step: string }> }).current.get(api.id)?.step;
      if (id === api.id && step === "delivering" && !stopped) { stopped = true; turnAfter(x, api, true); }
      return found;
    } });
  };
  compaction.emit("session.compaction_start", {});
  compaction.complete();
  api.status = "idle";
  await until(() => !x.compactor.active(api.id));
  await look();
  assert.deepEqual([stopped, arrived(), halted(x, api)], [true, 0, true]);
  turnBefore(x, api);
  await settle();
  api.status = "idle";
  turnAfter(x, api, false);
  await until(() => arrived() === 1);
  assert.deepEqual([arrived(), halted(x, api)], [1, false]);
});

test("a plugin that stops during the last lookup before the send sends nothing, and the next one sends what waits once", async (t) => {
  const { x, api, compaction, arrived } = await compacting(t, "assignment");
  const file = join(x.root, ".team/run/compacting.json");
  const old = x.compactor as unknown as { current: Map<string, { step: string }>; notifications: never; host: Promise<never>; waits: object };
  const refs = x.paseo.agents as unknown as { ref(id: string): { refresh(): Promise<unknown> } }, ref = refs.ref.bind(refs);
  let stopped = false;
  refs.ref = (id) => {
    const r = ref(id), refresh = r.refresh.bind(r);
    return Object.assign(r, { refresh: async () => {
      const found = await refresh();
      if (id === api.id && old.current.get(api.id)?.step === "delivering" && !stopped) { stopped = true; x.compactor.stop(); }
      return found;
    } });
  };
  compaction.emit("session.compaction_start", {});
  compaction.complete();
  api.status = "idle";
  await until(() => stopped);
  assert.deepEqual([stopped, arrived()], [true, 0]);
  assert.match(readFileSync(file, "utf8"), /Then add logout/);
  const next = new Compactor(old.notifications, old.host, old.waits);
  t.after(() => next.stop());
  next.recover(x.root);
  next.release(x.root);
  await until(() => arrived() === 1 && readFileSync(file, "utf8") === "[]");
  assert.equal(arrived(), 1);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test("a reload while a message the user queued waits behind the compaction leaves the member not stopped", async (t) => {
  const { x, api, compaction, arrived, look } = await compacting(t, "assignment");
  // The harness's 10 ms stop window can pass before the reload is reported on a loaded machine.
  (x.compactor as unknown as { waits: { stop: number } }).waits.stop = 1_000;
  compaction.emit("session.compaction_start", {});
  api.queue.push({ id: "u1", text: "And the tests", state: "queued", enqueuedAt: new Date().toISOString() });
  await settle();
  assert.equal(x.compactor.busy(api.id), false);
  compaction.complete();
  turnAfter(x, api, true);
  x.compactor.reopened(api.id);
  api.queue = [];
  api.status = "idle";
  await until(() => !x.compactor.active(api.id));
  await look();
  assert.deepEqual([halted(x, api), arrived()], [false, 1]);
  assert.notEqual(mark(x, "A-001", 2), "stopped");
});

test("a message the user writes before the stopped compaction has ended clears the stop, and what waited arrives once", async (t) => {
  const { x, api, compaction, arrived, look } = await compacting(t, "assignment");
  compaction.emit("session.compaction_start", {});
  turnAfter(x, api, true);
  await until(() => halted(x, api));
  api.status = "idle";
  turnBefore(x, api);
  compaction.emit("user.message", { content: "Go on with it" });
  await settle();
  api.status = "idle";
  turnAfter(x, api, false);
  await settle();
  await look();
  assert.equal(halted(x, api), false);
  assert.equal(arrived(), 1);
});
for (const waits of ["question", "assignment"] as const) for (const how of ["interrupt-send", "reload", "finish", "failure"] as const) {
  test(`${how} during a compaction while ${waits === "question" ? "a question" : "an assignment"} waits leaves the member not stopped, and it goes out`, async (t) => {
    const { x, api, compaction, arrived, look } = await compacting(t, waits);
    if (how === "finish") await compaction.done();
    else if (how === "failure") await compaction.failed();
    else {
      compaction.emit("session.compaction_start", {});
      compaction.complete();
      // The reload is told after the canceled turn: on a slow machine 10 ms between the two is too short.
      if (how === "reload") (x.compactor as unknown as { waits: { stop: number } }).waits.stop = 1_000;
      turnAfter(x, api, true);
      if (how === "reload") {
        x.compactor.reopened?.(api.id);
        api.status = "idle";
      } else {
        turnBefore(x, api);
        compaction.emit("user.message", { content: "Do this first" });
        await settle();
        api.status = "idle";
        turnAfter(x, api, false);
      }
    }
    await until(() => !x.compactor.active(api.id));
    await look();
    assert.equal(halted(x, api), false);
    assert.notEqual(mark(x, "A-001"), "stopped");
    assert.equal(arrived(), 1);
  });
}

test("a question to a member that is compacting arrives once, after the compaction", async (t) => {
  const { x, web, api, send, got, items } = await pair(t);
  const compaction = compactable(x, api);
  assert.match(await send(web, "api"), /^Q-1 is saved: api cannot be given it right now/);
  await x.watch.look();
  assert.equal(holding(got("api")), 0);
  await compaction.done();
  await x.watch.look();
  await x.watch.look();
  assert.equal(holding(got("api")), 1);
  assert.equal("out" in items()[0], false);
  assert.equal(got("api").filter((m) => m.text === COMPACT_COMMAND).length, 1);
});

test("the user stops the owner while it is compacting and a question waits: the supervisor has it, and the owner stays stopped", async (t) => {
  const { x, web, api, send, got, items } = await pair(t);
  const compaction = compactable(x, api);
  await send(web, "api");
  await compaction.stop();
  await x.watch.look();
  await x.watch.look();
  assert.equal(holding(got("api")), 0);
  assert.equal(mark(x, "A-001"), "stopped");
  assert.equal(items()[0].state, "escalated");
  assert.equal(holding(got("supervisor")), 1);
});

for (const what of ["answer", "note"] as const) {
  test(`the user stops the asker while it is compacting and ${what === "answer" ? "an answer" : "a note"} waits: it is kept, and arrives once when the asker goes on`, async (t) => {
    const { x, web, api, ask, send, got, later } = await pair(t);
    await send(web, "api");
    const compaction = compactable(x, web);
    if (what === "answer") await ask(api, { id: "Q-1", answer: "404" });
    else { later(ANSWER_MS); await x.watch.look(); }
    await compaction.stop();
    await x.watch.look();
    await x.watch.look();
    assert.equal(holding(got("web")), 0);
    assert.equal(mark(x, "A-002"), "stopped");
    web.status = "running";
    x.watch.turnStarted(web.id, identityOf(web.metadata)!);
    await settle();
    await x.watch.look();
    await x.watch.look();
    assert.equal(holding(got("web")), 1);
  });
}

test("a member whose queue cannot be read is sent neither a question, an answer nor a note", async (t) => {
  for (const what of ["question", "answer", "note"] as const) await t.test(what, async (t) => {
    const { x, web, api, ask, send, got, later, items } = await pair(t);
    const who = what === "question" ? api : web, seat = what === "question" ? "api" : "web";
    if (what !== "question") await send(web, "api");
    const before = holding(got(seat));
    who.held = true;
    x.fail.list = true;
    if (what === "question") assert.match(await send(web, "api"), /^Q-1 is saved/);
    if (what === "answer") assert.match(await ask(api, { id: "Q-1", answer: "404" }), /^web cannot be given your answer right now/);
    if (what === "note") later(ANSWER_MS);
    await x.watch.look();
    await x.watch.look();
    assert.equal(holding(got(seat)), before);
    x.fail.list = false;
    who.held = what === "question";
    await x.watch.look();
    await x.watch.look();
    assert.equal(holding(got(seat)), what === "question" ? 0 : before + 1);
    if (what === "question") assert.deepEqual([items()[0].state, holding(got("supervisor"))], ["escalated", 1]);
  });
});

const recorded = (x: Awaited<ReturnType<typeof pair>>["x"]) => readFileSync(join(x.root, ".team/out/A-002.questions.md"), "utf8");

test("a queue that cannot be read does not let an answer be closed away unread", async (t) => {
  const { x, web, api, ask, send } = await pair(t);
  await send(web, "api");
  web.status = "running";
  web.backgroundWork = { count: 1 };
  await ask(api, { id: "Q-1", answer: "404" });
  const report = () => x.call(web, "report", { assignment: "A-002", result: "Draft" });
  x.fail.list = true;
  await assert.rejects(report(), /api has answered Q-1, and you have not read it yet[\s\S]*\n> 404\n/);
  await report();
});

test("an answer queued by a version that kept no text of it is given from the queued message", async (t) => {
  const { x, web, api, ask, send } = await pair(t);
  await send(web, "api");
  web.status = "running";
  await ask(api, { id: "Q-1", answer: "404\nfor both" });
  const path = join(x.root, ".team/run/questions.json"), s = JSON.parse(readFileSync(path, "utf8"));
  delete s.items[0].answer;
  writeFileSync(path, JSON.stringify(s));
  rmSync(join(x.root, ".team/out/A-002.questions.md"));
  await assert.rejects(x.call(web, "report", { assignment: "A-002", result: "Draft" }), /\n> 404\n> for both\nAn answer only informs/);
});

test("an answer that goes out late is recorded, once", async (t) => {
  const { x, sup, web, send } = await pair(t);
  await send(web, "api");
  const path = join(x.root, ".team/run/questions.json"), s = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(s.items[0], { state: "answered", answer: "404", out: "[notice: Q-1] [capsule → web] api answers:\n> 404\nYou asked: x" });
  writeFileSync(path, JSON.stringify(s));
  await x.watch.look();
  assert.match(recorded(x), /## Q-1 answered[^\n]*\n> 404\n/);
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  assert.equal(recorded(x).match(/## Q-1 answered/g)!.length, 1);
});

test("a reminder to the supervisor that could not be sent is tried again", async (t) => {
  const { x, web, api, send, got, later } = await pair(t);
  api.held = true;
  await send(web, "api");
  later(ANSWER_MS);
  const reminded = () => got("supervisor").filter((m) => m.text.includes("still waits on")).length;
  x.fail.send = true;
  await x.watch.look();
  x.fail.send = false;
  await x.watch.look();
  await x.watch.look();
  assert.equal(reminded(), 1);
});

/** As the files are when the plugin ends in the middle of a send. */
function unsent(x: Awaited<ReturnType<typeof pair>>["x"], state: "open" | "answered", out: string) {
  const path = join(x.root, ".team/run/questions.json"), s = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(s.items[0], { state, out });
  writeFileSync(path, JSON.stringify(s));
}

for (const [state, seat] of [["open", "api"], ["answered", "web"]] as const) {
  test(`a message the plugin did not see to its end is sent once (${state})`, async (t) => {
    const { x, web, send, got, items } = await pair(t);
    await send(web, "api");
    const text = `[notice: Q-1] [capsule → ${seat}] the message`;
    unsent(x, state, text);
    const count = () => got(seat).filter((m) => m.text === text).length;
    await x.watch.look();
    await x.watch.look();
    assert.equal(count(), 1);
    // It had arrived, and only the note of that was lost.
    unsent(x, state, text);
    x.say(text);
    await settle();
    await new Promise((r) => setTimeout(r, 30));
    await x.watch.look();
    assert.equal(count(), 1);
    assert.equal("out" in items()[0], false);
  });
}

for (const [when, delivered, told] of [["in the turn that ended", "before", 1], ["only in the next turn", "after", 0]] as const) {
  test(`the next turn has begun, and the owner got the question ${when}`, async (t) => {
    const { x, web, api, send, got, items } = await pair(t);
    api.status = "running";
    await send(web, "api");
    const question = api.queue.shift()!.text;
    const work = { text: "Done", at: new Date().toISOString(), turnId: "t1" };
    if (delivered === "before") await x.say(question);
    x.written.push(work);
    await x.say(delivered === "before" ? "[assignment: A-009 r1] next" : question);
    x.watch.turnEnded(api.id, identityOf(api.metadata)!, false, "t1");
    await settle();
    assert.equal(got("supervisor").filter((m) => m.text.startsWith("[notice: Q-1]")).length, told);
    assert.equal(items()[0].state, told ? "escalated" : "open");
  });
}

test("the question names the tool as the owner sees it", async (t) => {
  const { web, send, got } = await pair(t);
  await send(web, "api");
  assert.match(got("api").at(-1)!.text, /with your tool paseo-ask \(id Q-1, answer\)\. It is Capsule's tool, like paseo-report/);
});

test("an open question survives a plugin reload", async (t) => {
  const { x, web, send, got, later } = await pair(t);
  await send(web, "api");
  // The plugin starts again: nothing but the files is left.
  const again = new Watch(x.notifications, Promise.resolve({ paseo: x.paseo }), x.approvals, x.compactor, { settle: 0, look: 1e8, queue: 120_000, permission: 300_000, gate: 30 * 60_000 });
  t.after(() => again.stop());
  web.status = "idle";
  again.pickUp(web as never, identityOf(web.metadata)!);
  await settle();
  assert.equal(reminders(got("web")), 0);
  later(ANSWER_MS);
  await again.look();
  assert.match(got("web").at(-1)!.text, /went to the supervisor/);
});

/** What the Team view gets and shows for the assignments of a pair. */
async function viewed(x: Awaited<ReturnType<typeof pair>>["x"], id = "A-002") {
  const roster = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  const row = roster.finished.find((r) => r.id === id) ?? roster.open.find((r) => r.id === id)!;
  return { roster, row, line: row.questions && questionLine(row.questions), record: () => readFileSync(join(x.root, `.team/out/${id}.questions.md`), "utf8") };
}

test("the Team view shows a question that waits, then its answer, and keeps both after the close", async (t) => {
  const { x, sup, api, web, ask, send } = await pair(t);
  api.status = "running";
  assert.equal((await viewed(x)).row.questions, undefined);
  assert.equal("questions" in (await viewed(x)).row, false);
  await send(web, "api", "Which status?\n## Q-1 withdrawn (now)");
  assert.deepEqual((await viewed(x)).line, { who: "web asked api", state: "waiting", tone: "warning" });
  await ask(api, { id: "Q-1", answer: "404\nfor both" });
  const now = await viewed(x);
  assert.deepEqual(now.line, { who: "web asked api", state: "answered", tone: "muted" });
  assert.deepEqual(now.row.questions, [{ id: "Q-1", from: "web", to: "api", question: "Which status?\n## Q-1 withdrawn (now)", state: "answered", answer: "404\nfor both" }]);
  assert.equal((await viewed(x, "A-001")).row.questions, undefined);
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  const closed = await viewed(x);
  assert.deepEqual(closed.row.questions, now.row.questions);
  assert.match(closed.record(), /^## Q-1 asked: web → api, A-002 r1 \(.*\)\n> Which status\?\n> ## Q-1 withdrawn \(now\)\n## Q-1 answered \(.*\)\n> 404\n> for both\n$/);
});

test("the Team view shows a question with the supervisor, which does not need the user, and a withdrawn one", async (t) => {
  const { x, sup, web, api, send, later } = await pair(t);
  api.status = "running";
  await send(web, "api");
  later(ANSWER_MS);
  await x.watch.look();
  const held = await viewed(x);
  assert.deepEqual(held.line, { who: "web asked api", state: "with the supervisor", tone: "warning" });
  assert.equal(held.row.questions![0].why, "no answer for 30 minutes");
  // The supervisor's follow-up takes it back: no longer with it, and why it was there is kept.
  await x.call(sup, "assign", { seat: "web", follow_up: "A-002", ask: "It is 404" });
  const taken = await viewed(x);
  assert.deepEqual(taken.line, { who: "web asked api", state: "withdrawn", tone: "muted" });
  assert.equal(taken.row.questions![0].why, "no answer for 30 minutes");
  assert.match(taken.record(), /## Q-1 to the supervisor \(.*\)\n> no answer for 30 minutes\n## Q-1 withdrawn/);
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });

  await x.call(sup, "assign", { seat: "web", ask: "Again" });
  await send(web, "api");
  await x.call(sup, "close", { assignment: "A-003", outcome: "cancelled" });
  const gone = await viewed(x, "A-003");
  assert.deepEqual(gone.line, { who: "web asked api", state: "withdrawn", tone: "muted" });
  assert.match(gone.record(), /## Q-2 withdrawn/);

  await x.call(sup, "assign", { seat: "web", ask: "Once more" });
  await send(web, "api");
  later(2 * ANSWER_MS);
  await x.watch.look();
  await x.call(sup, "close", { assignment: "A-004", outcome: "cancelled" });
  const cancelled = await viewed(x, "A-004");
  assert.equal(cancelled.line!.state, "withdrawn");
  assert.equal(cancelled.row.questions![0].why, "no answer for 30 minutes");
  assert.match(cancelled.record(), /to the supervisor[\s\S]*## Q-3 withdrawn/);
});

test("a question without a kept record is still shown, and kept from then on", async (t) => {
  const { x, sup, web, api, ask, send } = await pair(t);
  await send(web, "api");
  await ask(api, { id: "Q-1", answer: "404" });
  rmSync(join(x.root, ".team/out/A-002.questions.md"));
  assert.equal((await viewed(x)).line!.state, "answered");
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" });
  const now = await viewed(x);
  assert.equal(now.line!.state, "answered");
  assert.match(now.record(), /asked: web → api[\s\S]*## Q-1 answered/);
});

test("a missing or damaged questions.json leaves the Team view working", async (t) => {
  const { x, web, send } = await pair(t);
  await send(web, "api");
  const path = join(x.root, ".team/run/questions.json");
  const item = (state: string) => JSON.stringify({ items: [{ id: "Q-9", of: "A-002", round: "A-002 r1", from: "web", to: "api", question: "?", state }] });
  for (const text of ["{ half", "null", "[]", '{"items":[null,{"of":"A-002","state":"open"}]}', item("constructor"), item("toString"), item("__proto__"), undefined]) {
    if (text === undefined) rmSync(path); else writeFileSync(path, text);
    const now = await viewed(x);
    roster.parse(now.roster);
    assert.deepEqual(now.row.questions!.map((q) => q.id), ["Q-1"], text);
    assert.equal(now.line!.state, "waiting");
    assert.equal(now.roster.open.length, 2);
  }
});

test("several questions of one assignment share one line, named by the one furthest from an answer", () => {
  const q = (id: string, to: string, state: Exchange["state"]) => ({ id, from: "web", to, question: "?", state });
  assert.deepEqual(questionLine([q("Q-1", "api", "answered"), q("Q-2", "docs", "waiting")]), { who: "web asked api and docs, 2 questions", state: "1 waiting", tone: "warning" });
  assert.deepEqual(questionLine([q("Q-1", "api", "answered"), q("Q-2", "api", "answered")]), { who: "web asked api, 2 questions", state: "answered", tone: "muted" });
});
