// The supervisor changes who is on the team, within the user's limits.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { changeByUser, changeStaff, followModels, limitsOf, settleStaff, staffState, syncModel } from "../server/staff.ts";
import { overlap } from "../server/overlap.ts";
import { WAIT } from "../server/queue.ts";
import { createTeam, openTeam } from "../server/team.ts";
import { KINDS, IDENTITY } from "../shared/team.ts";
import { adopt, settle, setUp, TEAMS } from "./paseo.ts";

async function team(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  const board = openTeam(x.root)!;
  const toml = () => readFileSync(join(x.root, ".team/team.toml"), "utf8");
  const seat = (name: string) => board.seats().find((s) => s.name === name)!;
  const staff = (input: object) => x.call(sup, "staff", { reason: "because", ...input });
  const applied: [string, string][] = [];
  x.compactor.apply = async (id, model) => { applied.push([id, model]); x.agents.get(id)!.model = model.split("/")[1]; };
  return { x, sup, board, toml, seat, staff, applied };
}
const told = (x: ReturnType<typeof setUp>) => x.notes.filter((n) => n.title === "Team changed").map((n) => n.body);

test("an inactive member's folder is taken over whole, or not at all", async (t) => {
  const { x, toml, seat, staff } = await team(t);
  await staff({ action: "deactivate", member: "api" });
  const before = toml();
  // Both sides of a split: a folder inside the entry, and the entry with a part left out.
  for (const folders of [["api/public/**"], ["**"]])
    await assert.rejects(staff({ action: "add", member: "cc", folders, model: "copilot/m" }), /Only part of api\/\*\*, which the inactive api has, would be taken over\. Change api's folders first/);
  assert.equal(toml(), before);
  await staff({ action: "change", member: "api", folders: ["api/public/**", "api/private/**"] });
  await staff({ action: "add", member: "cc", folders: ["api/public/**"], model: "copilot/m" });
  assert.deepEqual([seat("cc").owns, seat("api").owns], [["api/public/**"], ["api/private/**"]]);
});

test("with an exclusion in either list, an inactive member's folders are not taken over", async (t) => {
  const { toml, seat, staff } = await team(t);
  await staff({ action: "deactivate", member: "api" });
  const orders = [["!api/private/**", "api/**"], ["api/**", "!api/private/**"]];
  for (const [theirs, mine] of [orders, [...orders].reverse(), [["api/**"], orders[1]], [orders[0], ["api/**"]]]) {
    await staff({ action: "change", member: "api", folders: theirs, subject: `${theirs[0]} ${mine[0]}` });
    const before = toml();
    await assert.rejects(staff({ action: "add", member: "cc", folders: mine, model: "copilot/m" }), /is in the folders of the inactive api, and with an exclusion \("!"\) it is not taken over by itself\. Change api's folders first/);
    assert.deepEqual([toml(), seat("api").owns], [before, theirs]);
  }
});

test("an add or a change needs a subject or a folder that is not an exclusion", async (t) => {
  const { x, toml, seat, staff } = await team(t);
  const before = toml();
  await assert.rejects(staff({ action: "change", member: "api", folders: ["!api/**"] }), /api would answer for nothing/);
  await assert.rejects(staff({ action: "add", member: "cc", folders: [" "], model: "copilot/m" }), /Say what it answers for/);
  await assert.rejects(staff({ action: "add", member: "cc", folders: ["!docs/**"], subject: "  ", model: "copilot/m" }), /Say what it answers for/);
  assert.equal(toml(), before);
  writeFileSync(join(x.root, ".team/team.toml"), before.replace('owns = ["api/**"]', 'owns = ["!api/**"]'));
  await staff({ action: "change", member: "api", about: "Helps" });
  assert.equal(seat("api").about, "Helps");
});

/** A promise, and what lets it go. */
function gate() {
  let open = () => {};
  const shut = new Promise<void>((resolve) => { open = resolve; });
  return { shut, open };
}

test("a staffing change that arrives while Paseo applies a model waits, and sees the result", async (t) => {
  const { x, sup, seat, staff } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const paseoTakes = gate(), apply = x.compactor.apply;
  x.compactor.apply = async (id, model) => { await paseoTakes.shut; await apply.call(x.compactor, id, model); };
  const first = staff({ action: "change", member: "api", model: "copilot/s", subject: "Prices" });
  await settle();
  const second = staff({ action: "add", member: "cc", subject: "Prices", model: "copilot/m" });
  await settle();
  paseoTakes.open();
  await first;
  await assert.rejects(second, /api answers for Prices already/);
  assert.deepEqual([x.seat("api").model, seat("api").model], ["s", "copilot/s"]);
});

test("work sent while a member is made inactive is refused, not answered as sent", async (t) => {
  const { x, sup, seat, staff } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "ok", nothing_learned: "small" });
  await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "ok" });
  const paseoAnswers = gate(), unread = x.compactor.unread;
  x.compactor.unread = async (...a) => { await paseoAnswers.shut; return unread.apply(x.compactor, a); };
  const leaving = staff({ action: "deactivate", member: "api" });
  await settle();
  const refused = [{ ask: "Read this", type: "fyi" }, { ask: "Do this" }].map((more) => assert.rejects(x.call(sup, "assign", { seat: "api", ...more }), /api is inactive/));
  const sent = x.sent.length;
  await settle();
  paseoAnswers.open();
  await leaving;
  await Promise.all(refused);
  assert.deepEqual([seat("api").staffing, x.sent.length], ["dormant", sent]);
});

test("a call to Paseo that fails or hangs does not block what comes after it", async (t) => {
  const { x, sup, seat, staff } = await team(t);
  const wait = WAIT.paseo, apply = x.compactor.apply;
  // The real write, with a client that answers or not.
  const host = (applyAgentConfig: () => Promise<void>) => {
    delete (x.compactor as { apply?: unknown }).apply;
    (x.compactor as unknown as { host: unknown }).host = Promise.resolve({ client: { applyAgentConfig }, paseo: x.paseo });
  };
  WAIT.paseo = 50;
  t.after(() => { WAIT.paseo = wait; });
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const hang = () => new Promise<void>(() => {});

  x.fail.send = true;
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "b" }), /no connection/);
  delete (x.fail as { send?: boolean }).send;
  x.fail.hold = hang;
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "c" }), /Paseo did not answer within/);
  delete x.fail.hold;
  // A write that hangs.
  host(() => hang());
  await assert.rejects(staff({ action: "change", member: "api", model: "copilot/s" }), /Paseo did not answer within[\s\S]*so nothing changed/);
  assert.equal(seat("api").model, "copilot/m");
  x.compactor.apply = apply;

  await staff({ action: "change", member: "api", model: "copilot/s" });
  assert.match(await x.call(sup, "assign", { seat: "api", ask: "d" }), /to api/);
  assert.equal(seat("api").model, "copilot/s");
});

test("a waiting model that Paseo refuses is told once and tried again, also while the member is idle", async (t) => {
  const { x, sup, board, seat, staff, applied } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  x.watch.add(x.root);
  const api = x.seat("api"), apply = x.compactor.apply;
  api.status = "running";
  await staff({ action: "change", member: "api", model: "copilot/s" });
  x.compactor.apply = async () => { throw new Error("busy"); };
  api.status = "idle";
  const refusals = () => told(x).filter((l) => l.startsWith("Paseo did not let api take the model copilot/s (busy)")).length;
  await x.watch.look();
  await x.watch.look();
  assert.equal(refusals(), 1);
  assert.equal(x.sent.filter((s) => s.to === "supervisor" && s.text.startsWith("[notice: staff] Paseo did not let api")).length, 1);
  // The same call again is a try, not "nothing to change".
  await assert.rejects(staff({ action: "change", member: "api", model: "copilot/s" }), /did not take that model/);
  x.compactor.apply = apply;
  await x.watch.look();
  assert.deepEqual([applied, seat("api").model, staffState(board).apply], [[[api.id, "copilot/s"]], "copilot/s", {}]);
});

test("a change of folders or subject leaves an active member with something to answer for", async (t) => {
  const { x, toml, seat, staff } = await team(t);
  const before = toml();
  await assert.rejects(staff({ action: "change", member: "api", folders: [] }), /api would answer for nothing/);
  assert.equal(toml(), before);
  await staff({ action: "change", member: "api", folders: [], subject: "Prices" });
  await assert.rejects(staff({ action: "change", member: "api", subject: "" }), /would answer for nothing/);
  assert.equal(seat("api").subject, "Prices");
  // A blank folder, written by hand, is nothing to answer for.
  writeFileSync(join(x.root, ".team/team.toml"), toml().replace("owns = []", 'owns = [" "]'));
  await assert.rejects(staff({ action: "change", member: "api", subject: "" }), /would answer for nothing/);
  // One that has nothing already stays as it is, and can still be changed otherwise.
  writeFileSync(join(x.root, ".team/team.toml"), toml().replace('subject = "Prices"\n', ""));
  await staff({ action: "change", member: "api", about: "Helps" });
  assert.equal(seat("api").about, "Helps");
});

test("what an inactive member's exclusion leaves out is not given away either", async (t) => {
  const { toml, staff } = await team(t);
  await staff({ action: "deactivate", member: "api" });
  await staff({ action: "change", member: "api", folders: ["api/**", "!api/private/**"] });
  const before = toml();
  await assert.rejects(staff({ action: "add", member: "cc", folders: ["api/private/**"], model: "copilot/m" }), /with an exclusion/);
  assert.equal(toml(), before);
});

test("two assignments sent at once to a member that has not started make one chat, which gets both", async (t) => {
  const { x, sup } = await team(t);
  const paseoStarts = gate();
  let creates = 0;
  x.fail.hold = (text) => (text.includes('"api" member') ? (creates++, paseoStarts.shut) : undefined);
  const both = ["first", "second"].map((ask) => x.call(sup, "assign", { seat: "api", ask }));
  await settle();
  await x.call(sup, "assign", { seat: "web", ask: "does not wait" });
  assert.equal(creates, 1);
  paseoStarts.open();
  await Promise.all(both);
  assert.equal([...x.agents.values()].filter((a) => a.metadata[IDENTITY].seat === "api").length, 1);
  assert.match(x.sent.filter((s) => s.to === "api").map((s) => s.text).join(), /Ask: first[\s\S]*Ask: second/);
});

test("after a start Paseo never answered, the next assignment says at once what releases the member, and no second chat is started", async (t) => {
  const { x, sup } = await team(t);
  const wait = WAIT.paseo, paseoStarts = gate(), stuck = /did not answer within[\s\S]*only reloading the Capsule plugin or restarting Paseo releases api; that is the user's to do/;
  let creates = 0;
  WAIT.paseo = 50;
  t.after(() => { WAIT.paseo = wait; });
  x.fail.hold = (text) => (text.includes('"api" member') ? (creates++, paseoStarts.shut) : undefined);
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "a" }), stuck);
  WAIT.paseo = 600_000;
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "b" }), stuck);
  await x.call(sup, "assign", { seat: "web", ask: "not held up" });
  assert.equal(creates, 1);
  paseoStarts.open();
  await settle();
  await x.call(sup, "assign", { seat: "api", ask: "c" });
  assert.equal([...x.agents.values()].filter((a) => a.metadata[IDENTITY].seat === "api").length, 1);
});

test("a chat Paseo shows before it has answered its start is not sent to until then", async (t) => {
  const { x, sup } = await team(t);
  const paseoAnswers = gate(), ref = x.paseo.workspaces.ref;
  x.paseo.workspaces.ref = ((id: string) => {
    const real = ref(id);
    return { ...real, agents: { create: async (o: any) => {
      await real.agents.create(o);
      x.agents.get(o.agentId)!.status = "initializing";
      await paseoAnswers.shut;
      x.agents.get(o.agentId)!.status = "idle";
    } } };
  }) as unknown as typeof ref;
  const toApi = () => x.sent.filter((s) => s.to === "api").map((s) => s.text);
  const first = x.call(sup, "assign", { seat: "api", ask: "first" });
  await settle();
  const second = x.call(sup, "assign", { seat: "api", ask: "second" });
  await settle();
  assert.equal(toApi().length, 1);
  paseoAnswers.open();
  await Promise.all([first, second]);
  assert.equal(toApi().length, 2);
  assert.match(toApi()[1], /Ask: second/);
  assert.equal([...x.agents.values()].filter((a) => a.metadata[IDENTITY].seat === "api").length, 1);
});

test("a deactivating member takes a follow-up on the work that keeps it, not on an open fyi", async (t) => {
  const { x, sup, staff } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a task" });
  await x.call(sup, "assign", { seat: "api", ask: "Read this", type: "fyi" });
  await staff({ action: "deactivate", member: "api" });
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "new request", follow_up: "A-002" }), /api is deactivating and gets nothing new/);
  await x.call(sup, "assign", { seat: "api", ask: "one more thing", follow_up: "A-001" });
  assert.match(x.sent.filter((s) => s.to === "api").map((s) => s.text).join(), /one more thing/);
});

/** A member whose only assignment is closed. */
async function done(t: TestContext) {
  const y = await team(t);
  await y.x.call(y.sup, "assign", { seat: "api", ask: "a" });
  await y.x.call(y.x.seat("api"), "report", { assignment: "A-001", status: "done", result: "ok", nothing_learned: "small" });
  await y.x.call(y.sup, "close", { assignment: "A-001", outcome: "done", note: "ok" });
  y.x.approvals.reported.clear(); // or its next message would interrupt the turn it reported in
  y.x.watch.add(y.x.root); // as after any turn of the team
  return { ...y, api: y.x.seat("api"), hand: { paseo: y.x.paseo, compactor: y.x.compactor } };
}
const message = (id: string, text: string) => ({ id, text, state: "queued" as const, enqueuedAt: new Date().toISOString() });
const inactive = (x: ReturnType<typeof setUp>) => told(x).filter((l) => l.startsWith("api is now inactive")).length;

test("what waits for a deactivating member stays, the user's messages too, and it is inactive once it has read them", async (t) => {
  const { x, sup, seat, staff, api } = await done(t);
  const mine = message("u", 'You are the "api" member of which team?');
  api.queue.push(mine);
  x.fail.list = true;
  assert.match(await staff({ action: "deactivate", member: "api" }), /which is inactive once Paseo shows that nothing waits for it[\s\S]*checks that by itself; to keep the member, activate it/);
  await x.watch.look();
  delete x.fail.list;
  await x.watch.look();
  assert.deepEqual([seat("api").staffing, seat("api").deactivating, api.queue], ["lazy", true, [mine]]);
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "more" }), /api is deactivating/);
  api.queue = [];
  await x.watch.look();
  await x.watch.look();
  assert.deepEqual([seat("api").staffing, seat("api").deactivating, inactive(x)], ["dormant", undefined, 1]);
  const sent = x.sent.length;
  await x.compactor.wake(x.paseo, api.id, "[reminder: A-003] read it");
  assert.equal(x.sent.length, sent);
});

test("an FYI that is under way when a deactivation starts is delivered and read first", async (t) => {
  const { x, sup, board, seat, staff, api, hand } = await done(t);
  api.status = "running";
  const paseoSends = gate();
  x.fail.hold = () => paseoSends.shut;
  const fyi = x.call(sup, "assign", { seat: "api", ask: "Read this", type: "fyi" });
  await settle();
  const leaving = staff({ action: "deactivate", member: "api" });
  await settle();
  paseoSends.open();
  await fyi;
  assert.match(await leaving, /inactive once its turn is over and it has read what was already sent to it/);
  assert.match(api.queue[0].text, /Read this/);
  // The queue drains into a new turn before the first turn's end is looked at: Paseo shows it running.
  api.queue = [];
  assert.deepEqual(await settleStaff(hand, board), []);
  assert.deepEqual([seat("api").staffing, seat("api").deactivating], ["lazy", true]);
  api.status = "idle";
  await x.watch.look();
  assert.equal(seat("api").staffing, "dormant");
});

test("a deactivation that timed out takes nothing from a member that was activated again", async (t) => {
  const { x, sup, seat, staff, api } = await done(t);
  const wait = WAIT.paseo, paseoAnswers = gate(), ref = x.paseo.agents.ref, withdrawn: string[] = [];
  WAIT.paseo = 50;
  t.after(() => { WAIT.paseo = wait; });
  let slow = true;
  x.paseo.agents.ref = ((id: string) => {
    const real = ref(id), queue = real.queue;
    return { ...real, queue: { list: async () => { if (slow) await paseoAnswers.shut; return queue.list(); }, withdraw: async (m: string) => { withdrawn.push(m); return queue.withdraw(m); } } };
  }) as typeof ref;
  assert.match(await staff({ action: "deactivate", member: "api" }), /inactive once Paseo shows that nothing waits/);
  await staff({ action: "activate", member: "api" });
  api.status = "running";
  await x.call(sup, "assign", { seat: "api", ask: "new work" });
  slow = false;
  paseoAnswers.open();
  await settle();
  await x.watch.look();
  assert.match(api.queue.map((i) => i.text).join(), /new work/);
  assert.deepEqual([withdrawn, seat("api").staffing, seat("api").deactivating, inactive(x)], [[], "lazy", undefined, 0]);
});

test("a model Paseo does not take is not saved, and the same call works again", async (t) => {
  const { x, sup, board, toml, seat, staff, applied } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const before = toml(), apply = x.compactor.apply;
  x.compactor.apply = async () => { throw new Error("host is away"); };
  const change = { action: "change", member: "api", model: "copilot/s" };
  await assert.rejects(staff(change), /did not take that model for api \(host is away\), so nothing changed/);
  assert.deepEqual([toml(), told(x), staffState(board).log, staffState(board).apply], [before, [], undefined, undefined]);
  x.compactor.apply = apply;
  assert.match(await staff(change), /changed api \(model: copilot\/s\): because/);
  assert.deepEqual([applied.length, seat("api").model], [1, "copilot/s"]);
  // A working member gets it later, and is not said to have it.
  x.seat("api").status = "running";
  assert.match(await staff({ action: "change", member: "api", model: "copilot/m" }), /with the new model waiting for the end of its turn: because/);
  assert.equal(applied.length, 1);
});

test("Paseo's own news of a model the tool is applying is not the user's pick", async (t) => {
  const { x, sup, board, staff } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const api = x.seat("api"), lines: string[] = [];
  let update = (_u: unknown) => {};
  const paseo = { ...x.paseo, agents: { ...x.paseo.agents, subscribe: (h: typeof update) => (update = h, () => {}) } } as never;
  followModels(paseo, x.compactor, (_board, line) => lines.push(line));
  x.compactor.apply = async () => { api.model = "s"; update({ kind: "upsert", agent: api }); await settle(); };
  await staff({ action: "change", member: "api", model: "copilot/s" });
  assert.deepEqual([lines, staffState(board).log!.map((l) => l.by)], [[], ["supervisor"]]);
});

test("add puts a member on the team, tells the user, and starts it with its first assignment", async (t) => {
  const { x, sup, toml, seat, staff } = await team(t);
  const agents = x.agents.size;
  assert.match(await staff({ action: "add", member: "docs", folders: ["docs/**"], subject: "The manual", model: "copilot/m", about: "Writes it" }), /added docs on copilot\/m, for docs\/\*\*, The manual: because\. The user was told/);
  assert.deepEqual([seat("docs").owns, seat("docs").subject, seat("docs").staffing, seat("docs").prefix], [["docs/**"], "The manual", "lazy", "DOC"]);
  assert.equal(x.agents.size, agents);
  assert.deepEqual(told(x), ["The supervisor added docs on copilot/m, for docs/**, The manual: because"]);
  await x.call(sup, "assign", { seat: "docs", ask: "Start the manual" });
  assert.match(x.sent.at(-1)!.text, /You answer for The manual\.[\s\S]*Start the manual/);
  assert.match(toml(), /name = "docs"/);
});

test("a folder or a subject has one owner", async (t) => {
  const { staff, toml } = await team(t);
  await assert.rejects(staff({ action: "add", member: "two", folders: ["api/routes/**"], model: "copilot/m" }), /api answers for/);
  await staff({ action: "add", member: "ops", subject: "Deploys", model: "copilot/m" });
  const before = toml();
  await assert.rejects(staff({ action: "add", member: "two", subject: " deploys", model: "copilot/m" }), /ops answers for Deploys/);
  await assert.rejects(staff({ action: "change", member: "web", folders: ["**"] }), /answers for/);
  await assert.rejects(staff({ action: "add", member: "two", model: "copilot/m" }), /folders, a subject, or both/);
  assert.equal(toml(), before);
});

test("beyond the member limit nothing changes until the user writes the code for that very change", async (t) => {
  const { x, toml, seat, staff } = await team(t);
  for (const n of ["cc", "dd"]) await staff({ action: "add", member: n, subject: n, model: "copilot/m" });
  const before = toml(), more = { action: "add", member: "ee", subject: "ee", model: "copilot/m" };
  const code = () => /write "(allow \w{4})"/.exec(x.notes.at(-1)!.body)![1];
  assert.match(await staff(more), /Nothing changed: Adding ee would make 5 active members, and the user allows 4\. The user was asked/);
  assert.match(x.notes.at(-1)!.body, /asks to add ee \(subject: ee; model: copilot\/m\): because\./);
  const first = code();
  for (const not of [`Do not ${first}`, "Do not change api to copilot/big.", "yes, add ee"]) {
    x.written.push(not);
    assert.match(await staff(more), /Nothing changed/, not);
  }
  // Another kind or line is another change.
  assert.match(await staff({ ...more, about: "Something else" }), /Nothing changed/);
  assert.notEqual(code(), first);
  x.written.push(first.toUpperCase() + ".");
  assert.match(await staff({ ...more, kind: "maker" }), /Nothing changed/);
  assert.equal(toml(), before);
  assert.match(await staff(more), /added ee/);
  assert.ok(seat("ee"));
});

test("a model the user does not allow is asked for, for members only", async (t) => {
  const { x, sup, board, toml, seat, staff } = await team(t);
  assert.match(await staff({ action: "change", member: "api", model: "copilot/big" }), /Nothing changed: the model copilot\/big is not one the user allows \(copilot\/s, copilot\/m\)/);
  assert.equal(seat("api").model, "copilot/m");
  assert.match(await staff({ action: "add", member: "cc", subject: "cc", model: "big" }), /copilot\/big is not one/);
  // The supervisor's own model is the user's. What it runs on first is only recorded.
  await syncModel(x.compactor, board, "supervisor", sup as never);
  await syncModel(x.compactor, board, "supervisor", { ...sup, model: "big" } as never);
  assert.match(toml(), /supervisor = "copilot\/big"/);
});

test("a member added from a kind gets its name and line, both can be changed, and the kind is saved", async (t) => {
  const { toml, seat, staff } = await team(t);
  const before = toml();
  assert.deepEqual([seat("api").kind, seat("web").kind], [undefined, undefined]);
  assert.match(await staff({ action: "add", kind: "researcher", subject: "Prices", model: "copilot/m" }), /added researcher on/);
  assert.deepEqual([seat("researcher").kind, seat("researcher").about], ["researcher", KINDS.researcher]);
  await staff({ action: "add", kind: "researcher", member: "scout", about: "Ask about rivals", subject: "Rivals", model: "copilot/m" });
  assert.deepEqual([seat("scout").kind, seat("scout").about], ["researcher", "Ask about rivals"]);
  assert.ok(toml().startsWith(before), "the members that were there are written as before");
  // A second one of a kind is numbered; without a kind a member is only what it is given.
  await staff({ action: "deactivate", member: "scout" });
  await staff({ action: "add", kind: "researcher", subject: "Laws", model: "copilot/m" });
  assert.ok(seat("researcher-2"));
  await assert.rejects(staff({ action: "add", subject: "x", model: "copilot/m" }), /name is small letters/);
  await staff({ action: "deactivate", member: "researcher" });
  await staff({ action: "add", member: "plain", subject: "x", model: "copilot/m" });
  assert.deepEqual([seat("plain").kind, seat("plain").about], [undefined, undefined]);
});

test("folder patterns that can own one path are refused, however they are written", async (t) => {
  const meet = (a: string[], b: string[]) => overlap(a, b);
  assert.equal(meet(["api/**/index.ts"], ["api/v1/**"]), "api/v1/index.ts");
  assert.ok(meet(["*.md"], ["README.*"]));
  assert.ok(meet(["src/a?/x"], ["src/*b/*"]));
  assert.ok(meet(["docs"], ["**/guide.md"]));
  assert.ok(meet(["src/**", "!src/gen/**", "src/gen/keep.ts"], ["**/*.ts", "!**/*.test.ts"]));
  for (const [a, b] of [[["api/**"], ["web/**"]], [["*.md"], ["docs/*.md"]], [["src/**", "!src/gen/**"], ["src/gen/**"]], [["api/*"], ["api/v1/*"]], [["a/**/x.ts"], ["a/**/x.js"]], [["ab"], ["abc/**"]]]) assert.equal(meet(a, b), undefined, `${a} and ${b}`);
  const { staff, toml } = await team(t);
  await staff({ action: "add", member: "index", folders: ["lib/**/index.ts"], model: "copilot/m" });
  const before = toml();
  await assert.rejects(staff({ action: "add", member: "v1", folders: ["lib/v1/**"], model: "copilot/m" }), /index answers for lib\/v1\/index\.ts/);
  assert.equal(toml(), before);
});

test("a running member is not given a model of another provider, and nothing is saved or asked", async (t) => {
  const { x, sup, board, toml, staff, applied } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const before = toml(), asked = x.notes.length;
  await assert.rejects(staff({ action: "change", member: "api", model: "claude/opus" }), /api runs on copilot and Capsule does not move a chat to claude/);
  await assert.rejects(changeStaff({ paseo: x.paseo, compactor: x.compactor }, board, { action: "change", member: "api", model: "claude/opus", reason: "r" }, { who: "user" }), /does not move a chat/);
  assert.deepEqual([toml(), x.notes.length, applied], [before, asked, []]);
});

test("a model picked in Paseo for an idle member is kept at once, with a record, and a replacement uses it", async (t) => {
  const { x, sup, board, seat, applied } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const api = x.seat("api"), lines: string[] = [];
  let update = (_u: unknown) => {};
  const paseo = { ...x.paseo, agents: { ...x.paseo.agents, subscribe: (h: typeof update) => (update = h, () => {}) } } as never;
  followModels(paseo, x.compactor, (_board, line) => lines.push(line));
  api.model = "picked";
  update({ kind: "upsert", agent: api });
  await settle();
  assert.equal(seat("api").model, "copilot/picked");
  assert.deepEqual(lines, ["team.toml now names copilot/picked for api, the model it runs on in Paseo (it named copilot/m)."]);
  assert.deepEqual(staffState(board).log!.map((l) => [l.by, l.member, l.reason]), [["user", "api", "picked in Paseo"]]);
  update({ kind: "upsert", agent: api });
  await settle();
  assert.equal(lines.length, 1);
  assert.deepEqual(applied, []);
  x.agents.delete(api.id); // Paseo no longer has the old chat
  await x.call(sup, "assign", { seat: "api", ask: "b" });
  assert.equal([...x.agents.values()].at(-1)!.model, "picked");
});

test("the user's own change is bound by no limit", async (t) => {
  const { x, board, seat } = await team(t);
  const done = await changeStaff({ paseo: x.paseo, compactor: x.compactor }, board, { action: "change", member: "api", model: "copilot/big", reason: "harder work" }, { who: "user" });
  assert.equal(done.line, "You changed api (model: copilot/big): harder work");
  assert.equal(seat("api").model, "copilot/big");
});

test("a changed model reaches the running member, at once or after its turn, and team.toml", async (t) => {
  const { x, sup, board, seat, staff, applied } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const api = x.seat("api");
  await staff({ action: "change", member: "api", model: "copilot/s" });
  assert.deepEqual([applied, seat("api").model], [[[api.id, "copilot/s"]], "copilot/s"]);
  api.status = "running";
  await staff({ action: "change", member: "api", model: "copilot/m" });
  assert.equal(applied.length, 1);
  await syncModel(x.compactor, board, "api", api as never);
  assert.equal(applied.length, 1);
  api.status = "idle";
  await syncModel(x.compactor, board, "api", api as never);
  assert.deepEqual([applied.length, applied[1][1], seat("api").model], [2, "copilot/m", "copilot/m"]);

  // Paseo's own control. A member that starts again uses what was picked.
  api.model = "picked";
  api.archivedAt = "2026-12-24T00:00:00Z";
  await x.call(sup, "assign", { seat: "api", ask: "b" });
  assert.equal(seat("api").model, "copilot/picked");
  assert.equal([...x.agents.values()].at(-1)!.model, "picked");
});

test("choosing a model written into team.toml by hand reaches the running member, from the card and with staff", async (t) => {
  const { x, sup, board, toml, seat, staff, applied } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const api = x.seat("api");
  const hand = (from: string, to: string) => writeFileSync(join(x.root, ".team/team.toml"), toml().replace('name = "api"', 'name = "api"\n# hand').replace(`model = "${from}"`, `model = "${to}"`));
  // What the card's Save calls on the server.
  const card = (model: string) => changeByUser({ paseo: x.paseo, compactor: x.compactor }, board, { action: "change", member: "api", model });
  hand("copilot/m", "copilot/x");
  await card("copilot/x");
  assert.deepEqual([applied, seat("api").model], [[[api.id, "copilot/x"]], "copilot/x"]);
  await assert.rejects(card("copilot/x"), /Nothing to change/);

  hand("copilot/x", "copilot/s");
  await staff({ action: "change", member: "api", model: "copilot/s" });
  assert.deepEqual([applied.length, api.model], [2, "s"]);
  await assert.rejects(staff({ action: "change", member: "api", model: "copilot/s" }), /Nothing to change/);

  // The user's limits still hold for the supervisor.
  hand("copilot/s", "copilot/big");
  assert.match(await staff({ action: "change", member: "api", model: "copilot/big" }), /not one the user allows/);
  assert.equal(applied.length, 2);
});

test("a model is only recorded the first time, also for an archived chat; a later pick is saved", async (t) => {
  const { x, sup, board, toml, seat } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const api = x.seat("api"), before = toml();
  const forget = () => {
    const file = join(x.root, ".team/run/staff.json"), state = JSON.parse(readFileSync(file, "utf8"));
    delete state.seen;
    writeFileSync(file, JSON.stringify(state));
  };
  for (const archived of [undefined, "2026-12-24T00:00:00Z"]) {
    forget();
    for (const [name, agent] of [["api", api], ["supervisor", sup]] as const) await syncModel(x.compactor, board, name, { ...agent, model: "running", archivedAt: archived } as never);
    assert.equal(toml(), before);
    assert.equal(staffState(board).seen?.api, "copilot/running");
  }
  await syncModel(x.compactor, board, "api", { ...api, model: "picked" } as never);
  assert.equal(seat("api").model, "copilot/picked");
});

test("an edit of team.toml is not undone by the model the member still runs on", async (t) => {
  const { x, sup, board, toml, seat, staff } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  writeFileSync(join(x.root, ".team/team.toml"), toml().replace('name = "api"', 'name = "api"\n# hand').replace(/model = "copilot\/m"/, 'model = "copilot/x"'));
  await syncModel(x.compactor, board, "api", x.seat("api") as never);
  assert.equal(seat("api").model, "copilot/x");
});

test("a member with open work is deactivating until it is closed, then inactive, and activate brings it back", async (t) => {
  const { x, sup, seat, staff } = await team(t);
  await x.call(sup, "assign", { seat: "api", ask: "a" });
  const api = x.seat("api"), sent = x.sent.length;
  assert.match(await staff({ action: "deactivate", member: "api" }), /inactive once A-001 is closed or handed over/);
  assert.equal(x.sent.length, sent, "nothing reaches it in the middle of its work");
  assert.deepEqual([seat("api").deactivating, seat("api").staffing], [true, "lazy"]);
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "more" }), /api is deactivating/);
  await assert.rejects(x.call(sup, "assign", { seat: "web", ask: "more", review: "api" }), /api is deactivating/);
  await x.call(sup, "assign", { seat: "api", follow_up: "A-001", ask: "and this", cause: "answer" });
  assert.match(x.sent.at(-1)!.text, /\[notice: staff\] \[capsule → api\] You are deactivating: finish A-001\. You get nothing new\. Reason: because/);
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "ok", limits: [{ limit: "Ten items at most", learned_from: "a 400" }] });
  assert.match(await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "ok" }), /api is now inactive/);
  assert.equal(seat("api").staffing, "dormant");
  assert.ok(told(x).includes("api is now inactive: its open work is closed or handed over, and nothing waits for it."));
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "more" }), /api is inactive/);
  assert.match(await x.call(sup, "lookup", { query: "ten items" }), /Ten items at most/);

  await staff({ action: "activate", member: "api" });
  await x.call(sup, "assign", { seat: "api", ask: "back" });
  assert.equal(x.seat("api").id, api.id, "the same member");
  assert.match(x.sent.at(-1)!.text, /back[\s\S]*\[notice: staff\] \[capsule → api\] You are active again/);
});

test("a member without open work is inactive at once, and its part can be taken over", async (t) => {
  const { sup, x, seat, staff } = await team(t);
  assert.match(await staff({ action: "deactivate", member: "web" }), /deactivated web:/);
  assert.equal(seat("web").staffing, "dormant");
  await assert.rejects(x.call(sup, "assign", { seat: "api", ask: "a", check: "web" }), /web is inactive/);
  assert.match(await staff({ action: "add", member: "front", folders: ["web/**"], model: "copilot/m" }), /web\/x taken over from web/);
  assert.deepEqual(seat("web").owns, []);
});

test("a team can start with only a supervisor", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: [] });
  const sup = x.seat("supervisor");
  assert.match(x.sent[0].text, /None yet: add one with .*staff/);
  await x.call(sup, "staff", { action: "add", member: "api", folders: ["api/**"], model: "copilot/s", reason: "the first" });
  await x.call(sup, "assign", { seat: "api", ask: "Begin" });
  assert.match(x.sent.at(-1)!.text, /Begin/);
});

