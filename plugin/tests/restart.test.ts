// After Paseo is stopped every member is "closed". The ones that were cut off go on, once; the others get nothing.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { restartNotice, restartSupervisor } from "../server/instructions.ts";
import { IDENTITY } from "../shared/team.ts";
import { chooseAfterClose, openTeam, waitsAfterClose } from "../server/team.ts";
import { settle, setUp } from "./paseo.ts";

async function started(t: Parameters<typeof setUp>[0]) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  const assign = (seat: string) => x.call(sup, "assign", { seat, summary: "x", ask: "y" });
  await assign("api");
  const api = x.seat("api"), me = api.metadata[IDENTITY], supMe = sup.metadata[IDENTITY];
  x.watch.turnStarted(api.id, me); // api was working when Paseo stopped
  const start = x.sent.length;
  const stopAll = () => { for (const a of x.agents.values()) a.status = "closed"; };
  const resume = async (...who: (typeof api)[]) => { const from = x.sent.length; for (const a of who) await x.watch.resume(x.paseo, a as any, a.metadata[IDENTITY]); await settle(); return x.sent.slice(from).map((m) => `${m.to}: ${m.text}`); };
  return { ...x, sup, api, me, supMe, assign, stopAll, resume, start };
}

test("a member with open work that was cut off goes on by itself, and is told not to repeat blindly", async (t) => {
  const x = await started(t);
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), [`api: ${restartNotice("api", ["A-001"])}`]);
  assert.match(restartNotice("api", ["A-001"]), /did not finish[\s\S]*look at what is already done[\s\S]*never repeat it blindly/);
});

test("members without open work get no message, also a supervisor that was idle", async (t) => {
  const x = await started(t);
  await x.assign("web");
  openTeam(x.root)!.close("A-002", "closed");
  x.stopAll();
  assert.deepEqual(await x.resume(x.seat("web"), x.sup), []);
});

test("the supervisor gets one message if it was cut off in a turn, or has reports it has not acted on", async (t) => {
  const x = await started(t);
  x.watch.turnStarted(x.sup.id, x.supMe);
  x.stopAll();
  assert.deepEqual(await x.resume(x.sup), [`supervisor: ${restartSupervisor(true, [])}`]);
  x.watch.turnEnded(x.sup.id, x.supMe, false);
  openTeam(x.root)!.close("A-001", "reported");
  const before = x.sent.length;
  await x.watch.resume(x.paseo, x.sup as any, x.supMe);
  await settle();
  assert.deepEqual(x.sent.slice(before).map((m) => m.text), [restartSupervisor(false, ["A-001"])]);
  assert.deepEqual(await x.resume(x.api), [], "its report is already in: nothing to go on with");
});

test("a second restart soon after sends nothing twice; a new turn that is cut off again does", async (t) => {
  const x = await started(t);
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 0, "same message, not a second");
  x.watch.turnStarted(x.api.id, x.me);
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
});

test("a member the user stopped stays stopped, also when Paseo stopped it the same moment", async (t) => {
  const x = await started(t);
  x.watch.turnStarted(x.api.id, x.me);
  x.watch.turnEnded(x.api.id, x.me, true);
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), []);
});

test("a turn that Paseo cancels while the plugin shuts down is not the user stopping it", async (t) => {
  const x = await started(t);
  x.watch.turnStarted(x.api.id, x.me);
  x.watch.stop();
  x.watch.turnEnded(x.api.id, x.me, true);
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
});

test("queued messages come with the one message, and a member that is not closed is left alone", async (t) => {
  const x = await started(t);
  x.api.queue = [{ id: "q1", state: "queued", enqueuedAt: new Date().toISOString(), text: "more" }];
  assert.deepEqual(await x.resume(x.api), [], "it is idle, not closed");
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
});

test("old reports the supervisor already answered are not named again, only the one it never received", async (t) => {
  const x = await started(t);
  const board = openTeam(x.root)!;
  for (const id of ["A-002", "A-003", "A-004"]) { await x.assign("web"); board.close(id, "reported"); }
  x.watch.turnStarted(x.sup.id, x.supMe);
  x.watch.turnEnded(x.sup.id, x.supMe, false);
  await x.assign("web");
  board.close("A-005", "reported");
  x.stopAll();
  assert.deepEqual(await x.resume(x.sup), [`supervisor: ${restartSupervisor(false, ["A-005"])}`]);
});

test("a report still queued when an unrelated supervisor turn ends is not marked as acted", async (t) => {
  const x = await started(t);
  x.watch.turnStarted(x.sup.id, x.supMe);
  openTeam(x.root)!.close("A-001", "reported"); // arrives while the turn runs: queued, unread
  x.watch.turnEnded(x.sup.id, x.supMe, false);
  x.stopAll();
  assert.deepEqual(await x.resume(x.sup), [`supervisor: ${restartSupervisor(false, ["A-001"])}`]);
});

test("a new real turn ends an old escalation, an explicit stop stays", async (t) => {
  const x = await started(t);
  const set = (f: (s: any) => void) => { const file = `${x.root}/.team/run/watch.json`; const s = JSON.parse(readFileSync(file, "utf8")); f(s); writeFileSync(file, JSON.stringify(s)); };
  const key = "A-001 r1";
  x.watch.turnStarted(x.api.id, x.me);
  set((s) => { s.silent[key] = "told"; s.toldAt = { [key]: 2 }; });
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), [], "told, and no turn since");
  x.watch.turnStarted(x.api.id, x.me); // the user lets it go on by hand
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
  x.watch.turnStarted(x.api.id, x.me);
  set((s) => { s.silent[key] = "stopped"; });
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), []);
});

test("a changed queue is not a second restart notice for the same interruption", async (t) => {
  const x = await started(t);
  x.api.queue = [{ id: "q1", state: "queued", enqueuedAt: new Date().toISOString(), text: "more" }];
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
  x.api.queue = [];
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), []);
});

test("a failed send is tried again at the next restart; an unclear one is not sent twice", async (t) => {
  const x = await started(t);
  x.stopAll();
  x.fail.send = true;
  await assert.rejects(x.resume(x.api), /no connection/);
  x.fail.send = false;
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1, "retried");
  // Unclear: the plugin stopped while sending. The message is in the conversation, so it stays one.
  x.watch.turnStarted(x.api.id, x.me);
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
  const file = `${x.root}/.team/run/watch.json`, s = JSON.parse(readFileSync(file, "utf8"));
  s.sending = { [x.api.id]: true };
  writeFileSync(file, JSON.stringify(s));
  x.written.push({ text: restartNotice("api", ["A-001"]), at: new Date().toISOString() });
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), [], "it arrived");
  x.written.length = 0;
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1, "it did not arrive: sent");
});

test("a report queued before an unrelated turn and still unread at its end wakes the closed supervisor once; answered ones are not named", async (t) => {
  const x = await started(t);
  const board = openTeam(x.root)!;
  for (const id of ["A-002", "A-003"]) { await x.assign("web"); board.close(id, "reported"); }
  x.watch.turnStarted(x.sup.id, x.supMe);
  x.watch.turnEnded(x.sup.id, x.supMe, false);
  board.close("A-001", "reported");
  x.sup.queue = [{ id: "q1", state: "queued", enqueuedAt: new Date().toISOString(), text: "A-001 reported: done" }];
  x.watch.turnStarted(x.sup.id, x.supMe); // an unrelated turn begins with the report waiting
  x.watch.turnEnded(x.sup.id, x.supMe, false);
  x.stopAll();
  assert.deepEqual(await x.resume(x.sup), [`supervisor: ${restartSupervisor(false, ["A-001"])}`]);
  x.stopAll();
  assert.deepEqual(await x.resume(x.sup), [], "once");
});

test("told, a manual turn, then the user cancels: a restart sends nothing", async (t) => {
  const x = await started(t);
  const file = `${x.root}/.team/run/watch.json`;
  x.watch.turnStarted(x.api.id, x.me);
  const s = JSON.parse(readFileSync(file, "utf8"));
  s.silent["A-001 r1"] = "told"; s.toldAt = { "A-001 r1": 1 };
  writeFileSync(file, JSON.stringify(s));
  x.watch.turnStarted(x.api.id, x.me);
  x.watch.turnEnded(x.api.id, x.me, true);
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), []);
});

test("an identical notice from an earlier interruption is no receipt; a queued one with the role appended is", async (t) => {
  const x = await started(t);
  const file = `${x.root}/.team/run/watch.json`, text = restartNotice("api", ["A-001"]);
  const interrupted = () => { const s = JSON.parse(readFileSync(file, "utf8")); s.sending = { [x.api.id]: Date.now() }; writeFileSync(file, JSON.stringify(s)); };
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1);
  x.written.push({ text, at: "2026-01-01T00:00:00Z" });
  interrupted();
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1, "the old notice is not this one");
  x.api.queue = [{ id: "q9", state: "queued", enqueuedAt: new Date().toISOString(), text: `${text}\n\n---\n\nrole text` }];
  interrupted();
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), [], "it is waiting in the queue");
});

test("without a record of a turn shortly before the stop nothing is sent; a plain reload tells nobody", async (t) => {
  const x = await started(t);
  const set = (f: (s: any) => void) => { const file = `${x.root}/.team/run/watch.json`; const s = JSON.parse(readFileSync(file, "utf8")); f(s); writeFileSync(file, JSON.stringify(s)); };
  x.stopAll();
  set((s) => { delete s.running; delete s.ranAt; }); // no record of a turn at all
  assert.deepEqual(await x.resume(x.api), [], "no record: an abandoned team stays asleep");
  set((s) => { s.running = { [x.api.id]: true }; s.ranAt = { [x.api.id]: Date.now() - 3 * 24 * 3_600_000 }; }); // cut off, but days ago
  assert.deepEqual(await x.resume(x.api), []);
  set((s) => { s.ranAt = { [x.api.id]: Date.now() - 60_000 }; });
  for (const a of x.agents.values()) a.status = "idle"; // a plain reload: nobody was stopped
  assert.deepEqual(await x.resume(x.api), []);
  x.stopAll();
  assert.equal((await x.resume(x.api)).length, 1, "really cut off shortly before the stop");
});

// The setting "After Paseo was closed" and the line with the Continue button.
const lineOf = (x: Awaited<ReturnType<typeof started>>) => x.watch.interrupted(openTeam(x.root)!, x.root, [x.sup, x.api, x.seat("web") ?? x.api].filter((a, i, l) => l.indexOf(a) === i).map((agent) => ({ agent: agent as any, me: agent.metadata[IDENTITY] })));
const setRecord = (x: { root: string }, f: (s: any) => void) => { const file = `${x.root}/.team/run/watch.json`; const s = JSON.parse(readFileSync(file, "utf8")); f(s); writeFileSync(file, JSON.stringify(s)); };

test("by default a clear record continues by itself and shows no line", async (t) => {
  const x = await started(t);
  x.stopAll();
  assert.equal(lineOf(x), null);
  assert.equal((await x.resume(x.api)).length, 1);
});

test("'Wait for me' wakes nobody and shows one line; Continue sends each message once", async (t) => {
  const x = await started(t);
  chooseAfterClose(openTeam(x.root)!, "wait");
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), []);
  const line = lineOf(x)!;
  assert.match(line.text, /api did not finish A-001 when Paseo was closed/);
  assert.ok(line.at);
  const go = async () => { const from = x.sent.length; await x.watch.resume(x.paseo, x.api as any, x.me, true); await settle(); return x.sent.length - from; };
  assert.equal(await go(), 1);
  assert.equal(await go(), 0, "pressing again sends nothing");
  assert.equal(lineOf(x), null, "told: no line");
});

test("an unclear record wakes nobody, shows the line, and Continue goes on", async (t) => {
  const x = await started(t);
  setRecord(x, (s) => { s.ranAt = { [x.api.id]: Date.now() - 3 * 24 * 3_600_000 }; });
  x.stopAll();
  assert.deepEqual(await x.resume(x.api), []);
  assert.match(lineOf(x)!.text, /api did not finish A-001/);
  await x.watch.resume(x.paseo, x.api as any, x.me, true);
  await settle();
  assert.equal(x.sent.length - x.start, 1);
});

test("a team with only answered or closed board rows shows nothing", async (t) => {
  const x = await started(t);
  openTeam(x.root)!.close("A-001", "reported");
  setRecord(x, (s) => { delete s.running; delete s.ranAt; s.acted = ["A-001 r1"]; });
  x.stopAll();
  assert.equal(lineOf(x), null, "an answered report is not work");
  openTeam(x.root)!.close("A-001", "closed");
  chooseAfterClose(openTeam(x.root)!, "wait");
  assert.equal(lineOf(x), null);
});

test("a missing setting means continue, and the optional field is only written for wait", async (t) => {
  const x = await started(t);
  const board = openTeam(x.root)!;
  assert.equal(waitsAfterClose(board), false);
  chooseAfterClose(board, "wait");
  assert.equal(waitsAfterClose(openTeam(x.root)!), true);
  chooseAfterClose(openTeam(x.root)!, "continue");
  assert.equal("after_close" in (openTeam(x.root)!.local().paseo as object), false);
});

test("a stale open row without a record of a turn is no interruption and Continue wakes nobody", async (t) => {
  const x = await started(t);
  setRecord(x, (s) => { delete s.running; delete s.ranAt; s.silent = { "A-001 r1": "reminded" }; s.stuck = ["queue-1"]; });
  x.stopAll();
  assert.equal(lineOf(x), null);
  await x.watch.resume(x.paseo, x.api as any, x.me, true);
  await settle();
  assert.equal(x.sent.length - x.start, 0);
  setRecord(x, (s) => { s.running = { [x.api.id]: true }; s.ranAt = { [x.api.id]: Date.now() - 5 * 24 * 3_600_000 }; });
  assert.match(lineOf(x)!.text, /api did not finish A-001/, "a genuine old interruption stays actionable");
});

test("two overlapping Continue calls send the notice once", async (t) => {
  const x = await started(t);
  chooseAfterClose(openTeam(x.root)!, "wait");
  x.stopAll();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  x.fail.hold = () => gate;
  const go = () => x.watch.resume(x.paseo, x.api as any, x.me, true);
  const first = go(), second = go();
  setTimeout(open, 80);
  await Promise.all([first, second]);
  x.fail.hold = undefined;
  await settle();
  assert.equal(x.sent.length - x.start, 1);
});

test("an idle member of a team that waits gets no reminder at startup", async (t) => {
  const x = await started(t);
  chooseAfterClose(openTeam(x.root)!, "wait");
  x.watch.hold(x.root);
  x.api.status = "idle";
  x.watch.pickUp(x.api as any, x.me);
  await new Promise((r) => setTimeout(r, 150));
  await x.watch.look();
  assert.equal(x.sent.length - x.start, 0);
  x.watch.release(x.root);
  x.watch.pickUp(x.api as any, x.me);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(x.sent.length - x.start, 1, "without the hold the same member is reminded");
});
