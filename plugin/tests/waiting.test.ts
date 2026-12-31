// An assignment that waits for others and starts by itself once they are closed.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { heldOf } from "../server/waiting.ts";
import { openTeam } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { settle, setUp } from "./paseo.ts";

async function started(t: Parameters<typeof setUp>[0]) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  // A team that was in a turn lately: only such a one goes on by itself.
  x.watch.turnStarted(sup.id, sup.metadata[IDENTITY]);
  const call = async (tool: string, args: object, who = sup) => x.call(who, tool, args);
  const assign = (seat: string, more: object = {}) => call("assign", { seat, summary: "x", ask: `do ${seat}`, ...more });
  const report = (seat: string) => call("report", { result: "done", nothing_learned: "nothing" }, x.seat(seat));
  const close = (id: string, more: object = {}) => call("close", { assignment: id, nothing_learned: "nothing", ...more });
  const status = (id: string) => openTeam(x.root)!.rows().find((r) => r.id === id)!.status;
  const got = (seat: string, id: string) => x.sent.filter((m) => m.to === seat && m.text.includes(`[assignment: ${id} `)).map((m) => m.text);
  const notices = () => x.sent.filter((m) => m.to === "supervisor" && /^\[notice: A-/.test(m.text)).map((m) => m.text);
  const look = async () => { x.watch.add(x.root); await x.watch.look(); await settle(); };
  /** The first assignment, for web, which the others wait for. */
  const first = async () => { await assign("web"); await report("web"); };
  /** Closed on the board only, as if the plugin stopped before it looked at what waits. */
  const closedUnseen = (id = "A-001") => openTeam(x.root)!.close(id, "done", { knowledge: "unchanged: test" });
  return { ...x, sup, assign, report, close, status, got, notices, look, first, closedUnseen };
}

test("a waiting assignment starts once after the close, not on the report", async (t) => {
  const x = await started(t);
  await x.assign("web");
  assert.match(await x.assign("api", { after: ["a-001"], extra_files: ["web/x.ts"] }), /^A-002 waits for A-001 and starts by itself/);
  assert.equal(x.status("A-002"), "waiting for A-001");
  await x.report("web");
  await x.look();
  assert.deepEqual(x.got("api", "A-002"), []);
  assert.equal(x.seat("api"), undefined, "no chat before the start");
  assert.equal(openTeam(x.root)!.local().paseo && (openTeam(x.root)!.local().paseo as any).extra_files?.["A-002"], undefined);

  assert.match(await x.close("A-001"), /A-002 has started: it waited for A-001\./);
  assert.equal(x.status("A-002"), "open");
  const [text, more] = x.got("api", "A-002");
  assert.equal(more, undefined);
  assert.match(text, /This follows A-001 \(now closed\); its report: \.team\/out\/A-001-web\.md\./);
  assert.match(text, /Extra files.*\n- web\/x\.ts/);
  assert.deepEqual((openTeam(x.root)!.local().paseo as any).extra_files["A-002"], ["web/x.ts"]);
  await x.look();
  assert.equal(x.got("api", "A-002").length, 1);
  assert.equal(heldOf(openTeam(x.root)!, "A-002"), undefined);
});

test("two named ones are both needed, and a passed review alone starts nothing", async (t) => {
  const x = await started(t);
  await x.assign("web", { review: "api" });
  await x.assign("web");
  await x.assign("api", { after: ["A-001", "A-002"] });
  const id = "A-003";
  await x.call(x.seat("web"), "report", { assignment: "A-001", result: "done", nothing_learned: "nothing" });
  const review = openTeam(x.root)!.rows().at(-1)!.id;
  await x.call(x.seat("api"), "report", { assignment: review, result: "fine", must_fix: "none", nothing_learned: "nothing" });
  await x.look();
  assert.deepEqual(x.got("api", id), []);
  await x.close("A-001");
  await x.look();
  assert.deepEqual(x.got("api", id), []);
  assert.equal(x.status(id), "waiting for A-002");
  await x.call(x.seat("web"), "report", { assignment: "A-002", result: "done", nothing_learned: "nothing" });
  await x.close("A-002");
  assert.equal(x.got("api", id).length, 1);
});

test("an already closed one starts at once; unknown ids, itself and circles are refused", async (t) => {
  const x = await started(t);
  await x.first();
  await x.close("A-001");
  assert.match(await x.assign("api", { after: ["A-001"] }), /^A-002 started api/);
  assert.match(x.got("api", "A-002")[0], /This follows A-001 \(now closed\)/);

  await assert.rejects(x.assign("web", { after: ["A-009"] }), /there is no assignment A-009/);
  await assert.rejects(x.assign("web", { after: ["A-003"] }), /there is no assignment A-003/);
  await x.assign("web", { after: ["A-002"] });
  await x.assign("web", { after: ["A-003"] });
  await assert.rejects(x.assign("web", { follow_up: "A-003", after: ["A-003"] }), /A-003 cannot wait for itself/);
  await assert.rejects(x.assign("web", { follow_up: "A-003", after: ["A-004"] }), /A-004 waits for A-003 itself/);
  await assert.rejects(x.assign("api", { follow_up: "A-002", after: ["A-001"] }), /after is for an assignment that has not started/);
  await x.close("A-003", { outcome: "cancelled" });
  await assert.rejects(x.assign("web", { after: ["A-003"] }), /A-003 was cancelled/);
});

test("a cancelled one tells the supervisor once and starts nothing until it says so", async (t) => {
  const x = await started(t);
  await x.assign("web");
  await x.assign("api", { after: ["A-001"], ask: "the long request" });
  const answer = await x.close("A-001", { outcome: "cancelled" });
  assert.match(answer, /A-002 \(api: x\) waits for A-001, which was cancelled, so it does not start\./);
  assert.equal(x.status("A-002"), "waiting: A-001 was cancelled");
  await x.look();
  await x.look();
  assert.deepEqual(x.notices(), [], "the close answered; no second notice");
  assert.deepEqual(x.got("api", "A-002"), []);

  assert.match(await x.assign("api", { follow_up: "A-002", after: [], ask: "Start now." }), /^A-002 started api/);
  const [text] = x.got("api", "A-002");
  assert.match(text, /Ask: the long request\nAdded: Start now\./);
  assert.match(text, /A-001 \(cancelled\)/);
  assert.match(text, /A-002 r1\]/);
});

test("it can be changed while it waits, cancelled, and not closed as done or reported", async (t) => {
  const x = await started(t);
  await x.assign("web");
  await x.assign("api", { after: ["A-001"], acceptance: ["it builds"] });
  assert.match(await x.assign("api", { follow_up: "A-002", ask: "another thing" }), /^A-002 waits for A-001/);
  await assert.rejects(x.close("A-002"), /A-002 has not started/);
  await x.report("web");
  await x.close("A-001");
  const [text] = x.got("api", "A-002");
  assert.match(text, /Ask: do api\nAdded: another thing\n/);
  assert.match(text, /- it builds/);

  await x.assign("web", { after: ["A-002"] });
  await assert.rejects(x.call(x.seat("web"), "report", { assignment: "A-003", result: "done", nothing_learned: "nothing" }), /A-003 has not started/);
  await x.close("A-003", { outcome: "cancelled" });
  await x.call(x.seat("api"), "report", { result: "done", checks: "built it: no errors", nothing_learned: "nothing" });
  await x.close("A-002");
  assert.equal(x.got("web", "A-003").length, 0);
});

test("it survives a new plugin instance, also when the named one was closed just before", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"] });
  // Closed, and the plugin stopped before it looked at what waits.
  x.closedUnseen();
  const next = x.restart();
  await next.look();
  await next.look();
  assert.equal(x.got("api", "A-002").length, 1);
  assert.equal(x.status("A-002"), "open");
});

/** A start whose send does not return: what a new plugin instance finds after a restart in the middle of it. It fails once the test is over. */
async function cut(t: Parameters<typeof setUp>[0], x: Awaited<ReturnType<typeof started>>, start: () => Promise<unknown>) {
  let end = () => {};
  const never = new Promise<void>((_, reject) => { end = () => reject(new Error("the test is over")); });
  x.fail.hold = (text) => text.includes("[assignment: A-002 ") ? never : undefined;
  const call = start().catch(() => {});
  await settle();
  x.fail.hold = undefined;
  return async () => { end(); await call; };
}

test("a start cut short before the send sends nothing again: one notice, and the request with what was added", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"], ask: "the long request", acceptance: ["it builds"] });
  const release = await cut(t, x, () => x.assign("api", { follow_up: "A-002", after: [], ask: "urgent addition" }));
  const next = x.restart();
  await next.look();
  await next.look();
  assert.deepEqual(x.got("api", "A-002"), []);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /A-002: it is not known whether api got its request.*\.team\/out\/A-002-request\.md.*follow_up A-002/);
  assert.match(readFileSync(join(x.root, ".team/out/A-002-request.md"), "utf8"), /the long request\nAdded: urgent addition[\s\S]*it builds/);
  assert.equal(x.status("A-002"), "open");
  assert.equal(heldOf(openTeam(x.root)!, "A-002"), undefined);
  await release();
});

for (const arrived of [false, true]) {
  test(`the plugin stops during an automatic start, message ${arrived ? "arrived" : "did not arrive"}: the supervisor is told once, nothing is sent twice`, async (t) => {
    const x = await started(t);
    await x.first();
    await x.assign("api", { after: ["A-001"], ask: "the long request" });
    x.closedUnseen();
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    x.fail.hold = async (text) => {
      if (!text.includes("[assignment: A-002 ")) return;
      await held;
      if (!arrived) throw new Error("Daemon client closed");
    };
    x.watch.add(x.root);
    const look = x.watch.look();
    await settle();
    x.compactor.stop();
    x.watch.stop();
    release();
    await look;
    await settle();
    x.fail.hold = undefined;
    const got = x.got("api", "A-002").length;
    const next = x.restart();
    await next.look();
    await next.look();
    await settle();
    assert.equal(x.got("api", "A-002").length, got);
    assert.equal(x.notices().length, arrived ? 0 : 1);
    if (!arrived) assert.match(x.notices()[0], /A-002: it is not known whether api got its request.*\.team\/out\/A-002-request\.md/);
    assert.equal(x.status("A-002"), "open");
  });
}

test("a start cut short after the send sends nothing again, with one notice", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"], ask: "the long request" });
  const entry = (openTeam(x.root)!.local().waiting as any)["A-002"];
  await x.close("A-001");
  assert.equal(x.got("api", "A-002").length, 1);
  // Sent, and the plugin stopped before it cleared the mark.
  openTeam(x.root)!.updateLocal((l) => { l.waiting = { "A-002": { ...entry, starting: true } }; });
  const next = x.restart();
  await next.look();
  await next.look();
  assert.equal(x.got("api", "A-002").length, 1);
  assert.equal(x.notices().length, 1);
  assert.match(readFileSync(join(x.root, ".team/out/A-002-request.md"), "utf8"), /the long request/);
});

test("an unknown transport error is told once and sends nothing again", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("web");
  await x.assign("api", { after: ["A-001"], ask: "the long request" });
  await x.assign("web", { after: ["A-001"], ask: "another request" });
  x.fail.hold = async (text) => { if (/\[assignment: A-00[34] /.test(text)) throw new Error("connection closed"); };
  await assert.rejects(x.assign("api", { follow_up: "A-003", after: [], ask: "urgent addition" }), /It is not known whether A-003 r1 reached api.*\.team\/out\/A-003-request\.md/);
  x.closedUnseen();
  await x.look();
  await x.look();
  x.fail.hold = undefined;
  await x.look();
  assert.deepEqual([...x.got("api", "A-003"), ...x.got("web", "A-004")], []);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /It is not known whether A-004 r1 reached web.*\.team\/out\/A-004-request\.md/);
  assert.match(readFileSync(join(x.root, ".team/out/A-003-request.md"), "utf8"), /the long request\nAdded: urgent addition/);
  assert.match(readFileSync(join(x.root, ".team/out/A-004-request.md"), "utf8"), /another request/);
});

test("a row set to open without a record of its start takes the same path", async (t) => {
  const x = await started(t);
  await x.assign("web");
  await x.assign("api", { after: ["A-001"], ask: "original detailed work", acceptance: ["it builds"] });
  openTeam(x.root)!.close("A-002", "open");
  await x.look();
  await x.look();
  assert.equal(x.got("api", "A-002").length, 0);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /it is not known whether api got its request/);
  assert.match(readFileSync(join(x.root, ".team/out/A-002-request.md"), "utf8"), /original detailed work[\s\S]*it builds/);
});

test("a stopped one stays stopped over an edit, and starts only when after is named", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"], ask: "the long request" });
  x.closedUnseen();
  x.fail.hold = async (text) => { if (text.includes("[assignment: A-002 ")) throw new Error("the disk is full"); };
  await x.look();
  x.fail.hold = undefined;
  assert.match(await x.assign("api", { follow_up: "A-002", ask: "reworded" }), /^A-002 stays stopped/);
  await x.look();
  assert.deepEqual(x.got("api", "A-002"), []);
  assert.equal(x.status("A-002"), "waiting: it did not start");
  await x.assign("api", { follow_up: "A-002", after: ["A-001"], ask: "reworded" });
  assert.match(x.got("api", "A-002")[0], /Ask: the long request\nAdded: reworded\n/);
});

test("a review step is not something to wait for", async (t) => {
  const x = await started(t);
  await x.assign("web", { review: "api" });
  await x.call(x.seat("web"), "report", { result: "done", nothing_learned: "nothing" });
  const step = openTeam(x.root)!.rows().at(-1)!.id;
  await assert.rejects(x.assign("web", { after: [step] }), /is a review or check step/);
  await x.call(x.seat("api"), "report", { assignment: step, result: "bad", must_fix: "it breaks. Shown: ran it, it crashed", nothing_learned: "nothing" });
  await assert.rejects(x.assign("web", { after: [step] }), /is a review or check step/);
});

test("a waiting clone may be reviewed by its own member", async (t) => {
  const x = await started(t);
  await x.first();
  assert.match(await x.assign("api", { after: ["A-001"], clone: true, review: "api" }), /^A-002 waits for A-001/);
});

test("after a long stop nothing starts by itself, but what waits for nothing open is shown; a cancelled one is told once", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("web");
  await x.assign("api", { after: ["A-001"] });
  await x.assign("web", { after: ["A-002"] });
  x.closedUnseen();
  openTeam(x.root)!.close("A-002", "cancelled");
  const file = join(x.root, ".team/run/watch.json"), state = JSON.parse(readFileSync(file, "utf8"));
  for (const id of Object.keys(state.ranAt)) state.ranAt[id] -= 13 * 3_600_000;
  writeFileSync(file, JSON.stringify(state));
  const next = x.restart();
  await next.look();
  assert.deepEqual([...x.got("api", "A-003"), ...x.got("web", "A-004"), ...x.notices()], []);
  assert.match(next.watch.interrupted(openTeam(x.root)!, x.root, [])!.text, /A-003 is ready to start; A-004 will not start: what it waits for was cancelled/);
  next.watch.turnStarted(x.sup.id, x.sup.metadata[IDENTITY]);
  await next.look();
  await next.look();
  assert.equal(x.got("api", "A-003").length, 1);
  assert.equal(x.got("web", "A-004").length, 0);
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /A-004 .*which was cancelled/);
});

test("a start that fails is told once and can be started again", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"] });
  x.closedUnseen();
  x.fail.hold = async (text) => { if (text.includes("[assignment: A-002 ")) throw new Error("the disk is full"); };
  await x.look();
  await x.look();
  assert.equal(x.status("A-002"), "waiting: it did not start");
  x.fail.hold = undefined;
  assert.equal(x.notices().length, 1);
  assert.match(x.notices()[0], /A-002 .*did not start: .*the disk is full/);
  await x.assign("api", { follow_up: "A-002", after: [], ask: "do api" });
  assert.equal(x.got("api", "A-002").length, 1);
});

test("in a team left alone, a stopped one is shown as stopped, not as ready to start", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"] });
  x.closedUnseen();
  x.fail.hold = async (text) => { if (text.includes("[assignment: A-002 ")) throw new Error("the disk is full"); };
  await x.look();
  x.fail.hold = undefined;
  assert.equal(x.status("A-002"), "waiting: it did not start");
  const file = join(x.root, ".team/run/watch.json"), state = JSON.parse(readFileSync(file, "utf8"));
  for (const id of Object.keys(state.ranAt)) state.ranAt[id] -= 13 * 3_600_000;
  writeFileSync(file, JSON.stringify(state));
  const text = x.restart().watch.interrupted(openTeam(x.root)!, x.root, [])!.text;
  assert.match(text, /A-002 is stopped and needs the supervisor/);
  assert.doesNotMatch(text, /ready to start/);
});

test("no reminder and no message while it waits, and a member deactivated by then is reported as for any assignment", async (t) => {
  const x = await started(t);
  await x.assign("api");
  await x.report("api");
  await x.close("A-001");
  await x.assign("web");
  await x.assign("api", { after: ["A-002"] });
  const api = x.seat("api"), before = x.sent.filter((m) => m.to === "api").length;
  x.watch.turnEnded(api.id, api.metadata[IDENTITY], false);
  await x.look();
  assert.equal(x.sent.filter((m) => m.to === "api").length, before);
  assert.match(await x.call(x.sup, "lookup", { query: "" }), /A-003 api \[waiting for A-002\]/);

  await x.call(x.sup, "staff", { action: "deactivate", member: "api", reason: "not needed" });
  assert.equal(openTeam(x.root)!.local().seats?.api !== undefined, true);
  await x.report("web");
  assert.match(await x.close("A-002"), /A-003 .* did not start: .*api is inactive/);
  assert.equal(x.status("A-003"), "waiting: it did not start");
  await x.call(x.sup, "staff", { action: "activate", member: "api", reason: "back" });
  await x.assign("api", { follow_up: "A-003", after: [] });
  assert.equal(x.got("api", "A-003").length, 1);
});

test("a waiting clone is made only at its start, and a waiting one is nobody's work", async (t) => {
  const x = await started(t);
  await x.first();
  await x.assign("api", { after: ["A-001"], clone: true, type: "consult" });
  const board = openTeam(x.root)!;
  assert.deepEqual(board.copies(), {});
  assert.equal(board.rows().at(-1)!.seat, "api");
  await x.look();
  await x.close("A-001");
  assert.deepEqual(Object.keys(openTeam(x.root)!.copies()), ["api-clone1"]);
  assert.equal(openTeam(x.root)!.rows().at(-1)!.seat, "api-clone1");
  assert.equal(x.got("api-clone1", "A-002").length, 1);
});
