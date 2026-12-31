// The supervisor's two ways to reach a member that is in a turn: a follow-up now, and a cancel.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { write } from "./core/helpers/teamkit.ts";
import { resumeMessage } from "../server/instructions.ts";
import { noteSkill } from "../server/skills.ts";
import { openTeam } from "../server/team.ts";
import { news } from "../server/told.ts";
import { settle, setUp, type Agent } from "./paseo.ts";

const envelope = (id: string) => `[type: task] [assignment: ${id} r1] [depth: quick] [supervisor → api]\nAsk: x\nReply: call report with assignment ${id}, then end your turn`;
const queued = (a: Agent, text: string) => a.queue.push({ id: `u${a.queue.length}`, text, state: "queued", enqueuedAt: new Date().toISOString() });

/** api has two open assignments and is in a turn on the first. */
async function busy(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login" });
  const api = x.seat("api");
  await x.call(sup, "assign", { seat: "api", ask: "Add logout" });
  api.status = "running";
  x.written.push(envelope("A-001"));
  const to = (seat: string) => x.sent.filter((s) => s.to === seat);
  return { x, sup, api, to };
}

test("a follow-up with now interrupts the turn, once, and says what else is open", async (t) => {
  const { x, sup, api, to } = await busy(t);
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "y", now: true }), /follow_up/);
  const before = to("api").length;
  api.pendingPermissions.push({ id: "p1" });
  const said = await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use cookies", now: true });
  assert.match(said, /^A-001 interrupted api's turn and was delivered\. api was waiting for the user's answer.*tell the user\./);
  assert.equal(to("api").length, before + 1);
  const { text, how } = to("api").at(-1)!;
  assert.equal(how, "interrupt");
  assert.match(text, /^\[type: task\] \[assignment: A-001 r2\][\s\S]*\n\nCapsule cut into your running turn.*look at what is already done before you repeat anything.*Also still open: A-002\.$/);
});

test("a follow-up queued behind a running round says that no report on that round will come", async (t) => {
  const { x, sup, api } = await busy(t);
  const said = await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use cookies" });
  assert.match(said, /^A-001 queued for api, which is still working\. No report on the round before this will come .*only one after this follow-up\./);
  assert.doesNotMatch(said, /Its report will arrive/);
  // A round that has reported loses nothing, nor does work that is not a follow-up.
  const next = await busy(t);
  await next.x.call(next.api, "report", { assignment: "A-001", result: "Done", nothing_learned: "n" });
  assert.match(await next.x.call(next.sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens" }), /Its report will arrive/);
  assert.match(await next.x.call(next.sup, "assign", { seat: "api", ask: "Add a log" }), /queued for api[^]*Its report will arrive/);
});

test("a follow-up with now goes as usual to a member that is idle or compacting", async (t) => {
  const { x, sup, api, to } = await busy(t);
  api.status = "idle";
  assert.doesNotMatch(await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use cookies", now: true }), /interrupted/);
  assert.doesNotMatch(to("api").at(-1)!.text, /cut into/);
  api.status = "running";
  x.compactor.active = () => true;
  assert.match(await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens", now: true }), /^A-001 queued for api/);
  assert.doesNotMatch(to("api").at(-1)!.text, /cut into/);
});

test("cancel interrupts the turn that works on it, takes back its message and leaves the rest", async (t) => {
  const { x, sup, api, to } = await busy(t);
  const user = `Stop [assignment: A-001 r1] please`;
  queued(api, envelope("A-001"));
  queued(api, user);
  queued(api, envelope("A-002"));
  write(join(x.root, "api/half.ts"), "x");
  const said = await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled", note: "not wanted" });
  assert.match(said, /^A-001 closed\. api's turn was interrupted\. Not committed in api's files, left as they are: api\/a\.ts, api\/half\.ts\./);
  const { text, how } = to("api").at(-1)!;
  assert.equal(how, "interrupt");
  assert.match(text, /^\[notice: A-001\] \[capsule → api\] The supervisor cancelled A-001\..*Still open: A-002\./);
  assert.deepEqual(api.queue.map((i) => i.text), [user, envelope("A-002")]);
  // The turn on the notice ends: nothing asks for a report on what was cancelled.
  api.status = "idle";
  api.queue = [];
  x.watch.turnEnded(api.id, { role: "seat", seat: "api", root: x.root }, false);
  await settle();
  const reminded = to("api").filter((s) => s.text.startsWith("[reminder:"));
  assert.deepEqual(reminded.map((s) => s.text.slice(0, 18)), ["[reminder: A-002] "]);
});

test("cancel leaves a turn that works on another assignment", async (t) => {
  const { x, sup, api, to } = await busy(t);
  queued(api, envelope("A-002"));
  const before = to("api").length;
  assert.doesNotMatch(await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled" }), /interrupted/);
  assert.equal(to("api").length, before);
  assert.equal(api.queue.some((i) => i.text.includes("A-002 r1")), false);
});

test("cancel leaves a turn that a message of the user started, and a follow-up now does not", async (t) => {
  const { x, sup, api, to } = await busy(t);
  x.written.push("Why is the build slow?");
  const before = to("api").length;
  assert.match(await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled" }), /api was not interrupted and not told: its turn started with a message of the user\. To stop it, send a follow-up with now: true on A-002/);
  assert.equal(to("api").length, before);
  assert.match(await x.call(sup, "assign", { seat: "api", follow_up: "A-002", ask: "Use cookies", now: true }), /interrupted api's turn/);
});

test("a follow-up with now on a review that does not come: the verdict still counts for the work", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login", review: "web" });
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "Added", checks: "npm test" });
  x.seat("web").status = "running";
  x.written.push(envelope("A-002"));
  assert.match(await x.call(sup, "assign", { seat: "web", follow_up: "A-002", ask: "Give your verdict now", now: true }), /interrupted web's turn/);
  await x.call(x.seat("web"), "report", { assignment: "A-002", status: "done", result: "Fine", must_fix: "none", nothing_learned: "routine" });
  assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /Gate passed: review\. The review says: Fine/);
});

test("cancel also stops the review that is under way", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login", review: "web" });
  const api = x.seat("api");
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "Added", checks: "npm test" });
  const web = x.seat("web");
  web.status = "running";
  x.written.push(envelope("A-002"));
  const said = await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled" });
  assert.match(said, /web's turn was interrupted\./);
  assert.match(x.sent.filter((s) => s.to === "web").at(-1)!.text, /^\[notice: A-002\] \[capsule → web\] The supervisor cancelled A-001, so your A-002 for it is not needed any more\..*nothing else open/);
});

/** api has one open assignment, its message waits in the queue, and it is in a turn. */
async function alone(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login" });
  const api = x.seat("api");
  api.status = "running";
  queued(api, envelope("A-001"));
  const cancel = async (why: RegExp) => {
    const before = x.sent.length;
    const said = await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled" });
    assert.match(said, why);
    assert.match(said, /give it its next assignment, then send a follow-up on that one with now: true, saying that A-001 is cancelled\./);
    assert.equal(x.sent.slice(before).filter((s) => s.to === "api").length, 0);
    assert.deepEqual(api.queue, []);
  };
  return { x, sup, api, cancel };
}

test("cancel leaves the turn alone when the chat cannot be read, and the way it names stops it", async (t) => {
  const { x, sup, api, cancel } = await alone(t);
  x.fail.timeline = true;
  await cancel(/api was not interrupted and not told: its chat could not be read\./);
  x.fail.timeline = false;
  await x.call(sup, "assign", { seat: "api", ask: "Add logout" });
  assert.match(await x.call(sup, "assign", { seat: "api", follow_up: "A-002", ask: "A-001 is cancelled", now: true }), /interrupted api's turn/);
});

test("cancel leaves the turn alone when no message settles whose it is", async (t) => {
  const { cancel } = await alone(t);
  await cancel(/its chat does not show what its turn works on/);
});

test("cancel reads further back through a long turn", async (t) => {
  const { x, sup, api } = await alone(t);
  x.written.push(envelope("A-001"));
  x.fail.page = (o, entries) => (o.direction === "before" ? { entries, hasOlder: false } : { entries: [], hasOlder: true, startCursor: { epoch: "e", seq: 9 } });
  assert.match(await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled" }), /api's turn was interrupted/);
});

test("a follow-up with now takes along the follow-up that waits, and nothing comes after it", async (t) => {
  const { x, sup, api, to } = await busy(t);
  api.queue = [];
  await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use cookies" });
  assert.equal(api.queue.length, 1);
  const before = to("api").length;
  await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens", now: true });
  assert.equal(to("api").length, before + 1);
  assert.match(to("api").at(-1)!.text, /^\[type: task\] \[assignment: A-001 r3\][\s\S]*Use tokens[\s\S]*Capsule cut into[\s\S]*\n\n---\n\nEarlier about A-001, not read by you until now\.[\s\S]*the above holds, also if one of these reaches you again\.\n\n---\n\n\[type: task\] \[assignment: A-001 r2\][\s\S]*Use cookies/);
  assert.deepEqual(api.queue, []);
});

test("a follow-up with now takes along the first request that waits, and leaves the user's messages and other assignments", async (t) => {
  const { x, sup, api, to } = await busy(t);
  const user = "What about A-002 and the docs?";
  const first = to("api").find((s) => s.text.includes("assignment: A-002 r1"))!.text;
  api.queue = [];
  for (const q of [user, first, envelope("A-001")]) queued(api, q);
  const said = await x.call(sup, "assign", { seat: "api", follow_up: "A-002", ask: "Log out everywhere", now: true });
  const { text } = to("api").findLast((s) => s.text.includes("assignment: A-002 r2"))!;
  assert.match(text, /^\[type: task\] \[assignment: A-002 r2\][\s\S]*Earlier about A-002[\s\S]*A-002 r1\][\s\S]*Add logout/);
  assert.doesNotMatch(text, /the docs|assignment: A-001|still waits/);
  assert.doesNotMatch(said, /still waits/);
  assert.deepEqual(api.queue.map((i) => i.text), [user, envelope("A-001")]);
});

const STAYS = /An older message about A-001 still waits and will arrive after this one\. Read it for what this one refers to; where they differ, this one holds\./;

/** An urgent first assignment goes out past these waiting messages: what it says, and what is left. */
async function past(t: TestContext, waiting: (x: ReturnType<typeof setUp>) => string[]) {
  const { x, sup, api, to } = await busy(t);
  api.queue = [];
  const texts = waiting(x);
  for (const q of texts) queued(api, q);
  const before = to("api").length;
  const said = await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens", now: true });
  assert.equal(to("api").length, before + 1, "nothing is queued again");
  assert.deepEqual(api.queue.map((i) => i.text), texts);
  assert.match(said, /An older message about A-001 still waits for api/);
  assert.match(to("api").at(-1)!.text, STAYS);
  return to("api").at(-1)!.text;
}

test("a batch that mixes assignments stays where it is, unchanged, and both sides are told of it", async (t) => {
  const text = await past(t, () => [`${envelope("A-001")}\n\n---\n\n${envelope("A-002")}`, envelope("A-002").replace("r1", "r2"), "And the docs?"]);
  assert.doesNotMatch(text, /Earlier about|Ask: x/);
});

test("a request that quotes another's message is left whole", async (t) => {
  await past(t, () => [`${envelope("A-001")}\nThe example:\n\n---\n\n${envelope("A-002")}\n\n---\n\nAnd keep the old route.`]);
});

test("a batch that waits since a compaction is left whole", async (t) => {
  await past(t, (x) => [resumeMessage({ board: openTeam(x.root)!, me: { root: x.root, role: "seat", seat: "api" }, open: [], text: envelope("A-001") })]);
});

test("a follow-up with now is not sent when Paseo does not show what waits", async (t) => {
  const { x, sup, api, to } = await busy(t);
  api.queue = [];
  queued(api, envelope("A-001"));
  const before = to("api").length;
  x.fail.list = true;
  await assert.rejects(x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens", now: true }), /nothing was sent/);
  assert.equal(to("api").length, before);
  assert.deepEqual(api.queue.map((i) => i.text), [envelope("A-001")]);
});

test("a follow-up with now says so when what waits could not be taken back", async (t) => {
  const { x, sup, api } = await busy(t);
  api.queue = [];
  queued(api, envelope("A-001"));
  x.fail.withdraw = true;
  assert.match(await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens", now: true }), /an older message may still reach api after this one/);
});

test("a cancel says when the member's queue could not be checked, and not when it could", async (t) => {
  for (const unreadable of [true, false]) {
    const { x, sup, api } = await busy(t);
    api.queue = [];
    queued(api, envelope("A-001"));
    x.fail.list = unreadable;
    const said = await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled", learned: "nothing new", user_decided: [] });
    assert.equal(api.queue.length, unreadable ? 1 : 0);
    if (unreadable) assert.match(said, /api's queue could not be checked: a message about A-001 may still reach it/);
    else assert.doesNotMatch(said, /could not be checked|still waits/);
  }
});

test("a cancel says both when Capsule holds a mixed batch and the queue could not be checked", async (t) => {
  const { x, sup, api } = await busy(t);
  api.queue = [];
  const held = { waiting: [`${envelope("A-001")}\n\n---\n\n${envelope("A-002")}`], me: { root: x.root, role: "seat", seat: "api" } };
  (x.compactor as unknown as { current: Map<string, unknown> }).current.set(api.id, held);
  x.fail.list = true;
  const said = await x.call(sup, "close", { assignment: "A-001", outcome: "cancelled", learned: "nothing new", user_decided: [] });
  assert.match(said, /api's queue could not be checked/);
  assert.match(said, /A message about A-001 still waits for api: it also carries something else/);
});

test("a follow-up with now that cannot be sent leaves what waits", async (t) => {
  const { x, sup, api } = await busy(t);
  api.queue = [];
  queued(api, envelope("A-001"));
  x.fail.send = true;
  await assert.rejects(x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "Use tokens", now: true }));
  assert.deepEqual(api.queue.map((i) => i.text), [envelope("A-001")]);
});

/** api has its first assignment and is in a turn; then a rule is saved, so its next message carries new instructions. */
async function ruled(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", ask: "Add login" });
  const api = x.seat("api"), board = openTeam(x.root)!;
  x.written.push("Always use tabs.");
  await x.call(sup, "rule", { words: "Always use tabs." });
  const due = () => !!news(board, { root: x.root, role: "seat", seat: "api" }, api.id);
  const last = () => x.sent.filter((s) => s.to === "api").at(-1)!.text;
  const assign = (ask: string, more: object = {}) => x.call(sup, "assign", { seat: "api", summary: ask, ask, ...more });
  const cancel = (id: string) => x.call(sup, "close", { assignment: id, outcome: "cancelled" });
  return { x, sup, api, board, due, last, assign, cancel };
}
const NEWS = /\[new instructions\] \[capsule → api\]/;

test("instructions and skill news of a message that is taken back unread come with the next one", async (t) => {
  const { x, api, board, due, last, assign, cancel } = await ruled(t);
  write(join(x.root, ".team/skills/my-code/SKILL.md"), '---\nname: my-code\ndescription: "d"\n---\nOurs.\n');
  const toml = join(x.root, ".team/team.toml");
  write(toml, readFileSync(toml, "utf8").replace('name = "api"', 'name = "api"\nskills = ["my-code"]'));
  noteSkill(openTeam(x.root)!, ["api"], "my-code");
  api.status = "running";
  await assign("Add logout");
  assert.match(api.queue.at(-1)!.text, NEWS);
  assert.match(api.queue.at(-1)!.text, /- my-code: read/);
  assert.equal(due(), false);
  await cancel("A-002");
  assert.equal(api.queue.length, 0);
  assert.equal(due(), true, "the Team view does not say it is up to date");
  api.status = "idle";
  await assign("Add search");
  assert.match(last(), NEWS);
  assert.match(last(), /Your team skills changed:\n- my-code: read/);
  assert.equal(due(), false);
  assert.ok(board);
});

test("skill news alone, taken back unread, comes with a reminder, and the member shows as behind until then", async (t) => {
  const { x, api, due, last, assign, cancel } = await ruled(t);
  api.status = "idle";
  await assign("Add logout");
  write(join(x.root, ".team/skills/my-code/SKILL.md"), '---\nname: my-code\ndescription: "d"\n---\nOurs.\n');
  const toml = join(x.root, ".team/team.toml");
  write(toml, readFileSync(toml, "utf8").replace('name = "api"', 'name = "api"\nskills = ["my-code"]'));
  await assign("Add search"); // the instructions are up to date after this
  noteSkill(openTeam(x.root)!, ["api"], "my-code");
  api.status = "running";
  await assign("Add export");
  assert.match(api.queue.at(-1)!.text, /- my-code: read/);
  assert.doesNotMatch(api.queue.at(-1)!.text, NEWS);
  await cancel("A-004");
  assert.equal(due(), true);
  api.status = "idle";
  api.queue = [];
  x.watch.turnEnded(api.id, { role: "seat", seat: "api", root: x.root }, false);
  await settle();
  assert.match(last(), /^\[reminder: [\s\S]*Your team skills changed:\n- my-code: read/);
  assert.equal(due(), false);
});

test("a cancel does not unsay newer instructions that reached the member past the waiting message", async (t) => {
  const { x, sup, api, due, last, assign, cancel } = await ruled(t);
  api.status = "running";
  await assign("Add logout");
  x.written.push("Never push.");
  await x.call(sup, "rule", { words: "Never push." });
  await assign("Use cookies", { follow_up: "A-001", now: true });
  assert.match(last(), /Never push\./);
  await cancel("A-002");
  assert.equal(api.queue.some((i) => /assignment: A-002/.test(i.text)), false);
  assert.equal(due(), false);
});

test("a cancel says so when taking a waiting message back failed", async (t) => {
  const { x, api, assign, cancel } = await ruled(t);
  api.status = "running";
  await assign("Add logout");
  x.fail.withdraw = true;
  const said = await cancel("A-002");
  assert.match(said, /A message about A-002 still waits for api: taking it back failed\./);
  assert.doesNotMatch(said, /carries something else/);
});

test("instructions that were read are not sent again after a cancel", async (t) => {
  const { due, last, assign, cancel } = await ruled(t);
  await assign("Add logout");
  assert.match(last(), NEWS);
  await cancel("A-002");
  assert.equal(due(), false);
  await assign("Add search");
  assert.doesNotMatch(last(), NEWS);
});

test("a follow-up with now leaves a waiting message that carries instructions", async (t) => {
  const { api, due, assign } = await ruled(t);
  api.status = "running";
  await assign("Add logout");
  await assign("Use cookies", { follow_up: "A-002", now: true });
  assert.ok(api.queue.some((i) => NEWS.test(i.text)), "it stays where it is");
  assert.equal(due(), false);
});

test("a cancel says so when a message about the assignment stays, because it carries something else", async (t) => {
  const { api, assign, cancel } = await ruled(t);
  api.status = "running";
  await assign("Add logout");
  api.queue[api.queue.length - 1].text += "\n\n---\n\n[notice: staff] api now answers for more.";
  assert.match(await cancel("A-002"), /A message about A-002 still waits for api: it also carries something else, so it was not taken back\./);
  assert.equal(api.queue.length, 1);
});
