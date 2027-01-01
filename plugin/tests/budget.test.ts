// The team's budget: at 100 % nothing starts by Capsule's doing, nothing is cut, and what waited goes out once.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { another, budgetState, countFromNow, goOnDollars, leaveStopped, readBudget, setBudget, stopTeam, WEEK } from "../server/budget.ts";
import { lookAtBudget } from "../server/budget-run.ts";
import { addBudget, rosterBudget, settingsBudget } from "../server/budget-view.ts";
import { doing } from "../client/status.ts";
import { addTrigger, eventsDir, readStore } from "../server/event-store.ts";
import { chooseAfterClose, deliver, openTeam, readRoster } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { continueTeam, recover } from "../index.server.ts";
import { settle, setUp, spender, type Agent } from "./paseo.ts";

const HOUR = 3_600_000;
/** What the roster is given of the messages that wait for the budget. */
const heldOf = (compactor: { budgetKept(root: string): { seat: string; waiting: string[] }[] }, root: string) => {
  const b = readBudget(root);
  return [...compactor.budgetKept(root).flatMap((k) => k.waiting.map((text) => ({ seat: k.seat, text }))), ...(b && b !== "unreadable" ? b.parked ?? [] : [])];
};

async function team(t: TestContext) {
  const x = setUp(t);
  /** The team has used this much just now. */
  const used = spender(t, x.root);
  // What was held goes out over the plugin's second connection.
  Object.assign(x.compactor, { host: Promise.resolve({ paseo: x.paseo }) });
  await x.create();
  const sup = x.seat("supervisor");
  x.watch.turnStarted(sup.id, sup.metadata[IDENTITY]);
  const board = () => openTeam(x.root)!;
  const around = () => ({ paseo: x.paseo, reported: x.approvals.reported, compactor: x.compactor, approvals: x.approvals, watch: x.watch });
  const look = async () => { await lookAtBudget(around(), board(), x.root); await settle(); };
  x.watch.lookBudget = (_paseo, b, root) => lookAtBudget(around(), b, root);
  /** A budget the user set ten hours ago. */
  const budget = (limits: { hours?: number; aiu?: number; usd?: number }, weekly = false) => setBudget(x.root, limits, weekly, Date.now() - 10 * HOUR);
  const call = (tool: string, args: object, who = sup) => x.call(who, tool, args);
  const assign = (seat: string, more: object = {}) => call("assign", { seat, summary: "Carts", ask: `do ${seat}`, ...more });
  const report = (seat: string, more: object = {}) => call("report", { result: "done", nothing_learned: "nothing", ...more }, x.seat(seat));
  const to = (name: string, mark = "") => x.sent.filter((m) => m.to === name && m.text.includes(mark)).map((m) => m.text);
  const idle = (who: Agent) => { who.status = "idle"; };
  return { ...x, sup, board, around, look, used, budget, call, assign, report, to, idle };
}

test("a team without a budget has no file, no notice and no line", async (t) => {
  const x = await team(t);
  x.used({ aiu: 9999, hours: 9, usd: 999 });
  assert.match(await x.assign("api"), /^A-001 started/);
  await x.look();
  await x.report("api");
  assert.equal(x.to("api", "A-001").length, 1);
  assert.equal(x.to("supervisor", "A-001").length, 1);
  assert.equal(existsSync(join(eventsDir(x.root), "budget.json")), false);
  assert.equal(rosterBudget(x.board(), x.root, 0, []), undefined);
  assert.doesNotMatch(await x.call("lookup", { query: "" }), /Budget/);
});

test("at the limit no member is started, the running turn and its report are kept, and 'Another' sends each once", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 600 });
  await x.assign("api", { review: "web" });
  const api = x.seat("api");
  api.status = "running";
  x.used({ aiu: 655 });
  await x.look();
  assert.ok(x.notes.some((n) => /shop stopped: AIU budget used up/.test(n.title)));
  assert.equal(x.to("api").length, 1, "nothing is put into the running turn");

  // The turn finishes: its report is kept, and neither the review nor the supervisor's turn starts.
  await x.report("api");
  x.idle(api);
  const followUp = await x.assign("api", { follow_up: "A-001", ask: "and this" });
  const other = await x.assign("web", { ask: "do web" });
  assert.match(await x.call("lookup", { query: "" }), /Budget: 655 of 600 AIU\. The team is stopped/);
  await x.look();
  await x.watch.look();
  await settle();
  assert.equal(x.to("web").length, 0, "no new chat for web");
  assert.equal(x.to("api").length, 1);
  assert.equal(x.to("supervisor", "[assignment: A-001").length, 0);
  assert.ok(x.board().rows().some((r) => r.id === "A-001"), followUp + other);
  const card = rosterBudget(x.board(), x.root, 0, [])!.card!;
  assert.equal(card.title, "AIU budget used up: 655 of 600 AIU");
  assert.equal(card.buttons[0]!.label, "Another 600 AIU");

  await another(x.root, "aiu");
  await x.look();
  await x.look();
  assert.equal(budgetState(x.root)!.stopped, undefined);
  assert.equal(x.to("web", "A-003 ").length + x.to("web", "A-002 ").length >= 1, true, "web got what waited");
  for (const m of x.sent) assert.equal(x.sent.filter((n) => n.to === m.to && n.text === m.text).length, 1, `sent twice to ${m.to}: ${m.text.slice(0, 80)}`);
  assert.equal(x.to("api", "and this").length, 1);
});

test("a stopped budget brings no archived chat back; the work waits, and then goes to the same chat", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 600 });
  await x.assign("api");
  await x.report("api");
  const api = x.seat("api") as ReturnType<typeof x.seat> & { reloads?: number };
  x.idle(api);
  api.archivedAt = "2026-12-23";
  x.used({ aiu: 655 });
  await x.look();
  await x.assign("api", { follow_up: "A-001", ask: "and this" });
  assert.equal(api.reloads, undefined);
  assert.ok(api.archivedAt);
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  assert.equal(api.reloads, 1);
  assert.equal(x.seat("api").id, api.id);
  assert.equal(x.to("api", "and this").length, 1);
});

test("the supervisor hears when work that waited for the budget starts a new chat", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 600 });
  await x.assign("api");
  await x.report("api");
  const api = x.seat("api");
  x.idle(api);
  x.used({ aiu: 655 });
  await x.look();
  x.agents.delete(api.id);
  await x.assign("api", { follow_up: "A-001", ask: "and this" });
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  assert.equal(x.to("api", "and this").length, 1);
  assert.equal(x.to("supervisor", "[notice: A-001] [capsule → supervisor] A-001 started api in a new chat, without its earlier conversation: Paseo did not show").length, 1);
});

test("an assignment that waits for another does not start by itself while the team is stopped", async (t) => {
  const x = await team(t);
  await x.budget({ hours: 2 });
  await x.assign("web");
  await x.assign("api", { after: ["A-001"] });
  await x.report("web");
  x.idle(x.seat("web"));
  x.used({ hours: 3 });
  await x.look();
  leaveStopped(x.root);
  const waits = () => rosterBudget(x.board(), x.root, 0, heldOf(x.compactor, x.root))!.stopped!.waiting.join("\n");
  assert.doesNotMatch(waits(), /A-002/, "its dependency holds it, not the budget");
  await x.call("close", { assignment: "A-001", nothing_learned: "nothing" });
  await x.watch.look();
  await settle();
  assert.equal(x.seat("api"), undefined);
  assert.match(waits(), /A-002 .* · api/);
  await setBudget(x.root, { hours: 10 }, false);
  await x.look();
  await x.look();
  assert.equal(x.to("api", "[assignment: A-002 ").length, 1);
});

test("nobody is reminded of anything while the team is stopped, and compaction waits", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("api");
  const api = x.seat("api");
  x.used({ aiu: 120 });
  await x.look();
  const before = x.sent.length;
  x.watch.turnStarted(api.id, api.metadata[IDENTITY]);
  await x.watch.turnEnded(api.id, api.metadata[IDENTITY], true);
  await x.watch.look();
  await settle();
  assert.equal(await x.compactor.wake(x.paseo, api.id, "[capsule → api] a note"), "budget");
  assert.equal(x.sent.length, before);
});

test("'Leave it stopped' takes the card away and keeps the team stopped; 'Another' is for that unit only", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100, hours: 5 });
  x.used({ aiu: 100, hours: 6 });
  await x.look();
  leaveStopped(x.root);
  assert.equal(rosterBudget(x.board(), x.root, 0, [])!.card, undefined);
  assert.ok(budgetState(x.root)!.stopped);
  await another(x.root, "aiu");
  assert.equal(budgetState(x.root)!.stopped!.unit, "hours");
});

test("a week starts again, and 'Count from now' too", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 }, true);
  x.used({ aiu: 150 });
  assert.ok(budgetState(x.root)!.stopped);
  assert.equal(budgetState(x.root, Date.now() + WEEK)!.stopped, undefined);
  await countFromNow(x.root);
  assert.equal(budgetState(x.root)!.figures[0]!.used, 0);
});

for (const unit of ["usd", "aiu"] as const) {
  test(`with spending already in the 5 minutes, a ${unit} count starts at 0 and then shows exactly what is spent`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T08:01:00Z") });
    const x = await team(t);
    const used = () => budgetState(x.root)!.figures[0]!.used;
    const starts = {
      "a first budget": () => setBudget(x.root, { [unit]: 0.5 }, false),
      "'Count from now'": () => countFromNow(x.root),
      "'Another'": () => another(x.root, unit),
    };
    x.used({ [unit]: 0.60081 });
    for (const [name, start] of Object.entries(starts)) {
      await start();
      assert.equal(used(), 0, `${name} starts at 0`);
      x.used({ [unit]: 0.2 });
      assert.equal(used(), 0.2, name);
      x.used({ [unit]: 0.3 });
      assert.equal(used(), 0.5, `${name}: the limit is reached exactly`);
      assert.ok(unit === "usd" ? budgetState(x.root)!.asks : budgetState(x.root)!.stopped, name);
    }
  });
}

test("after 'Another $0.5' the dollar card comes again when that is used up", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T08:01:00Z") });
  const x = await team(t);
  await x.budget({ usd: 0.5 });
  const card = () => rosterBudget(x.board(), x.root, 0, [])!.card;
  const told = () => x.notes.filter((n) => /dollar budget used up/.test(n.title)).length;
  x.used({ usd: 0.6 });
  await x.look();
  stopTeam(x.root);
  await another(x.root, "usd");
  await x.look();
  assert.equal(card(), undefined);
  t.mock.timers.tick(1000);
  x.used({ usd: 0.6 });
  await x.look();
  assert.equal(card()!.title, "Dollar budget used up: about $0.60 of $0.5");
  assert.equal(told(), 2);
});

for (const start of ["setBudget", "countFromNow", "another"] as const) {
  test(`what is booked while ${start} restarts a count is in the new period`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T08:01:00Z") });
    const x = await team(t);
    if (start !== "setBudget") await x.budget({ usd: 50, aiu: 100 });
    x.used({ usd: 1, aiu: 2 });
    const under = start === "setBudget" ? setBudget(x.root, { usd: 50, aiu: 100 }, false) : start === "countFromNow" ? countFromNow(x.root) : another(x.root, "usd");
    x.used({ usd: 0.25, aiu: 0.5 });
    await under;
    const figures = Object.fromEntries(budgetState(x.root)!.figures.map((f) => [f.unit, f.used]));
    assert.equal(figures.usd, 0.25);
    if (start !== "another") assert.equal(figures.aiu, 0.5);
  });
}

test("a member whose next assignment the budget holds says so, not that its earlier report is checked", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("web");
  await x.assign("api");
  await x.report("web");
  x.idle(x.seat("web"));
  x.idle(x.seat("api"));
  await x.assign("api", { after: ["A-001"], summary: "Tills" });
  const row = async (name: string) => {
    const roster = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
    addBudget(roster, x.board(), x.root, heldOf(x.compactor, x.root));
    return doing(roster.members.find((m) => m.name === name)!, roster).text;
  };
  x.used({ aiu: 101 });
  await x.look();
  await x.assign("web", { ask: "and this" });
  assert.equal(await row("web"), "work waits for the budget", "a follow-up held for its chat");
  assert.doesNotMatch(await row("api"), /budget/, "nothing of api's waits for the budget yet");
  await x.call("close", { assignment: "A-001", nothing_learned: "nothing" });
  await x.watch.look();
  await settle();
  assert.equal(await row("api"), "work waits for the budget", "only its start is held, with no message yet");
  await another(x.root, "aiu");
  await x.look();
  assert.doesNotMatch(await row("web"), /budget/);
});

test("while the budget stops the team, a finished job whose report waits is not waiting work, and its row does not say it is checked", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("web");
  const view = async () => {
    const roster = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
    addBudget(roster, x.board(), x.root, heldOf(x.compactor, x.root));
    return { card: roster.budget!.card, row: doing(roster.members.find((m) => m.name === "web")!, roster).text };
  };
  x.used({ aiu: 101 });
  await x.look();
  await x.report("web");
  x.idle(x.seat("web"));
  await x.assign("api");
  assert.equal(x.to("supervisor", "[assignment: A-001").length, 0, "the report waits");

  const stopped = await view();
  assert.deepEqual(stopped.card!.waiting, ["A-002 Carts · api"]);
  assert.deepEqual(stopped.card!.reports, ["A-001 Carts · web"]);
  assert.equal(stopped.row, "reported, the check waits for the budget");

  await another(x.root, "aiu");
  await x.look();
  await x.look();
  assert.equal(x.to("supervisor", "[assignment: A-001").length, 1);
  const after = await view();
  assert.equal(after.card, undefined);
  assert.equal(after.row, "reported, the supervisor checks it");
});

for (const limit of [0.0017, 1.1]) {
  test(`a budget of $${limit} shows clean figures and asks again at the figure it shows`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T08:01:00Z") });
    const x = await team(t);
    await x.budget({ usd: limit });
    const view = () => rosterBudget(x.board(), x.root, 0, [])!;
    const written: unknown[] = [];
    const buttons: string[] = [];
    for (let time = 1; time <= 3; time++) {
      t.mock.timers.tick(1000);
      x.used({ usd: limit });
      await x.look();
      written.push(view(), await x.call("lookup", { query: "" }), settingsBudget(x.board(), x.root));
      buttons.push(view().card!.buttons[0]!.label);
      if (time < 3) goOnDollars(x.root);
      assert.equal(x.notes.filter((n) => /dollar budget used up/.test(n.title)).length, time);
    }
    const figures = limit === 1.1 ? ["$2.2", "$3.3", "$4.4"] : ["$0.0034", "$0.0051", "$0.0068"];
    assert.deepEqual(buttons, figures.map((f) => `Go on, ask again at ${f}`));
    stopTeam(x.root);
    assert.equal(view().stopped!.buttons[0]!.label, `Another $${limit}`);
    written.push(view(), x.notes);
    const text = JSON.stringify(written);
    assert.doesNotMatch(text, /\$\d+\.\d*(000000|999999)/);
    assert.doesNotMatch(text, /of \$0(?![.\d])|at \$0(?![.\d])/);
  });
}

test("the supervisor is told once at 80 %", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 85 });
  await x.look();
  await x.look();
  const told = x.to("supervisor", "[notice: budget]");
  assert.equal(told.length, 1);
  assert.match(told[0]!, /used 85 of 100 AIU/);
});

test("dollars ask and do not stop, until the user says 'Stop the team'", async (t) => {
  const x = await team(t);
  await x.budget({ usd: 50 });
  x.used({ usd: 52 });
  await x.look();
  await x.look();
  assert.equal(x.notes.filter((n) => /dollar budget used up/.test(n.title)).length, 1);
  assert.equal(x.to("supervisor", "[notice: budget]").length, 0);
  assert.match(await x.assign("api"), /^A-001 started/);
  assert.equal(rosterBudget(x.board(), x.root, 0, [])!.card!.buttons[0]!.label, "Go on, ask again at $100");
  goOnDollars(x.root);
  assert.equal(rosterBudget(x.board(), x.root, 0, [])!.card, undefined);
  stopTeam(x.root);
  await x.look();
  assert.ok(budgetState(x.root)!.stopped);
  assert.equal(rosterBudget(x.board(), x.root, 0, [])!.card, undefined);
  await x.assign("web");
  assert.equal(x.to("web").length, 0);
  await setBudget(x.root, { usd: 100 }, false);
  await x.look();
  assert.equal(x.to("web", "A-002").length, 1);
});

for (const how of ["Stop the team", "Leave it stopped"] as const) {
  test(`after '${how}' the Team view says why, what waits and the way on, and the user is not pushed`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T08:00:00Z") });
    const x = await team(t);
    const dollars = how === "Stop the team";
    await x.budget(dollars ? { usd: 50 } : { aiu: 100 });
    x.used(dollars ? { usd: 52 } : { aiu: 101 });
    await x.look();
    if (dollars) stopTeam(x.root);
    else leaveStopped(x.root);
    await x.assign("web");
    const pushes = x.notes.length;
    x.watch.add(x.root);
    for (let i = 0; i < 12; i++) { t.mock.timers.tick(60_000); await x.watch.look(); }
    await settle();

    assert.deepEqual(x.notes.slice(pushes), []);
    const roster = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
    assert.equal(roster.still, null, "nothing under Needs you");
    const view = rosterBudget(x.board(), x.root, 0, heldOf(x.compactor, x.root))!;
    assert.equal(view.card, undefined);
    assert.equal(view.stopped!.title, dollars ? "Dollar budget used up: about $52.00 of $50" : "AIU budget used up: 101 of 100 AIU");
    assert.equal(view.stopped!.lines[0], dollars ? "You stopped the team at this budget. Nothing new starts." : "You left the team stopped. Nothing new starts.");
    assert.match(view.stopped!.waiting.join("\n"), /A-001 Carts · web/);
    assert.deepEqual(view.stopped!.buttons.map((b) => [b.label, b.action]), [[dollars ? "Another $50" : "Another 100 AIU", "another"], ["Change budget", "change"]]);

    await another(x.root, dollars ? "usd" : "aiu");
    await x.look();
    assert.equal(x.to("web", "A-001").length, 1, "the offered button lets the team go on");
  });
}

test("a kept stop of a weekly budget says when the stop ends, not that the team goes on", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 }, true);
  x.used({ aiu: 101 });
  await x.look();
  leaveStopped(x.root);
  assert.match(rosterBudget(x.board(), x.root, 0, [])!.stopped!.lines[1]!, /^The budget stops holding work back at its next start: /);
});

test("an urgent alert is not started but the user is told once; it goes out when the team goes on", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T08:00:00Z") });
  const x = await team(t);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  writeFileSync(join(x.root, "list"), "a\tShop is down\n");
  addTrigger(x.root, { name: "list", command: "cat list", every: 1, by: "user", approved: true, sendFirst: true, urgent: ["*"] });
  x.watch.add(x.root);
  await x.look();
  const pass = async () => { t.mock.timers.tick(11 * 60_000); for (let i = 0; i < 2; i++) { await x.watch.look(); await x.watch.events.settled(); } await settle(); };
  await pass();
  await pass();
  assert.equal(x.to("supervisor", "[notice: events]").length, 0);
  assert.equal(readStore(x.root).events.length, 1);
  assert.equal(x.notes.filter((n) => /urgent alert, not started/.test(n.title)).length, 1);
  await another(x.root, "aiu");
  await x.look();
  await pass();
  assert.equal(x.to("supervisor", "Shop is down").length, 1);
});

test("a review waits; a reload changes nothing; it goes out once", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("api", { review: "web" });
  const api = x.seat("api");
  x.used({ aiu: 101 });
  await x.look();
  await x.report("api");
  await x.watch.turnEnded(api.id, api.metadata[IDENTITY], true);
  x.idle(api);
  await settle();
  assert.equal(x.seat("web"), undefined, "no reviewer is started");

  const again = x.restart();
  Object.assign(again.compactor, { host: Promise.resolve({ paseo: x.paseo }) });
  const before = x.sent.length;
  await again.look();
  assert.equal(x.sent.length, before);

  // Only the new instance releases.
  const fresh = () => lookAtBudget({ paseo: x.paseo, reported: x.approvals.reported, compactor: again.compactor, approvals: x.approvals, watch: again.watch }, x.board(), x.root);
  await another(x.root, "aiu");
  await fresh();
  await fresh();
  await settle();
  assert.equal(x.to("web", "A-002").length, 1);
});

test("a message that interrupts does not queue into a turn when the limit is reached while it is being sent", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("api");
  const api = x.seat("api");
  api.status = "running";
  // The use is counted during the last wait before the send.
  x.compactor.waitsForTurn = async () => { x.used({ aiu: 101 }); return true; };
  await x.assign("api", { follow_up: "A-001", ask: "stop and do this", now: true });
  assert.equal(x.to("api", "stop and do this").length, 0);
  assert.equal(api.queue.length, 0);
  x.compactor.waitsForTurn = undefined;
  x.idle(api);
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  await settle();
  assert.equal(x.to("api", "stop and do this").length, 1);
});

test("a team that waits after Paseo closed goes on after 'Continue'", async (t) => {
  const x = await team(t);
  chooseAfterClose(x.board(), "wait");
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  await x.look();
  await x.assign("web");
  await another(x.root, "aiu");
  x.watch.hold(x.root);
  await x.look();
  assert.equal(x.to("web").length, 0);
  x.watch.release(x.root);
  await x.look();
  await x.look();
  assert.equal(x.to("web", "A-001").length, 1);
});

test("a newer message that interrupts takes along the older one that waits for a chat", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  await x.look();
  await x.assign("api", { ask: "the old way" });
  await x.assign("api", { follow_up: "A-001", ask: "the new way", now: true });
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  const got = x.to("api");
  assert.equal(got.length, 1);
  assert.match(got[0]!, /the new way[\s\S]*Earlier about A-001[\s\S]*the old way/);
  const file = readBudget(x.root);
  assert.equal(file && file !== "unreadable" ? file.parked : "?", undefined);
});

/** Runs `then` after the first new chat has been made. */
function afterFirstChat(x: Awaited<ReturnType<typeof team>>, then: () => void) {
  const ref = x.paseo.workspaces.ref.bind(x.paseo.workspaces);
  let done = false;
  x.paseo.workspaces.ref = ((id: string) => {
    const w = ref(id);
    return { ...w, agents: { ...w.agents, create: async (o: unknown) => { const r = await w.agents.create(o as never); if (!done) { done = true; then(); } return r; } } };
  }) as typeof x.paseo.workspaces.ref;
}

test("a limit that fills again while waiting messages go out stops after the one that is under way", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  await x.look();
  await x.assign("api");
  await x.assign("web");
  await another(x.root, "aiu");
  afterFirstChat(x, () => x.used({ aiu: 101 }));
  await x.look();
  assert.equal(x.to("api").length + x.to("web").length, 1);
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  assert.deepEqual([x.to("api").length, x.to("web").length], [1, 1]);
});

test("after a restart between a send and its removal, what arrived is not sent again and what did not is sent", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("api");
  await x.assign("web");
  const api = x.seat("api"), text = x.to("api")[0]!;
  const budgetFile = join(eventsDir(x.root), "budget.json");
  const b = JSON.parse(readFileSync(budgetFile, "utf8"));
  b.parked = [{ seat: "api", text, sending: Date.now() }, { seat: "web", text: x.to("web")[0]!.replace("do web", "do web again"), sending: Date.now() }];
  writeFileSync(budgetFile, JSON.stringify(b));
  api.history = [{ timestamp: new Date().toISOString(), item: { type: "user_message", text } }];
  await x.look();
  await x.look();
  assert.equal(x.to("api").length, 1);
  assert.equal(x.to("web", "do web again").length, 1);
});

test("a withdrawal that fails later keeps what was already taken back, in order", async (t) => {
  const x = await team(t);
  await x.assign("api");
  const api = x.seat("api");
  api.status = "running";
  for (const n of ["first", "second"]) await x.compactor.wake(x.paseo, api.id, `[capsule → api] ${n} note`);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  const queue = x.paseo.agents.ref(api.id).queue, ref = x.paseo.agents.ref.bind(x.paseo.agents);
  let calls = 0, broken = true;
  x.paseo.agents.ref = ((id: string) => {
    const a = ref(id);
    return { ...a, queue: { ...a.queue, withdraw: async (m: string) => { if (broken && id === api.id && ++calls === 2) throw new Error("no connection"); return a.queue.withdraw(m); } } };
  }) as typeof x.paseo.agents.ref;
  assert.ok(queue);
  await x.look();
  assert.equal(api.queue.length, 1);
  await x.compactor.wake(x.paseo, api.id, "[capsule → api] third note");
  broken = false;
  await x.look();
  assert.equal(api.queue.length, 0);
  x.idle(api);
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  await settle();
  const last = x.to("api", "third note").at(-1)!;
  assert.ok(last.indexOf("first note") < last.indexOf("second note") && last.indexOf("second note") < last.indexOf("third note"), last);
});

test("the start of the count is named for each limit where they differ, and a small limit as typed", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 0.05, hours: 5 });
  x.used({ aiu: 1 });
  await x.look();
  assert.match(rosterBudget(x.board(), x.root, 0, [])!.card!.title, /of 0\.05 AIU/);
  await another(x.root, "aiu");
  assert.match(settingsBudget(x.board(), x.root).since!, /Counted since .+ \(hours\), .+ \(AIU\)\./);
});

test("a message that waits in Paseo's queue is taken back and sent once later", async (t) => {
  const x = await team(t);
  await x.assign("api");
  const api = x.seat("api");
  api.status = "running";
  await x.compactor.wake(x.paseo, api.id, "[capsule → api] queued note");
  assert.equal(api.queue.length, 1);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  await x.look();
  assert.equal(api.queue.length, 0);
  x.idle(api);
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  await settle();
  assert.equal(x.to("api", "queued note").length, 2, "the send into the queue, then the one that reaches the chat");
  assert.equal(api.queue.length, 0);
});

test("with a limit, nothing is put into Paseo's queue of a running member", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  await x.assign("api");
  const api = x.seat("api");
  api.status = "running";
  const before = x.sent.length;
  assert.equal(await x.compactor.wake(x.paseo, api.id, "[capsule → api] a note"), "queued");
  assert.equal(x.sent.length, before);
});

test("a clone is not started while the team is stopped, and starts once", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  await x.look();
  await x.assign("api", { clone: true });
  assert.equal(x.seat("api-clone1"), undefined);
  await another(x.root, "aiu");
  await x.look();
  await x.look();
  assert.equal(x.to("api-clone1", "A-001").length, 1);
});

test("Team settings send the budget only when it changed; a word is refused and an empty field is no limit", async () => {
  const { settingsPatch, settingsMissing } = await import("../client/members.ts");
  const before = { purpose: "p", rules: [], members: 2, models: ["m"], afterClose: "continue" as const, budget: { hours: "", aiu: "600", usd: "", weekly: false } };
  assert.equal(settingsPatch(before, before).budget, undefined);
  assert.deepEqual(settingsPatch(before, { ...before, budget: { ...before.budget, hours: "1,5" } }).budget, { hours: 1.5, aiu: 600, weekly: false });
  assert.deepEqual(settingsPatch(before, { ...before, budget: { hours: "", aiu: " ", usd: "", weekly: true } }).budget, { weekly: false });
  assert.ok(settingsMissing(settingsPatch(before, { ...before, budget: { ...before.budget, usd: "ten" } })));
});

test("Team settings say who is not counted", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100, usd: 5 }, true);
  const s = settingsBudget(x.board(), x.root);
  assert.equal(s.aiu, 100);
  assert.match(s.next!, /^Next start: /);
  assert.equal(s.notes.aiu, undefined);
  assert.equal(s.notes.usd, "No member is counted in dollars, so this limit is never reached.");
  // The settings leave that field out until a value stands in it.
  assert.deepEqual(s.unused, ["usd"]);
  await setBudget(x.root, {}, false);
  assert.equal(budgetState(x.root), undefined);
});

/** The fake Paseo, which can also name its agents, as a start of the plugin asks it to. */
/** A member in a long turn, with everything that reaches its chat: sent at rest or into the turn, or started from Paseo's queue. */
async function longTurn(t: TestContext, poll = 5) {
  const x = await team(t);
  await x.assign("api");
  const api = x.seat("api");
  x.watch.turnStarted(api.id, api.metadata[IDENTITY]);
  api.status = "running";
  const arrived: string[] = [], lost = new Set<string>();
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  const broken = { withdraw: "" as "" | "reply" | "call" };
  x.paseo.agents.ref = ((id: string) => {
    const a = ref(id);
    if (id !== api.id) return a;
    return { ...a,
      // A take-back that fails: the message stays in the queue, or it is gone and Capsule does not learn it.
      queue: { ...a.queue, withdraw: async (m: string) => {
        if (broken.withdraw === "call") throw new Error("no connection");
        const r = await a.queue.withdraw(m);
        if (broken.withdraw === "reply") throw new Error("the reply was lost");
        return r;
      } },
      send: async (text: string, o: { activeTurnBehavior: string }) => {
        if (api.status !== "running" || o.activeTurnBehavior !== "queue") arrived.push(text);
        return a.send(text, o as never);
      } };
  }) as typeof x.paseo.agents.ref;
  let compactor = x.compactor, watch = x.watch;
  const quick = () => Object.assign(compactor, { host: Promise.resolve({ paseo: x.paseo }), waits: { ...(compactor as unknown as { waits: object }).waits, poll, look: 5, retry: 5 } });
  quick();
  const around = () => ({ paseo: x.paseo, reported: x.approvals.reported, compactor, approvals: x.approvals, watch });
  const wire = () => { watch.lookBudget = (_paseo, b, root) => lookAtBudget(around(), b, root); };
  wire();
  const look = async () => { await lookAtBudget(around(), x.board(), x.root); await settle(); };
  const send = async (mark: string) => { await compactor.wake(x.paseo, api.id, `[capsule → api] ${mark}.`); };
  const restart = async () => {
    compactor.stop();
    ({ compactor, watch } = x.restart());
    quick();
    wire();
    compactor.recover(x.root);
    compactor.release(x.root);
    await settle();
  };
  /** The turn ends, the budget is out of the way, and everything comes to rest. */
  const end = async () => {
    broken.withdraw = "";
    api.status = "idle";
    for (const item of api.queue.splice(0)) {
      arrived.push(item.text);
      (api.calls ??= []).push({ id: item.id, text: item.text, at: new Date().toISOString() });
    }
    await setBudget(x.root, { aiu: 1e6 }, false);
    for (let i = 0; i < 4; i++) await look();
  };
  const times = (mark: string) => arrived.reduce((n, text) => n + text.split(`${mark}.`).length - 1, 0);
  return { ...x, api, broken, look, send, restart, end, times };
}

test("lowering the limit in a turn keeps what was taken back from Paseo's queue beside what waits for the turn", async (t) => {
  // What waits for the end of the turn looks again only after the stop has taken back Paseo's queue.
  const x = await longTurn(t, 2000);
  await x.send("first");
  await x.send("second");
  assert.equal(x.api.queue.length, 2);
  x.used({ aiu: 100 });
  await x.budget({ aiu: 1000 });
  await x.send("third");
  // It is at rest, waiting for the turn, before the limit is lowered.
  await settle();
  await x.budget({ aiu: 50 });
  await x.look();
  await new Promise((r) => setTimeout(r, 2500));
  await x.end();
  assert.deepEqual(["first", "second", "third"].map(x.times), [1, 1, 1]);
});

test("a message that could not be taken back is not sent a second time with the next one", async (t) => {
  const x = await longTurn(t);
  await x.send("first");
  x.used({ aiu: 100 });
  x.broken.withdraw = "call";
  await x.budget({ aiu: 50 });
  await x.look();
  x.broken.withdraw = "";
  // The next message takes what is kept with it, after the budget was taken away.
  await setBudget(x.root, {}, false);
  await x.send("second");
  await x.end();
  assert.deepEqual(["first", "second"].map(x.times), [1, 1]);
});

for (const path of ["handed over when the team goes on", "taken along by the next message"] as const) {
  test(`a restart after Paseo took a kept message, before that was noted, does not send it again (${path})`, async (t) => {
    const x = await longTurn(t);
    const file = join(x.root, ".team", "run", "compacting.json");
    x.api.status = "idle";
    await x.budget({ aiu: 100 });
    x.used({ aiu: 101 });
    await x.look();
    await x.send("first");
    assert.equal(x.times("first"), 0);
    // As the files are while Paseo has the message and the plugin has no reply yet.
    let then = "", id = "";
    x.fail.hold = async () => {
      then = readFileSync(file, "utf8");
      id = (JSON.parse(then) as { going?: { id: string } }[]).find((c) => c.going)?.going?.id ?? "";
    };
    if (path === "handed over when the team goes on") await setBudget(x.root, { aiu: 1e6 }, false);
    else { await setBudget(x.root, {}, false); await x.send("second"); }
    for (let i = 0; i < 4; i++) await x.look();
    x.fail.hold = undefined;
    assert.equal(x.times("first"), 1);
    assert.ok(id, "the send is noted before it goes out");
    x.api.calls = [...(x.api.calls ?? []), { id, text: x.sent.at(-1)!.text, at: new Date().toISOString() }];
    x.compactor.stop();
    writeFileSync(file, then);
    await x.restart();
    await x.end();
    await x.send("third");
    assert.deepEqual(["first", "third"].map(x.times), [1, 1]);
  });
}

for (const restarted of [false, true]) {
  test(`two messages with the same text both arrive when the reply to the first take-back is lost${restarted ? ", also after a restart" : ""}`, async (t) => {
    const x = await longTurn(t);
    await x.send("same");
    await x.send("same");
    assert.equal(x.api.queue.length, 2);
    x.broken.withdraw = "reply";
    x.used({ aiu: 100 });
    await x.budget({ aiu: 50 });
    await x.look();
    x.broken.withdraw = "";
    if (restarted) await x.restart();
    await x.look();
    await x.end();
    assert.equal(x.times("same"), 2);
  });
}

test("whatever is done to the budget in one turn, also over a restart, each message arrives once", async (t) => {
  let seed = 1;
  const pick = <T>(list: T[]) => list[(seed = (seed * 48271) % 2147483647) % list.length]!;
  for (let history = 0; history < 40; history++) {
    const x = await longTurn(t), sent: string[] = [], did: string[] = [];
    x.used({ aiu: 100 });
    for (let step = 0; step < 12; step++) {
      const op = pick(["send", "send", "send", "over", "over", "under", "off", "restart", "lost"]);
      did.push(op);
      // Now and then the same words again: two messages all the same.
      if (op === "send") { sent.push(pick([`m${history}-${step}`, `m${history}-${step}`, `same${history}`])); await x.send(sent.at(-1)!); }
      else if (op === "restart") await x.restart();
      else if (op === "lost") x.broken.withdraw = x.broken.withdraw ? "" : pick(["reply", "call"]);
      else if (op === "off") await setBudget(x.root, {}, false);
      else await x.budget({ aiu: op === "over" ? 50 : 1000 });
      await x.look();
    }
    await x.end();
    assert.deepEqual(sent.map(x.times), sent.map((mark) => sent.filter((s) => s === mark).length), `history ${history}: ${did.join(" ")}`);
  }
});

const listing = (x: Awaited<ReturnType<typeof team>>) => ({ ...x.paseo, agents: { ...x.paseo.agents, list: async () => ({ entries: [...x.agents.values()].map((a) => ({ agent: Object.assign(a, { pendingPermissions: [] }) })) }) } }) as unknown as typeof x.paseo;

/** Parks work for the budget, then starts the plugin again as after Paseo was closed. */
async function startedAgain(t: TestContext, why: "after_close=wait" | "no turn in 12 h") {
  const x = await team(t);
  if (why === "after_close=wait") chooseAfterClose(x.board(), "wait");
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  await x.look();
  await x.assign("web");
  assert.equal(x.to("web").length, 0);
  if (why === "no turn in 12 h") {
    const file = join(x.root, ".team", "run", "watch.json"), s = JSON.parse(readFileSync(file, "utf8"));
    for (const id of Object.keys(s.ranAt)) s.ranAt[id] -= 13 * HOUR;
    writeFileSync(file, JSON.stringify(s));
  }
  for (const a of x.agents.values()) a.status = "closed";
  const again = x.restart();
  Object.assign(again.compactor, { host: Promise.resolve({ paseo: x.paseo }) });
  const around = () => ({ paseo: x.paseo, reported: x.approvals.reported, compactor: again.compactor, approvals: x.approvals, watch: again.watch });
  again.watch.lookBudget = (_paseo, b, root) => lookAtBudget(around(), b, root);
  await recover(listing(x), x.approvals, again.compactor, again.watch, new Set());
  const look = async () => { await lookAtBudget(around(), x.board(), x.root); await settle(); };
  const line = () => again.watch.interrupted(x.board(), x.root, [{ agent: x.sup as never, me: x.sup.metadata[IDENTITY] }]);
  const goOn = async () => { await continueTeam(listing(x), x.approvals, again.compactor, again.watch, x.root, x.board()); await settle(); };
  return { ...x, watch: again.watch, compactor: again.compactor, look, line, goOn };
}

for (const why of ["after_close=wait", "no turn in 12 h"] as const) for (const end of ["Another", "a raise"] as const) {
  test(`parked work held after a restart (${why}) is offered for Continue after ${end}, and goes out once`, async (t) => {
    const x = await startedAgain(t, why);
    if (end === "Another") await another(x.root, "aiu");
    else await setBudget(x.root, { aiu: 500 }, false);
    await x.look();
    assert.equal(x.to("web").length, 0);
    assert.match(x.line()?.text ?? "", /1 held message not yet sent/);
    await x.goOn();
    await x.look();
    await x.goOn();
    assert.equal(x.to("web", "A-001").length, 1);
    assert.equal(x.line(), null);
  });
}

test("Continue while the budget stop is still on starts no turn, and the work goes out when the stop ends", async (t) => {
  const x = await startedAgain(t, "after_close=wait");
  const before = x.sent.length;
  await x.goOn();
  await x.look();
  assert.equal(x.sent.length, before);
  await another(x.root, "aiu");
  await x.look();
  assert.equal(x.to("web", "A-001").length, 1);
});

for (const restarted of [false, true]) {
  test(`a message whose take-back reply is lost is still sent after the stop${restarted ? ", also after a restart" : ""}`, async (t) => {
    const x = await team(t);
    await x.assign("api");
    const api = x.seat("api");
    api.status = "running";
    await x.compactor.wake(x.paseo, api.id, "[capsule → api] queued note");
    await x.budget({ aiu: 100 });
    x.used({ aiu: 101 });
    const ref = x.paseo.agents.ref.bind(x.paseo.agents);
    x.paseo.agents.ref = ((id: string) => {
      const a = ref(id);
      return { ...a, queue: { ...a.queue, withdraw: async (m: string) => { await a.queue.withdraw(m); throw new Error("the reply was lost"); } } };
    }) as typeof x.paseo.agents.ref;
    await x.look();
    assert.equal(api.queue.length, 0);
    x.paseo.agents.ref = ref;
    let compactor = x.compactor, watch = x.watch;
    if (restarted) {
      ({ compactor, watch } = x.restart());
      Object.assign(compactor, { host: Promise.resolve({ paseo: x.paseo }) });
    }
    const look = async () => { await lookAtBudget({ paseo: x.paseo, reported: x.approvals.reported, compactor, approvals: x.approvals, watch }, x.board(), x.root); await settle(); };
    await look();
    x.idle(api);
    await another(x.root, "aiu");
    await look();
    await look();
    assert.equal(x.to("api", "queued note").length, 2, "queued once, taken back, sent once");
  });
}

test("a take-back that did not happen leaves the message to Paseo's queue, without a second copy", async (t) => {
  const x = await team(t);
  await x.assign("api");
  const api = x.seat("api");
  api.status = "running";
  await x.compactor.wake(x.paseo, api.id, "[capsule → api] queued note");
  await x.budget({ aiu: 100 });
  x.used({ aiu: 101 });
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  x.paseo.agents.ref = ((id: string) => {
    const a = ref(id);
    return { ...a, queue: { ...a.queue, withdraw: async () => { throw new Error("no connection"); } } };
  }) as typeof x.paseo.agents.ref;
  await x.look();
  await x.look();
  x.paseo.agents.ref = ref;
  await another(x.root, "aiu");
  await x.look();
  assert.equal(api.queue.length, 1);
  assert.equal(x.to("api", "queued note").length, 1);
});

test("the 80 % notice waits while the team waits for Continue, and then comes once", async (t) => {
  const x = await team(t);
  await x.budget({ aiu: 100 });
  x.used({ aiu: 85 });
  x.watch.hold(x.root);
  await x.look();
  await x.look();
  assert.equal(x.to("supervisor", "[notice: budget]").length, 0);
  x.watch.release(x.root);
  await x.look();
  await x.look();
  assert.equal(x.to("supervisor", "[notice: budget]").length, 1);
});
