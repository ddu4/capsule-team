// The supervisor's side of Events: the trigger tool, the user's yes, and dealing with events.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { addTrigger, changeSettings, changeTrigger, switchTrigger, readSettings, readStore, setChecking } from "../server/event-store.ts";
import { answerAsk, asksView } from "../server/event-tools.ts";
import { needsApproval } from "../server/event-run.ts";
import { roleOf } from "../server/instructions.ts";
import { installSkills, skillsOf } from "../server/skills.ts";
import { openTeam } from "../server/team.ts";
import { IDENTITY, triggerCardWords } from "../shared/team.ts";
import { setUp } from "./paseo.ts";

async function team(t: TestContext) {
  const x = setUp(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await x.create();
  x.sent.length = 0;
  const sup = x.seat("supervisor"), me = sup.metadata[IDENTITY];
  x.watch.add(x.root);
  const list = (text: string) => writeFileSync(join(x.root, "list"), text);
  list("");
  const trigger = (action: string, more: object = {}) => x.call(sup, "trigger", { action, name: "list", ...more });
  const add = (more: object = {}) => trigger("add", { watches: "the list file", command: "cat list", ...more });
  const pass = async (minutes = 0) => { t.mock.timers.tick(minutes * 60_000 + 1000); await x.watch.look(); await x.watch.events.settled(); await x.watch.look(); };
  const titles = () => x.notes.map((n) => n.title);
  const board = () => openTeam(x.root)!;
  /** Registers a command that needs a yes, and gives it. */
  const yes = async (command: string) => { await add({ command }); return answerAsk(board(), x.root, asksView(x.root)[0].request, true); };
  return { ...x, sup, me, list, trigger, add, yes, pass, titles, board };
}

const SEND = "curl -d x https://example.invalid";

test("a command that may run is tried and registered at once, and the user is told in one line", async (t) => {
  const x = await team(t);
  x.list("a\tfirst\tP1\n");
  const test_ = await x.trigger("test", { command: "cat list" });
  assert.match(test_, /It lists 1 thing now[\s\S]*> a · first/);
  assert.equal(readSettings(x.root), undefined);
  assert.match(await x.add(), /^Registered: list, every 15 min/);
  const [t1] = readSettings(x.root)!.triggers;
  assert.deepEqual([t1.watches, t1.by, t1.approved], ["the list file", "supervisor", false]);
  assert.deepEqual(x.titles(), ["Now watching"]);
  assert.match(await x.trigger("list"), /list: the list file · every 15 min; nothing is urgent · not run yet\n {2}cat list/);
  await assert.rejects(x.add(), /already a trigger/);
  await assert.rejects(x.trigger("add", { name: "other", command: "cat list" }), /Give watches/);
});

test("a command that fails is told in plain words and not saved; an unknown program names the PATH", async (t) => {
  const x = await team(t);
  assert.match(await x.add({ command: "cat no-such-file" }), /^Not saved\. The command did not work: exit 1: .*no-such-file/);
  assert.match(await x.yes("no-such-program-here"), /not saved[\s\S]*exit 127[\s\S]*with this PATH: \S[\s\S]*command -v NAME/);
  assert.deepEqual(readSettings(x.root)!.triggers, []);
});

test("with 20 triggers the supervisor's add is refused before anything is run or asked", async (t) => {
  const x = await team(t);
  for (let i = 0; i < 20; i++) addTrigger(x.root, { name: `t${i}`, command: "cat list", every: 5, by: "user", approved: true });
  await assert.rejects(x.add({ command: "eval cat list" }), /at most 20\. Remove one/);
  assert.equal(asksView(x.root).length, 0);
});

test("with checking switched off, adding or testing puts a card, and nothing runs before the user allows it", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  addTrigger(x.root, { name: "old", watches: "old list", command: "cat no-such-file", every: 5, by: "user", approved: true });
  setChecking(x.root, false);
  const before = x.titles().length;
  assert.match(await x.add(), /^Not registered yet: the user is asked, because "Check for new events" is off/);
  assert.equal(x.titles().at(-1), "Switch on \"Check for new events\"?");
  assert.equal(x.titles().length, before + 1);
  assert.equal(readSettings(x.root)!.triggers.length, 1);
  const [ask] = asksView(x.root);
  assert.deepEqual([ask.action, ask.switchOn], ["add", { also: ["old list (every 5 min)"] }]);
  await x.pass(20);
  assert.equal(readStore(x.root).state.old?.ran, undefined);

  // Another trigger would now run as well: the card no longer says all, so a yes to it does not count.
  addTrigger(x.root, { name: "new", command: "cat list", every: 5, by: "user", approved: true });
  await assert.rejects(answerAsk(x.board(), x.root, ask.request, true), /card has changed/);
  assert.equal(readSettings(x.root)!.off, true);
  const [again] = asksView(x.root);
  assert.equal(again.switchOn!.also.length, 2);
  assert.match(await answerAsk(x.board(), x.root, again.request, true), /^The user said yes: list [\s\S]*It lists 1 thing/);
  assert.equal(readSettings(x.root)!.off, undefined);
  assert.deepEqual(readSettings(x.root)!.triggers.map((q) => q.name), ["old", "new", "list"]);
  assert.equal(asksView(x.root).length, 0);
});

test("a test with checking off runs once after the yes and saves nothing; a no leaves the switch off", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  setChecking(x.root, false);
  assert.match(await x.trigger("test", { command: "cat list" }), /^Not tested yet/);
  const [first] = asksView(x.root);
  assert.equal(first.action, "test");
  assert.match(await answerAsk(x.board(), x.root, first.request, false), /said no[\s\S]*stays off/);
  assert.equal(readSettings(x.root)!.off, true);
  await x.trigger("test", { command: "cat list" });
  assert.match(await answerAsk(x.board(), x.root, asksView(x.root)[0].request, true), /the test of list ran and nothing is saved[\s\S]*It lists 1 thing/);
  assert.deepEqual([readSettings(x.root)!.off, readSettings(x.root)!.triggers.length], [undefined, 0]);
  // With the switch on nothing is asked.
  assert.match(await x.trigger("test", { command: "cat list" }), /^It lists 1 thing/);
  assert.equal(asksView(x.root).length, 0);
});

test("with checking off, one card covers a test that also needs approval; the command runs only on a yes", async (t) => {
  const x = await team(t);
  writeFileSync(join(x.root, "check.sh"), "echo run >> ran.log\n");
  setChecking(x.root, false);
  assert.match(await x.trigger("test", { command: "sh check.sh" }), /^Not tested yet: the user is asked/);
  assert.equal(asksView(x.root)[0].action, "test");
  await x.pass(20);
  assert.equal(existsSync(join(x.root, "ran.log")), false);
  assert.match(await answerAsk(x.board(), x.root, asksView(x.root)[0].request, true), /test of list ran and nothing is saved/);
  assert.equal(readFileSync(join(x.root, "ran.log"), "utf8"), "run\n");
  assert.equal(readSettings(x.root)!.off, undefined);
});

test("a replacement that fails leaves checking off, so the old command does not run", async (t) => {
  const x = await team(t);
  addTrigger(x.root, { name: "list", watches: "the list", command: "cat list", every: 1, by: "user", approved: true });
  setChecking(x.root, false);
  await x.trigger("change", { command: "cat no-such-file" });
  const [ask] = asksView(x.root);
  assert.deepEqual(ask.switchOn!.also, []);
  assert.match(await answerAsk(x.board(), x.root, ask.request, true), /not saved\. This did not switch on "Check for new events"\./);
  await x.pass(20);
  assert.deepEqual([readSettings(x.root)!.off, readStore(x.root).state.list?.ran], [true, undefined]);
});

test("a change of a trigger that is off by itself leaves it off, and says so", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  addTrigger(x.root, { name: "list", watches: "the list", command: "cat list", every: 1, by: "user", approved: true });
  switchTrigger(x.root, "list", false, "user");
  setChecking(x.root, false);
  await x.trigger("change", { command: "cat ./list" });
  assert.equal(asksView(x.root)[0].staysOff, true);
  assert.match(await answerAsk(x.board(), x.root, asksView(x.root)[0].request, true), /list \(the list\) is changed and stays off\. "Check for new events" is on now/);
  assert.equal(readSettings(x.root)!.triggers[0].on, false);
});

test("a test's card says it runs once and saves nothing, whatever another card did to the switch", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  const words = (action: string) => triggerCardWords(asksView(x.root).find((r) => r.action === action)!);
  const once = /The command below runs once to test it, and nothing is saved\./;
  const both = async () => {
    setChecking(x.root, false);
    await x.trigger("test", { name: "once", command: "cat list" });
    await x.add();
    assert.match(words("test").does, once);
  };
  const allow = (action: string) => answerAsk(x.board(), x.root, asksView(x.root).find((r) => r.action === action)!.request, true);

  await both();
  await allow("add");
  const test_ = words("test");
  assert.equal(test_.title, "Test this once? once");
  assert.match(test_.does, once);
  assert.doesNotMatch(test_.does, /switch/);
  assert.doesNotMatch(Object.values(test_).join(" "), /undefined|\d+ min/);
  await allow("test");

  changeSettings(x.root, (s) => { s.triggers = []; });
  await both();
  await allow("test");
  assert.equal(words("add").title, "Watch this? the list file");
  assert.doesNotMatch(Object.values(words("add")).join(" "), /undefined|switch/i);
});

test("a failed test does not claim checking is off when another card switched it on meanwhile", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  setChecking(x.root, false);
  await x.trigger("test", { name: "slow", command: "sleep 0.5; cat no-such-file" });
  await x.trigger("test", { name: "quick", command: "cat list" });
  const [slow, quick] = asksView(x.root);
  const failing = answerAsk(x.board(), x.root, slow.request, true);
  await answerAsk(x.board(), x.root, quick.request, true);
  const said = await failing;
  assert.equal(readSettings(x.root)!.off, undefined);
  assert.match(said, /not saved\. This did not switch on "Check for new events"\./);
  assert.doesNotMatch(said, /stays off/);
});

test("a card from before the switch went off offers it too", async (t) => {
  const x = await team(t);
  assert.match(await x.add({ command: "eval cat list" }), /Not registered yet/);
  const [ask] = asksView(x.root);
  assert.equal(ask.switchOn, undefined);
  setChecking(x.root, false);
  await assert.rejects(answerAsk(x.board(), x.root, ask.request, true), /card has changed/);
  assert.match(await answerAsk(x.board(), x.root, asksView(x.root)[0].request, true), /^The user said yes/);
  assert.equal(readSettings(x.root)!.off, undefined);
});

test("a change while checking is switched off still tells the user, and promises only that no event is sent", async (t) => {
  const x = await team(t);
  assert.match(await x.add(), /^Registered/);
  setChecking(x.root, false);
  const before = x.titles().length;
  const reply = await x.trigger("change", { every: 30 });
  assert.match(reply, /no trigger runs and no event is sent/);
  assert.equal(x.titles().length, before + 1);
});

test("a command that needs a yes, or whose reach cannot be told, waits for the user and is not run before", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  for (const command of [SEND, "eval cat list"]) {
    const text = await x.add({ command });
    assert.match(text, /Not registered yet: the user is asked[\s\S]*not tested|Not registered yet: the user is asked/);
  }
  const [ask] = asksView(x.root);
  assert.equal(asksView(x.root).length, 1);
  assert.deepEqual([ask.command, ask.found], ["eval cat list", "Not tested."]);
  assert.match(x.notes.at(-1)!.body, /^the list file \(every 15 min.*You are asked because .*Command: eval cat list$/);
  assert.equal(readSettings(x.root)!.triggers.length, 0);
  await assert.rejects(answerAsk(x.board(), x.root, "nothing", true), /not there/);
  assert.match(await answerAsk(x.board(), x.root, ask.request, true), /^The user said yes: list [\s\S]*It lists 1 thing/);
  assert.equal(readSettings(x.root)!.triggers[0].approved, true);
  assert.equal(asksView(x.root).length, 0);
  // Changing the command is judged like a new one.
  assert.match(await x.trigger("change", { command: SEND }), /Not registered yet/);
  assert.equal(readSettings(x.root)!.triggers[0].command, "eval cat list");
  assert.match(await answerAsk(x.board(), x.root, asksView(x.root)[0].request, false), /said no/);
  assert.equal(readSettings(x.root)!.triggers[0].command, "eval cat list");
  assert.match(await x.trigger("change", { every: 30 }), /^Changed: list, every 30 min/);
  assert.equal(readSettings(x.root)!.triggers[0].approved, true);
});

test("a script of the workspace waits for the user; what the user switched off or removed comes back only with a yes", async (t) => {
  const x = await team(t);
  writeFileSync(join(x.root, "check.sh"), "cat list\n");
  assert.match(await x.add({ name: "s", command: "sh check.sh" }), /it runs sh, .* pauses the trigger when check\.sh changes/);
  await x.add();
  switchTrigger(x.root, "list", false, "user");
  assert.match(await x.trigger("on"), /the user switched it off/);
  assert.match(await x.add({ name: "again" }), /switched off or removed it before/);
  assert.match(await x.trigger("remove"), /removed/);
  assert.match(await x.add(), /switched off or removed it before[\s\S]*The card has the command/);
  assert.equal(readSettings(x.root)!.triggers.length, 0);
  await answerAsk(x.board(), x.root, asksView(x.root).find((a) => a.name === "list")!.request, true);
  assert.equal(readSettings(x.root)!.triggers[0].on, true);
  // The supervisor's own switching needs no yes.
  assert.match(await x.trigger("off"), /is off/);
  assert.match(await x.trigger("on"), /is on/);
});

test("the yes was for a script as it was: after a change, switching on or changing asks again", async (t) => {
  const x = await team(t);
  writeFileSync(join(x.root, "check.sh"), "cat list\n");
  await x.add({ command: "sh check.sh" });
  await answerAsk(x.board(), x.root, asksView(x.root)[0].request, true);
  // Switched off by the user and nothing changed: the new card still warns about the script.
  switchTrigger(x.root, "list", false, "user");
  assert.match(await x.trigger("on"), /the user switched it off; it runs sh, .*may not notice/);
  assert.equal(readSettings(x.root)!.triggers[0].on, false);
  switchTrigger(x.root, "list", true, "supervisor");
  writeFileSync(join(x.root, "check.sh"), "cat list; true\n");
  for (const action of ["on", "change"]) assert.match(await x.trigger(action, { every: 30 }), /Not registered yet[\s\S]*when check\.sh changes/);
});

test("a yes holds only for what the card showed", async (t) => {
  const x = await team(t);
  await x.add();
  switchTrigger(x.root, "list", false, "user");
  await x.trigger("on", { command: "cat other" });
  const [card] = asksView(x.root);
  assert.equal(card.command, "cat list");
  // A change that needs no yes takes the card with it.
  writeFileSync(join(x.root, "second"), "");
  await x.trigger("change", { command: "cat second" });
  await assert.rejects(answerAsk(x.board(), x.root, card.request, true), /not there/);
  // A change from elsewhere, or of a script behind the command, makes the yes void.
  writeFileSync(join(x.root, "check.sh"), "cat list\n");
  await x.add({ name: "s", command: "sh check.sh" });
  writeFileSync(join(x.root, "check.sh"), "cat list; true\n");
  assert.match(await answerAsk(x.board(), x.root, asksView(x.root)[0].request, true), /has changed since/);
  await x.trigger("on");
  const other = asksView(x.root)[0];
  changeTrigger(x.root, "list", { command: "cat check.sh" });
  assert.match(await answerAsk(x.board(), x.root, other.request, true), /has changed since/);
  assert.deepEqual(readSettings(x.root)!.triggers.map((t) => [t.command, t.on]), [["cat check.sh", false]]);
});

test("a failed stage that a pipe hides is not saved, and a blank description is refused", async (t) => {
  const x = await team(t);
  assert.match(await x.yes("no-such-program-here | cat"), /not saved[\s\S]*a program was not found[\s\S]*command -v NAME/);
  assert.match(await x.add({ command: "cat no-such-file | cat" }), /^Not saved\.[\s\S]*listed nothing and printed an error/);
  assert.match(await x.add({ command: "echo 'not logged in' >&2 | echo '[]'" }), /^Not saved\.[\s\S]*not logged in/);
  assert.deepEqual(readSettings(x.root)!.triggers, []);
  assert.match(await x.add({ name: "none", command: "echo '[]'" }), /^Registered[\s\S]*It lists 0 things now; nothing would be sent to you now\./);
  await x.add();
  await assert.rejects(x.trigger("change", { watches: " " }), /Give watches/);
  assert.equal(readSettings(x.root)!.triggers[1].watches, "the list file");
});

test("an operator has its role text and skill; the recipes lie beside it and run without asking", async (t) => {
  const x = await team(t);
  const toml = join(x.root, ".team/team.toml");
  writeFileSync(toml, `${readFileSync(toml, "utf8").replace(/name = "api"\n/, 'name = "api"\nkind = "operator"\n')}`);
  const board = x.board();
  assert.match(roleOf(board, { root: x.root, role: "seat", seat: "api" })!, /You are an operator[\s\S]*operate-live\/SKILL\.md/);
  assert.doesNotMatch(roleOf(board, { root: x.root, role: "seat", seat: "web" })!, /operator/);
  assert.deepEqual([skillsOf(board, "seat", "api"), skillsOf(board, "seat", "web")], [["operate-live"], []]);
  installSkills(board);
  const recipes = readFileSync(join(x.root, ".team/skills/operate-live/recipes.md"), "utf8");
  const commands = [...recipes.matchAll(/```\n([\s\S]*?)\n```/g)].map((m) => m[1]).concat([...recipes.matchAll(/every 60: `(.*?)` ·/g)].map((m) => m[1]));
  assert.equal(commands.length, 4);
  for (const command of commands) assert.equal(needsApproval(board, x.root, command.replace("OWNER/REPO", "o/r").replace("SUBSCRIPTION_ID", "s").replace("HOST", "example.invalid")), undefined, command);
  // A changed recipe file is the team's own.
  writeFileSync(join(x.root, ".team/skills/operate-live/recipes.md"), "ours\n");
  installSkills(board);
  assert.equal(readFileSync(join(x.root, ".team/skills/operate-live/recipes.md"), "utf8"), "ours\n");
});

test("what a failed command printed is shown with the lines before the last", async (t) => {
  const x = await team(t);
  const lines = "printf 'not logged in\\ncheck completed\\n' >&2";
  assert.match(await x.add({ command: `${lines} | printf ''` }), /^Not saved\.[\s\S]*not logged in \| check completed/);
  assert.match(await x.add({ command: `${lines}; false` }), /^Not saved\.[\s\S]*exit 1: not logged in \| check completed/);
  assert.match(await x.yes(`${lines} | no-such-program-here | printf '[]'`), /not saved[\s\S]*not found; also printed: not logged in \| check completed/);
});

test("a follow-up of a waiting assignment adds checks, files and events to the earlier ones, and drops none", async (t) => {
  const x = await team(t);
  x.list("a\tA\nb\tB\n");
  await x.add({ send_first: true });
  await x.pass();
  await x.call(x.sup, "assign", { seat: "web", ask: "First" });
  const assign = (more: object) => x.call(x.sup, "assign", { seat: "api", ask: "Look", ...more });
  const checks = ["check 1", "check 2", "check 3"];
  await assign({ after: ["A-001"], acceptance: checks, extra_files: ["web/one.ts", "web/two.ts"], events: ["E-1"] });
  await assign({ follow_up: "A-002", ask: "Also this", acceptance: ["check 3", "check 4"], extra_files: ["./web/two.ts", "web/three.ts"], events: ["E-1", "E-2"] });
  await assign({ follow_up: "A-002" });
  // Past the limit all are sent, the last ones joined, and one that a join holds is not added again.
  const more = ["check 5", "check 6", "check 7", "check 8", "check 9"];
  assert.match(await assign({ follow_up: "A-002", acceptance: more }), /the last ones are joined into check 8/);
  await assign({ follow_up: "A-002", acceptance: ["check 9"] });
  await assert.rejects(assign({ follow_up: "A-002", events: ["E-9"] }), /No open event E-9/);
  await x.call(x.seat("web"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "n" });
  await x.call(x.sup, "close", { assignment: "A-001" });

  const sent = x.sent.find((m) => m.text.includes("[assignment: A-002 "))!.text;
  const asked = readFileSync(join(x.root, ".team/out/A-002-request.md"), "utf8");
  for (const text of [sent, asked]) for (const part of [...checks, "check 4", ...more, "web/one.ts", "web/two.ts", "web/three.ts"]) assert.equal(text.split(part).length, 2, `${part} once in ${text}`);
  assert.deepEqual(readStore(x.root).events.map((e) => e.assignment), ["A-002", "A-002"]);
  assert.match(asked, /E-1[\s\S]*E-2/);
  assert.equal(sent.match(/^Events it deals with: .*$/m)![0], "Events it deals with: E-1, E-2");
  for (const text of [sent, asked]) for (const e of ["E-1", "E-2"]) assert.equal(text.split(e).length, 2, `${e} once in ${text}`);
});

test("assign takes events; closing with live ends them, without it they stay open", async (t) => {
  const x = await team(t);
  x.list("a\tA\n");
  await x.add({ send_first: true });
  await x.pass();
  assert.match(await x.call(x.sup, "lookup", { query: "events" }), /E-1 · list · new[\s\S]*> A/);
  await assert.rejects(x.call(x.sup, "assign", { seat: "api", ask: "Look", events: ["E-9"] }), /No open event E-9/);
  await x.call(x.sup, "assign", { seat: "api", ask: "Look", events: ["E-1"] });
  assert.deepEqual([readStore(x.root).events[0].status, readStore(x.root).events[0].assignment], ["working", "A-001"]);
  assert.match(await x.call(x.sup, "close", { assignment: "A-001", outcome: "cancelled", note: "no" }), /E-1 is still open\./);
  assert.equal(readStore(x.root).events[0].assignment, undefined);
  await x.call(x.sup, "assign", { seat: "api", ask: "Look again", events: ["E-1"] });
  await x.call(x.seat("api"), "report", { assignment: "A-002", status: "done", result: "Looked" });
  assert.match(await x.call(x.sup, "close", { assignment: "A-002", live: "curl of the page shows it" }), /E-1 is done\./);
  assert.equal(readStore(x.root).events[0].live, "curl of the page shows it");
  assert.match(await x.call(x.sup, "lookup", { query: "E-1" }), /Checked live: curl/);
});

test("close takes events: live, answered for a reporter, a note to drop them", async (t) => {
  const x = await team(t);
  x.list('{"id":"a","title":"A","reporter":"bo"}\n{"id":"b","title":"B"}\n{"id":"c","title":"C"}\n');
  await x.add({ send_first: true });
  await x.pass();
  await assert.rejects(x.call(x.sup, "close", { assignment: "E-1" }), /Give live/);
  assert.match(await x.call(x.sup, "close", { assignment: "E-1-E-2", live: "checked" }), /^E-2 is done\. E-1 is still open: give answered/);
  assert.match(await x.call(x.sup, "close", { assignment: "E-1", live: "checked", answered: "none needed" }), /E-1 is done/);
  await assert.rejects(x.call(x.sup, "close", { assignment: "E-3", outcome: "cancelled" }), /Say why/);
  assert.equal(await x.call(x.sup, "close", { assignment: "E-3", outcome: "cancelled", note: "noise" }), "E-3 dropped.");
  await assert.rejects(x.call(x.sup, "close", { assignment: "E-3", live: "x" }), /None of these/);
});

test("the team page names open events and who waits for the user", async (t) => {
  const x = await team(t);
  const before = await x.call(x.sup, "lookup", {});
  assert.doesNotMatch(before, /Events|trigger/);
  x.list("a\tA\n");
  await x.add({ send_first: true });
  await x.add({ name: "out", command: SEND });
  await x.pass();
  const page = await x.call(x.sup, "lookup", {});
  assert.match(page, /The user is asked whether the trigger out may run/);
  assert.match(page, /Events open: 1 \(E-1\)/);
});
