import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { doing, questionCard } from "../client/status.ts";
import { needsUser, question } from "../server/asks.ts";
import { identityOf, openTeam, readRoster } from "../server/team.ts";
import { request, settle, setUp } from "./paseo.ts";

const MIN = 60_000;

async function team(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T12:00:00Z") });
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login" });
  const api = x.seat("api");
  const me = (who: typeof api) => identityOf(who.metadata)!;
  x.watch.add(x.root);
  x.watch.turnStarted(api.id, me(api));
  const board = () => openTeam(x.root)!;
  const roster = async () => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  const end = async (who: typeof api, done = true) => { x.watch.turnEnded(who.id, me(who), false, undefined, done); await settle(); await settle(); };
  const look = async (minutes: number) => { for (let i = 0; i < minutes; i++) { t.mock.timers.tick(MIN); await x.watch.look(); } await settle(); };
  /** The user writes to the supervisor, or to another member, a minute from now. */
  const write = async (who = sup) => { t.mock.timers.tick(MIN); x.written.push({ text: "Please use the other port for this", at: new Date().toISOString() }); who.updatedAt = new Date().toISOString(); };
  const told = (what: RegExp) => x.notes.filter((n) => what.test(n.title));
  return { ...x, sup, api, board, roster, end, look, write, told };
}
type Team = Awaited<ReturnType<typeof team>>;
const row = (x: Team, id: string) => x.board().rows().find((r) => r.id === id)!;

test("the supervisor's question is shown and notified once its turn ends, and goes when the user writes", async (t) => {
  const x = await team(t);
  const reply = await x.call(x.sup, "needs_user", { questions: ["Which port?", "  ", "Keep the old\nAPI?"], for: ["A-001", "A-009"] });
  assert.match(reply, /The card goes with his next message: call again/);
  assert.match(reply, /Not open, so not named: A-009\./);
  assert.equal((await x.roster()).question, null, "not while the turn goes on");
  assert.equal(x.told(/asks you/).length, 0);
  await x.end(x.sup);
  await x.end(x.sup);
  assert.deepEqual((await x.roster()).question, { lines: ["Which port?", "Keep the old API?"], members: ["api"] });
  assert.equal((await x.roster()).still, null);
  assert.deepEqual(x.told(/asks you/).map((n) => [n.title, n.body]), [["shop: the supervisor asks you", "Which port?\nKeep the old API?"]]);
  const sup = (await x.roster()).members[0];
  assert.equal(doing(sup, await x.roster()).text, "waits for you");
  await x.write();
  assert.equal((await x.roster()).question, null);
  await x.look(1);
  assert.equal(question(x.board()), undefined);
});

test("a member the question is about waits for the user's answer, and writing to it answers too", async (t) => {
  const x = await team(t);
  await x.call(x.api, "report", { status: "needs_input", question: "Which port?" });
  await x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ["A-001"] });
  await x.end(x.sup);
  const roster = await x.roster();
  assert.equal(doing(roster.members.find((m) => m.name === "api")!, roster).text, "needs input, waits for your answer");
  await x.write(x.api);
  assert.equal((await x.roster()).question, null);
});

test("the question goes when it is withdrawn, its work is closed, or the supervisor gives work on it", async (t) => {
  const x = await team(t);
  const ask = () => x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ["A-001"] });
  await ask();
  await x.call(x.sup, "needs_user", { questions: [] });
  assert.equal(question(x.board()), undefined);
  await ask();
  await x.call(x.sup, "assign", { seat: "web", ask: "Something else" });
  assert.ok(question(x.board()), "other work leaves it");
  await x.call(x.sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use port 80" });
  assert.equal(question(x.board()), undefined);
  await ask();
  await x.call(x.sup, "close", { assignment: "A-001", outcome: "cancelled" });
  assert.equal(question(x.board()), undefined);
});

test("a question asked again while its card stands keeps it and notifies no second time; after he wrote, it is a new one", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "assign", { seat: "web", ask: "Add logout" });
  const ask = (ids = ["A-001", "A-002"]) => x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ids });
  await ask();
  await x.end(x.sup);
  const first = x.told(/asks you/).length;
  assert.equal(first, 1);
  t.mock.timers.tick(MIN);
  await ask(["a-002", "A-001"]);
  assert.ok((await x.roster()).question, "the card stays");
  await x.end(x.sup);
  await x.look(2);
  assert.ok((await x.roster()).question);
  assert.equal(x.told(/asks you/).length, 1);
  await x.write();
  t.mock.timers.tick(MIN);
  await ask();
  await x.end(x.sup);
  assert.deepEqual((await x.roster()).question?.lines, ["Which port?"]);
  assert.equal(x.told(/asks you/).length, 2);
  await x.look(2);
  assert.ok((await x.roster()).question, "the new card is not taken back for what he wrote before it");
});

test("a turn's end does not show what the next turn has asked meanwhile", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "needs_user", { questions: ["First?"] });
  let release!: () => void;
  const read = new Promise<void>((done) => { release = done; });
  let held = false;
  x.fail.page = async (_: unknown, entries: any[]) => { if (!held) { held = true; await read; } return { entries }; };
  x.sup.updatedAt = "a later state";
  await x.end(x.sup);
  assert.ok(held, "the turn's end is still reading the chat");
  x.watch.turnStarted(x.sup.id, identityOf(x.sup.metadata)!);
  t.mock.timers.tick(MIN);
  await x.call(x.sup, "needs_user", { questions: ["Second?"] });
  release();
  await settle();
  await settle();
  assert.equal((await x.roster()).question, null);
  assert.equal(x.told(/asks you/).length, 0);
  await x.end(x.sup);
  assert.deepEqual((await x.roster()).question?.lines, ["Second?"]);
  assert.deepEqual(x.told(/asks you/).map((n) => n.body), ["Second?"]);
});

test("the same words after their card has stopped standing are a new question", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ["A-001"] });
  await x.end(x.sup);
  await x.call(x.sup, "close", { assignment: "A-001", outcome: "cancelled" });
  t.mock.timers.tick(MIN);
  await x.call(x.sup, "needs_user", { questions: ["Which port?"] });
  await x.end(x.sup);
  assert.deepEqual((await x.roster()).question?.lines, ["Which port?"]);
  assert.equal(x.told(/asks you/).length, 2);
});

test("a member's first message is not the user writing to it", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ["A-001"] });
  await x.end(x.sup);
  for (const first of ['You are the "api" seat on the "shop" team.', 'You are a temporary clone of the "api" seat on the "shop" team.', 'You are a temporary copy of the "api" seat on the "shop" team.']) {
    t.mock.timers.tick(MIN);
    x.written.push({ text: first, at: new Date().toISOString() });
    x.api.updatedAt = new Date().toISOString();
    await x.look(1);
    assert.ok((await x.roster()).question, first);
  }
});

test("open work that stands still for 5 minutes is said once, in plain words, and wakes nobody", async (t) => {
  const x = await team(t);
  await x.call(x.api, "report", { status: "needs_input", question: "Which port?" });
  await x.end(x.api);
  const before = x.sent.length;
  await x.look(4);
  assert.equal((await x.roster()).still, null);
  await x.look(3);
  const text = "Nothing is moving. api asked the supervisor something about \"Add login\". Ask the supervisor what it waits for.";
  assert.equal((await x.roster()).still?.text, text);
  await x.look(10);
  assert.deepEqual(x.told(/nothing is moving/).map((n) => n.body), [text]);
  assert.equal(x.sent.length, before, "no message");
  // Something moves, then stands again: shown again, without a second notification.
  x.api.status = "running";
  assert.equal((await x.roster()).still, null);
  await x.look(1);
  x.api.status = "idle";
  await x.look(7);
  assert.ok((await x.roster()).still);
  assert.equal(x.told(/nothing is moving/).length, 1);
  // The user writes: it goes, and a later standstill is news.
  await x.write();
  assert.equal((await x.roster()).still, null);
  await x.look(8);
  assert.equal(x.told(/nothing is moving/).length, 2);
});

test("the standstill line names two pieces of work by title, a long one cut, and counts the rest", async (t) => {
  const x = await team(t);
  const long = "Export the order list as a file that a spreadsheet opens without any trouble, with one row for every order of the year".padEnd(120, ".");
  await x.call(x.sup, "assign", { seat: "web", summary: long, ask: "Export" });
  await x.call(x.sup, "assign", { seat: "web", summary: "Add the page", ask: "Page" });
  await x.call(x.sup, "assign", { seat: "web", summary: "Then the tests", ask: "Tests", after: ["A-001"] });
  await x.call(x.api, "report", { assignment: "A-001", status: "done", result: "added" });
  await x.end(x.api);
  await x.end(x.sup, false);
  await x.look(7);
  const text = (await x.roster()).still!.text;
  assert.match(text, /^Nothing is moving\. api finished "Add login", and the supervisor has not checked it\. web stopped without a result on "Export the order list[^"]{20,45}…"\. And 2 more\. Ask the supervisor what it waits for\.$/);
  assert.deepEqual(x.told(/nothing is moving/).map((n) => n.body), [text]);
});

test("a member the question names reads that it waits for the user, also when it sent no report", async (t) => {
  const x = await team(t);
  await x.end(x.api);
  x.watch.turnStarted(x.api.id, identityOf(x.api.metadata)!);
  await x.end(x.api);
  const api = async () => { const r = await x.roster(); return doing(r.members.find((m) => m.name === "api")!, r).text; };
  assert.equal(await api(), "silent");
  await x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ["A-001"] });
  await x.end(x.sup);
  assert.equal(await api(), "waits for your answer");
});

test("the count beside the team is the number of cards under Needs you", async (t) => {
  const x = await team(t);
  const counted = async () => {
    const r = await x.roster();
    const cards = r.requests.length + (r.skips?.length ?? 0) + (r.interrupted ? 1 : 0) + (questionCard(r) ? 1 : 0);
    const count = await needsUser(x.paseo, x.root, x.board(), { approvals: r.requests.length, skips: r.skips?.length ?? 0, asks: 0, watch: x.watch, compactor: x.compactor });
    assert.equal(count, cards || (r.still ? 1 : 0));
    return count;
  };
  await x.end(x.api);
  assert.equal(await counted(), 0);
  await x.look(7);
  assert.equal(await counted(), 1, "the standstill line");
  x.sup.status = "running";
  assert.equal(await counted(), 0, "something moves");
  x.sup.status = "idle";
  await x.call(x.sup, "needs_user", { questions: ["Which port?"] });
  await x.end(x.sup);
  assert.equal(await counted(), 1, "the question");
  x.api.pendingPermissions.push({ ...request("git push origin main"), id: "p" });
  await x.approvals.consider(x.paseo, x.api.id, "p");
  assert.equal((await x.roster()).requests.length, 1);
  assert.equal(await counted(), 1, "the approval, not also the question behind it");
});

test("no standstill while something runs, is queued, or already asks the user, nor for time away", async (t) => {
  const x = await team(t);
  const none = async (why: string) => {
    await x.look(7);
    assert.equal((await x.roster()).still, null, why);
    assert.equal(x.told(/nothing is moving/).length, 0, why);
  };
  x.api.backgroundWork = { count: 1 };
  await none("background work");
  delete x.api.backgroundWork;
  x.api.queue.push({ id: "q", text: "later", state: "queued" });
  await none("a queued message");
  x.api.queue.length = 0;
  x.api.pendingPermissions.push({ ...request("git push origin main"), id: "p" });
  await none("a request for the user");
  x.api.pendingPermissions.length = 0;
  await x.look(1);
  t.mock.timers.tick(60 * MIN);
  await x.look(1);
  assert.equal((await x.roster()).still, null, "the hour away does not count");
});

test("no standstill for a team the user stopped, or with nothing open but an fyi", async (t) => {
  const x = await team(t);
  x.watch.turnEnded(x.sup.id, identityOf(x.sup.metadata)!, true);
  await x.look(8);
  assert.equal(x.told(/nothing is moving/).length, 0, "stopped");
  x.watch.turnStarted(x.sup.id, identityOf(x.sup.metadata)!);
  await x.call(x.sup, "close", { assignment: "A-001", outcome: "cancelled" });
  await x.call(x.sup, "assign", { seat: "web", ask: "The port is 81", type: "fyi" });
  await x.look(8);
  assert.equal(x.told(/nothing is moving/).length, 0, "an fyi is no work");
});

test("the question goes with work linked by of, and with a follow-up to work that has not started", async (t) => {
  const x = await team(t);
  const ask = (id: string) => x.call(x.sup, "needs_user", { questions: ["Which port?"], for: [id] });
  await ask("A-001");
  await x.call(x.sup, "assign", { seat: "web", ask: "Add the page", of: "A-001" });
  assert.equal(question(x.board()), undefined);
  await x.call(x.sup, "assign", { seat: "web", ask: "Then the tests", after: ["A-001"] });
  await ask("A-003");
  await x.call(x.sup, "assign", { seat: "web", follow_up: "A-003", ask: "On port 80" });
  assert.equal(question(x.board()), undefined);
});

test("a turn between two looks starts the five minutes anew", async (t) => {
  const x = await team(t);
  await x.call(x.api, "report", { status: "needs_input", question: "Which port?" });
  await x.end(x.api);
  await x.look(4);
  x.watch.turnStarted(x.api.id, identityOf(x.api.metadata)!);
  await x.end(x.api);
  await x.look(3);
  assert.equal((await x.roster()).still, null);
});

test("work only scheduled after what the question is about is no answer to it, whether it starts now or waits", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "assign", { seat: "web", ask: "Add the page" });
  await x.call(x.sup, "needs_user", { questions: ["Which port?"], for: ["A-001", "A-002"] });
  await x.call(x.sup, "assign", { seat: "web", ask: "Then the tests", after: ["A-001"] });
  assert.ok(question(x.board()), "it waits");
  await x.call(x.seat("web"), "report", { assignment: "A-002", status: "done", result: "added" });
  await x.call(x.sup, "close", { assignment: "A-002" });
  assert.match(await x.call(x.sup, "assign", { seat: "web", ask: "And the docs", after: ["A-002"] }), /sent to web|started web/);
  assert.ok(question(x.board()), "it started");
});

test("an fyi takes no events", async (t) => {
  const x = await team(t);
  await assert.rejects(x.call(x.sup, "assign", { seat: "web", ask: "The port is 81", type: "fyi", events: ["E-1"] }), /An fyi settles no event/);
});

test("the question waits behind an approval, a skipped push and a trigger card", () => {
  const question = { lines: ["Which port?"], members: [] };
  assert.deepEqual(questionCard({ requests: [], question }), question);
  for (const higher of [{ requests: [{} as never] }, { requests: [], skips: [{} as never] }, { requests: [], asks: [{} as never] }]) assert.equal(questionCard({ ...higher, question }), undefined);
});

test("an fyi closes once the turn that read it has ended, and what waited for it starts", async (t) => {
  const x = await team(t);
  const given = await x.call(x.sup, "assign", { seat: "web", ask: "The port is 81", type: "fyi" });
  assert.match(given, /it closes by itself once read/);
  await x.call(x.sup, "assign", { seat: "web", ask: "Add the page", after: ["A-002"] });
  const web = x.seat("web");
  await x.end(web, false);
  assert.equal(row(x, "A-002").status, "open", "a failed turn read nothing");
  web.queue.push({ id: "q", text: "[type: fyi] [assignment: A-002 r1] [depth: quick]", state: "queued" });
  await x.end(web);
  assert.equal(row(x, "A-002").status, "open", "still queued");
  web.queue.length = 0;
  web.status = "running";
  await x.end(web);
  assert.equal(row(x, "A-002").status, "open", "a turn that began meanwhile may be reading it");
  web.status = "idle";
  const before = x.sent.filter((s) => s.to === "supervisor").length;
  await x.end(web);
  assert.equal(row(x, "A-002").status, "done: read");
  assert.equal(row(x, "A-003").status, "open");
  assert.equal(x.sent.filter((s) => s.to === "supervisor").length, before, "no message about it");
  assert.equal(await x.call(x.sup, "close", { assignment: "A-002" }), "A-002 is already closed: it was read.");
});
