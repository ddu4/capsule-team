// Clones of a member ("copies" in code and in stored files): a fresh chat for one assignment, gone when it ends.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { emptyBills, emptyLedger } from "../server/core/ledger.ts";
import { emptyUsed, tally } from "../server/core/used.ts";
import { metricsOf, OUT, sumsOf, usedOf } from "../server/numbers.ts";
import { metricsPage } from "../shared/team.ts";
import { archiveOrphan, copyArchived, copyLimit, copyName, endCopies, recoverCopies } from "../server/copies.ts";
import { readSettings, saveSettings } from "../server/settings.ts";
import { changeByUser } from "../server/staff.ts";
import { openTeam, readRoster } from "../server/team.ts";
import { teamPage } from "../server/page.ts";
import { copyLabel, IDENTITY, memberLabel } from "../shared/team.ts";
import { finishedBy } from "../client/status.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { adopt, setUp, settle, TEAMS } from "./paseo.ts";

async function team(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  const board = () => openTeam(x.root)!;
  const hand = { paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported };
  const assign = (more: object = {}) => x.call(sup, "assign", { seat: "api", summary: "Review the login", ask: "Read api/a.ts", clone: true, ...more });
  const report = (seat: string, id: string, more: object = {}) => x.call(x.seat(seat), "report", { assignment: id, status: "done", result: "Read it", nothing_learned: "routine", ...more });
  const close = (id: string, outcome = "done") => x.call(sup, "close", { assignment: id, outcome, note: "ok", nothing_learned: "routine" });
  const roster = () => readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch);
  const file = (f: string) => readFileSync(join(x.root, ".team", f), "utf8");
  const local = () => JSON.parse(file("team.local.json"));
  return { x, sup, board, hand, assign, report, close, roster, file, local };
}

test("a clone removed uncounted makes what was used in those 7 days 'at least' and is named; one removed before them does not", async (t) => {
  const { x, board, assign, report, close } = await team(t);
  OUT.everyMs = 0;
  t.after(() => { OUT.everyMs = 10_000; });
  const now = Date.now(), day = 86_400_000;
  const ledger = emptyLedger();
  ledger.bills = emptyBills(0);
  ledger.bills.used = emptyUsed(0);
  ledger.sessions.s = { seat: "api", offset: 0 };
  const home = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = tmpdir(t, "copilot-");
  t.after(() => { if (home === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = home; });
  write(join(process.env.COPILOT_HOME, "session-state/s/events.jsonl"), "");
  // An hour of the member's own.
  tally(ledger.bills.used, "api", now, "aiu", { workedMs: 3_600_000, nano: 12e9 });
  write(join(x.root, ".team/run/metrics.json"), JSON.stringify(ledger));
  assert.equal(usedOf(x.root, board(), now + 1000).line, "last 7 days: 1 h · 12 AIU");

  await assign();
  await report("api-clone1", "A-001");
  assert.equal(usedOf(x.root, board(), now + 1000).line, "last 7 days: 1 h · 12 AIU", "a clone that is still there can be counted");
  await close("A-001");
  assert.equal(board().copies()["api-clone1"], undefined);
  const seen = usedOf(x.root, board(), now + 2000);
  assert.equal(seen.line, "last 7 days: at least 1 h · at least 12 AIU");
  assert.deepEqual(seen.view!.notes, ["Not all counted: api-clone1 (a clone removed before it was counted)."]);
  assert.match(await x.call(x.seat("supervisor"), "lookup", {}), /Used in the last 7 days: at least 1 h .*api-clone1 \(a clone removed before it was counted\)/);
  assert.equal(sumsOf(x.root, board()).sums.week, "last 7 days: at least 1 h · at least 12 AIU");
  assert.deepEqual(metricsPage.parse(metricsOf(x.root, board())).used, seen.view);

  // Eight days on there is new work, and the clone is no longer of the period.
  tally(ledger.bills.used, "api", now + 8 * day, "aiu", { workedMs: 3_600_000, nano: 12e9 });
  write(join(x.root, ".team/run/metrics.json"), `${JSON.stringify(ledger)}\n`);
  assert.equal(usedOf(x.root, board(), now + 8 * day).line, "last 7 days: 1 h · 12 AIU");
});

test("a clone cancelled before it reported is named, as nothing shows that its work was counted", async (t) => {
  const { x, board, assign, close } = await team(t);
  OUT.everyMs = 0;
  t.after(() => { OUT.everyMs = 10_000; });
  const ledger = emptyLedger();
  ledger.bills = emptyBills(0);
  ledger.bills.used = emptyUsed(0);
  tally(ledger.bills.used, "api", Date.now(), "aiu", { workedMs: 3_600_000, nano: 12e9 });
  ledger.uncounted.web = "codex";
  write(join(x.root, ".team/run/metrics.json"), JSON.stringify(ledger));
  await assign();
  await close("A-001", "cancelled");
  assert.equal(board().copies()["api-clone1"], undefined);
  assert.match(await x.call(x.seat("supervisor"), "lookup", {}), /api-clone1 \(a clone removed before it was counted\)/);
});

test("a copy starts on one assignment with its member's role, reports, and is gone when that is closed", async (t) => {
  const { x, sup, board, assign, report, close, roster, file, local } = await team(t);
  const toml = file("team.toml");
  assert.match(await assign(), /^A-001 started api-clone1\. api-clone1 is a temporary clone of api/);
  const copy = x.seat("api-clone1");
  assert.equal(copy.model, "m");
  assert.match(x.sent.at(-1)!.text, /temporary clone of the "api" member[\s\S]*Change no product files and commit nothing/);
  assert.equal(file("team.toml"), toml, "team.toml does not change");
  assert.deepEqual(board().members().map((s) => s.name), ["api", "web"]);
  const card = (await roster())!.members.find((m) => m.name === "api-clone1")!;
  assert.deepEqual(card.copy, { of: "api", assignment: "A-001" });
  assert.match(await x.call(copy, "lookup", {}), /./);

  await report("api-clone1", "A-001", { nothing_learned: undefined, decisions: [{ choice: "Sessions expire after an hour", why: "read in api/a.ts" }] });
  assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /api-clone1/);
  assert.match(await x.call(x.seat("supervisor"), "lookup", { query: "sessions expire" }), /from a clone.*Sessions expire after an hour/);
  await x.call(sup, "assign", { seat: "api", summary: "Next", ask: "Go on" });
  assert.match(x.sent.filter((s) => s.to === "api").at(-1)!.text, /api, clone 1 added to your knowledge: API-DEC-001 \(from A-001\)/);
  await x.call(sup, "assign", { seat: "api", summary: "Next", ask: "And this", follow_up: "A-002" });
  assert.doesNotMatch(x.sent.filter((s) => s.to === "api").at(-1)!.text, /added to your knowledge/);
  assert.match(await x.call(x.seat("api"), "lookup", { query: "sessions expire" }), /from a clone.*Sessions expire after an hour/);

  await close("A-001");
  assert.ok(copy.archivedAt);
  assert.deepEqual(local().copies, {});
  assert.equal(local().seats["api-clone1"], undefined);
  assert.ok(!(await roster())!.members.some((m) => m.name === "api-clone1"));
  assert.ok(existsSync(join(x.root, ".team/out/A-001-api-clone1.md")), "the report stays");
  assert.match(await x.call(x.seat("api"), "lookup", { query: "sessions expire" }), /Sessions expire after an hour/);
  await assert.rejects(assign({ seat: "api-clone1", clone: undefined, follow_up: "A-001" }), /no clone api-clone1 any more/);
});

test("copy: true does what clone: true does", async (t) => {
  const { x, assign } = await team(t);
  assert.match(await assign({ clone: undefined, copy: true }), /^A-001 started api-clone1\. api-clone1 is a temporary clone of api/);
  assert.match(x.sent.at(-1)!.text, /temporary clone of the "api" member/);
});

test("cancelling a copy's assignment ends the copy, and the next one gets a new number", async (t) => {
  const { x, assign, close, local } = await team(t);
  await assign();
  const first = x.seat("api-clone1");
  await close("A-001", "cancelled");
  assert.ok(first.archivedAt);
  assert.deepEqual(local().copies, {});
  assert.match(await assign(), /api-clone2/);
});

test("a copy that stopped is ended by cancelling, and one that Paseo does not archive is tried again", async (t) => {
  const { x, assign, close, local, hand, board } = await team(t);
  await assign();
  const copy = x.seat("api-clone1");
  copy.status = "error";
  x.fail.archive = true;
  await close("A-001", "cancelled");
  assert.deepEqual(Object.keys(local().copies), ["api-clone1"], "kept until it is archived");
  x.fail.archive = false;
  await recoverCopies(hand, board(), false);
  assert.ok(copy.archivedAt);
  assert.deepEqual(local().copies, {});
});

test("only its own assignment goes to a copy, a copy has no copy, and it does not review", async (t) => {
  const { x, sup, assign, report } = await team(t);
  await assign();
  await assert.rejects(assign({ seat: "api-clone1" }), /is a clone, and a clone has no clone/);
  await assert.rejects(assign({ seat: "api-clone1", clone: undefined }), /takes only its own assignment, A-001/);
  await assert.rejects(assign({ follow_up: "A-001" }), /clone starts a new assignment|belongs to/);
  await assert.rejects(assign({ type: "fyi" }), /changes no product files/);
  await assert.rejects(assign({ extra_files: ["docs/x.md"] }), /changes no product files/);
  await assert.rejects(assign({ seat: "web", clone: undefined, review: "api-clone1" }), /clone/);
  await assert.rejects(x.call(sup, "staff", { action: "change", member: "api-clone1", model: "copilot/s", reason: "r" }), /clone/);
  await report("api-clone1", "A-001");
  assert.match(await x.call(sup, "assign", { seat: "api-clone1", summary: "More", ask: "Also web/", follow_up: "A-001" }), /sent to api-clone1/);
});

test("the limit is two, the user changes it, and a refused copy records nothing", async (t) => {
  const { x, assign, close, board } = await team(t);
  await assign();
  await assign({ seat: "web" });
  const rows = board().rows().length;
  await assert.rejects(assign(), /2 of 2 clones are open: api, clone 1 \(A-001\), web, clone 1 \(A-002\)/);
  assert.equal(board().rows().length, rows);
  saveSettings(board(), { copies: 3 });
  assert.equal(copyLimit(board()), 3);
  assert.equal(readSettings(board()).copies, 3);
  assert.match(await assign(), /api-clone2/);
  saveSettings(board(), { copies: 0 });
  await close("A-001");
  await assert.rejects(assign(), /allows no clones/);
});

test("deactivating a member ends its copies", async (t) => {
  const { x, assign, hand, board, local } = await team(t);
  await assign();
  const copy = x.seat("api-clone1");
  const done = await changeByUser(hand, board(), { action: "deactivate", member: "api" });
  await settle();
  assert.ok(copy.archivedAt, done.line);
  assert.deepEqual(local().copies, {});
  assert.match(board().rows().find((r) => r.id === "A-001")!.status, /^cancelled: api was deactivated/);
});

test("a copy whose first message cannot be sent leaves no assignment open, no record and no agent", async (t) => {
  const { x, assign, board, local } = await team(t);
  x.fail.hold = async () => { throw new Error("no room"); };
  await assert.rejects(assign(), /recorded as cancelled/);
  assert.deepEqual(local().copies, {});
  assert.equal(x.seat("api-clone1"), undefined);
  assert.match(board().rows()[0].status, /^cancelled/);
});

test("after a restart a cut-short copy is removed, an orphan archived, and a lost chat told to the supervisor", async (t) => {
  const { x, assign, hand, board, local } = await team(t);
  await assign();
  const copy = x.seat("api-clone1");
  board().updateLocal((l) => { l.copies!["web-copy1"] = { of: "web" }; });
  await recoverCopies(hand, board(), false);
  assert.deepEqual(Object.keys(local().copies), ["api-clone1"]);
  assert.ok(!copy.archivedAt, "a running copy stays");

  copy.archivedAt = "2026-12-24T00:00:00Z";
  await recoverCopies(hand, board(), false);
  assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /api, clone 1 has no chat[\s\S]*follow_up A-001/);

  const orphan = { ...copy, id: "lost", archivedAt: undefined, metadata: { [IDENTITY]: { root: x.root, role: "seat", seat: "api-copy-7" } } };
  x.agents.set("lost", orphan);
  await archiveOrphan(x.paseo, board(), "api-copy-7", "lost");
  assert.ok(x.agents.get("lost")!.archivedAt);
  await endCopies(hand, board(), "api", "test");
  assert.deepEqual(local().copies, {});
});


test("a follow-up to a copy takes neither extra files nor an fyi", async (t) => {
  const { x, sup, assign, board, local } = await team(t);
  await assign();
  const before = [board().rows(), local().paseo.extra_files];
  const follow = (more: object) => x.call(sup, "assign", { seat: "api-clone1", summary: "More", ask: "And this", follow_up: "A-001", ...more });
  await assert.rejects(follow({ type: "fyi" }), /an fyi cannot go to one/);
  await assert.rejects(follow({ extra_files: ["docs/x.md"] }), /extra_files cannot go to one/);
  assert.deepEqual([board().rows(), local().paseo.extra_files], before);
});

test("a start cut short between the row and the copy's record is taken up again", async (t) => {
  const { x, sup, assign, hand, board, local } = await team(t);
  board().updateLocal((l) => { (l.copies ??= {})["api-copy-1"] = { of: "api" }; });
  board().assign({ type: "task", seat: "api-copy-1", summary: "Review the login" });
  await recoverCopies(hand, board(), false);
  assert.equal(local().copies["api-copy-1"].assignment, "A-001");
  assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /api, clone 1 has no chat[\s\S]*follow_up A-001/);
  await x.call(sup, "assign", { seat: "api-copy-1", summary: "Again", ask: "Read api/a.ts", follow_up: "A-001" });
  assert.match(x.seat("api-copy-1").metadata[IDENTITY].seat, /api-copy-1/);
  assert.match(x.sent.at(-1)!.text, /temporary clone of the "api" member[\s\S]*Read api\/a\.ts/);
  await assert.rejects(assign({ seat: "api-copy-1" }), /clone/);
});

test("what a copy saved goes with its member's first message, also after a start that failed", async (t) => {
  const { x, sup, assign, report } = await team(t);
  await assign();
  await report("api-clone1", "A-001", { nothing_learned: undefined, decisions: [{ choice: "Sessions expire after an hour", why: "read in api/a.ts" }] });
  const own = () => x.call(sup, "assign", { seat: "api", summary: "Own", ask: "Go on" });
  x.fail.hold = async () => { throw new Error("no room"); };
  await assert.rejects(own(), /recorded as cancelled/);
  x.fail.hold = undefined;
  await own();
  await settle();
  await own();
  const got = x.sent.filter((s) => s.to === "api").map((s) => s.text.includes("added to your knowledge: API-DEC-001"));
  assert.deepEqual(got, [true, false]);
});

// Clones stored under names of the form api-copy1 or api-copy-1 are read too.
for (const old of ["api-copy1", "api-copy-1"]) test(`a copy opened as ${old} goes on: label, report, message to its member, close, gone`, async (t) => {
  const { x, sup, assign, hand, board, report, close, roster, local } = await team(t);
  board().updateLocal((l) => { (l.copies ??= {})[old] = { of: "api" }; });
  board().assign({ type: "task", seat: old, summary: "Review the login" });
  await recoverCopies(hand, board(), false);
  await x.call(sup, "assign", { seat: old, summary: "Again", ask: "Read api/a.ts", follow_up: "A-001" });
  assert.equal((await roster())!.members.find((m) => m.name === old)!.copy?.of, "api");
  assert.match(await assign(), /started api-clone2\./);
  await report(old, "A-001", { nothing_learned: undefined, decisions: [{ choice: "Sessions expire after an hour", why: "read in api/a.ts" }] });
  await x.call(sup, "assign", { seat: "api", summary: "Next", ask: "Go on" });
  assert.match(x.sent.filter((s) => s.to === "api").at(-1)!.text, /api, clone 1 added to your knowledge: API-DEC-001/);
  await close("A-001");
  assert.deepEqual([local().copies[old], local().seats[old]], [undefined, undefined]);
  await assert.rejects(x.call(sup, "assign", { seat: old, summary: "x", ask: "y", follow_up: "A-001" }), new RegExp(`no clone ${old} any more`));
});

test("a new clone's number is past those of every form, and its name is no member's", () => {
  const board = { rows: () => [{ seat: "api-copy-2" }], copies: () => ({ "api-copy3": { of: "api" } }), members: () => [{ name: "api-copy4" }, { name: "api-copy-5" }, { name: "api-clone6" }] };
  assert.equal(copyName(board as unknown as Board, "api"), "api-clone7");
  for (const name of ["api-clone7", "api-copy7", "api-copy-7"]) assert.equal(copyLabel(name), "api, clone 7");
});


test("a copy of a member with a number in its name records what it learned, under a name every version accepts", async (t) => {
  const { x, assign, report, roster, file, local } = await team(t);
  writeFileSync(join(x.root, ".team/team.toml"), `${file("team.toml")}\n\n[[seat]]\nname = "api-2"\nrole = "repo"\nprefix = "APJ"\nowns = []\nmodel = "copilot/m"\n`);
  assert.match(await assign({ seat: "api-2" }), /^A-001 started api2-clone1\./);
  assert.equal(local().copies["api2-clone1"].of, "api-2");
  await report("api2-clone1", "A-001", { decisions: [{ choice: "Sessions expire after an hour", why: "read in api/a.ts" }] });
  assert.match(file("seats/api-2/knowledge.jsonl"), /APJ-DEC-001[\s\S]*Sessions expire after an hour/);
  const card = (await roster())!.members.find((m) => m.name === "api2-clone1")!;
  assert.equal(memberLabel(card), "api-2, clone 1");
  assert.equal(memberLabel({ name: "api-clone2" }), "api-clone2", "a member's own name");
  await x.call(x.seat("supervisor"), "close", { assignment: "A-001", outcome: "done", note: "ok", nothing_learned: "routine" });
  await assign({ seat: "api-2" });
  await report("api2-clone2", "A-002", { status: "needs_input", question: "Which login?" });
  const hand = { paseo: x.paseo, approvals: x.approvals, watch: x.watch, compactor: x.compactor };
  const page = (await teamPage(hand, openTeam(x.root)!, x.root)).map((i) => i.text).join("\n");
  assert.match(page, /\(api-2, clone 2\) needs input/);
});

test("cancelling a copy in its first turn says the copy is ended, and advises nothing that is refused", async (t) => {
  const { x, assign, close } = await team(t);
  await assign();
  x.seat("api-clone1").status = "running";
  const said = await close("A-001", "cancelled");
  assert.match(said, /api, clone 1 is ended\./);
  assert.doesNotMatch(said, /next assignment|turn|api-clone1|Not committed/);
});

test("a copy whose chat is archived while it waits for an answer is told too", async (t) => {
  const { x, assign, report, hand, board } = await team(t);
  await assign();
  const copy = x.seat("api-clone1");
  await report("api-clone1", "A-001", { status: "needs_input", question: "Which login?", nothing_learned: "routine" });
  copy.archivedAt = "2026-12-24T00:00:00Z";
  await copyArchived(hand, board(), "api-clone1", copy.id, false);
  assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /api, clone 1 has no chat[\s\S]*follow_up A-001/);
});

test("the assignment closed last is first among the finished, however old it is", async (t) => {
  const { assign, close, roster } = await team(t);
  await assign();
  for (let n = 2; n <= 10; n++) {
    await assign();
    await close(`A-${String(n).padStart(3, "0")}`, "cancelled");
  }
  await close("A-001", "cancelled");
  assert.deepEqual((await roster())!.finished.map((r) => r.id).slice(0, 2), ["A-001", "A-010"]);
});

/** The member's own chat, which starts with its first assignment. */
const chatOfApi = async (t: { x: any; sup: any }) => { await t.x.call(t.sup, "assign", { seat: "api", summary: "Own work", ask: "Go" }); return t.x.seat("api"); };
const runsOn = (a: { config?: any }) => `${a.config.config.provider} ${a.config.config.thinkingOptionId ?? "-"}`;

test("a clone runs on what its member's chat runs on, also when team.toml names another model, and keeps it when started again", async (t) => {
  const made = await team(t), { x, sup, assign, hand, board } = made;
  const api = await chatOfApi(made);
  Object.assign(api, { model: "big", runtimeInfo: { thinkingOptionId: "high" } });
  assert.match(await assign(), /temporary clone of api, on copilot\/big with reasoning effort high:/);
  const clone = x.seat("api-clone1");
  assert.equal(runsOn(clone), "copilot/big high");

  Object.assign(api, { model: "other", runtimeInfo: {} });
  clone.archivedAt = "2026-12-24T00:00:00Z";
  await copyArchived(hand, board(), "api-clone1", clone.id, false);
  await x.call(sup, "assign", { seat: "api-clone1", summary: "Review the login", ask: "Read api/a.ts", follow_up: "A-002" });
  const fresh = [...x.agents.values()].find((a) => a.metadata[IDENTITY].seat === "api-clone1" && !a.archivedAt)!;
  assert.equal(runsOn(fresh), "copilot/big high");
});

test("a clone is not started when its member's chat cannot be looked at", async (t) => {
  const made = await team(t), { x, assign, board, local } = made;
  const api = await chatOfApi(made);
  api.model = "big";
  const ref = x.paseo.agents.ref;
  t.mock.method(x.paseo.agents, "ref", (id: string) => (id === api.id ? { ...ref(id), refresh: async () => { throw new Error("connection interrupted"); } } : ref(id)));
  const agents = x.agents.size, rows = board().rows().length;
  await assert.rejects(assign(), /Could not look at api's chat.*connection interrupted.*Nothing was started/);
  assert.deepEqual([x.agents.size, board().rows().length, local().copies], [agents, rows, undefined]);
});

test("a clone of a member with no chat takes team.toml's model", async (t) => {
  const made = await team(t);
  Object.assign(await chatOfApi(made), { model: "big", archivedAt: "2026-12-24T00:00:00Z" });
  assert.match(await made.assign(), /temporary clone of api, on copilot\/m:/);
});

test("the supervisor may name a model the user allows for a clone, and no other", async (t) => {
  const made = await team(t), { x, assign, board, local } = made;
  saveSettings(board(), { models: ["copilot/m", "copilot/s"] });
  Object.assign(await chatOfApi(made), { model: "big", runtimeInfo: { thinkingOptionId: "high" } });
  const agents = x.agents.size, rows = board().rows().length;
  await assert.rejects(assign({ model: "copilot/nope" }), /does not allow the model copilot\/nope.*Allowed: copilot\/m, copilot\/s, and copilot\/big, which api runs on\. Nothing was started/);
  assert.deepEqual([x.agents.size, board().rows().length, local().copies], [agents, rows, undefined]);
  await assert.rejects(assign({ clone: undefined, model: "copilot/s" }), /model is only for a new clone/);
  assert.match(await assign({ model: "s" }), /on copilot\/s:/);
  assert.equal(runsOn(x.seat("api-clone1")), "copilot/s -", "the member's effort is not for another model");
  assert.match(await assign({ model: "copilot/big" }), /on copilot\/big with reasoning effort high:/);
});

test("a finished assignment says that a clone did it, and offers its chat while Paseo has it", async (t) => {
  const { x, sup, assign, report, close, roster, board } = await team(t);
  await assign();
  const clone = x.seat("api-clone1");
  await report("api-clone1", "A-001");
  await close("A-001");
  await x.call(sup, "assign", { seat: "web", summary: "Own work", ask: "Go" });
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled", note: "no", nothing_learned: "routine" });
  const of = async (id: string) => { const r = (await roster())!; const a = r.finished.find((f) => f.id === id)!; return { by: finishedBy(a, r.members), clone: a.clone }; };
  assert.deepEqual(await of("A-001"), { by: "api, clone 1", clone: { of: "api", chat: clone.id } });
  assert.deepEqual(await of("A-002"), { by: "web", clone: undefined });
  x.agents.delete(clone.id);
  assert.deepEqual(await of("A-001"), { by: "api, clone 1", clone: { of: "api" } });
  // A board without `gone_clones` keeps only the name.
  board().updateLocal((l) => { delete l.gone_clones; });
  assert.deepEqual(await of("A-001"), { by: "api, clone 1", clone: undefined });
});

test("a copy whose chat the user archives is told to the supervisor at once, and can be sent the task again", async (t) => {
  const { x, sup, assign, report, close, hand, board } = await team(t);
  await assign();
  const copy = x.seat("api-clone1");
  const notices = () => x.sent.filter((s) => s.to === "supervisor" && /api, clone 1 has no chat/.test(s.text)).length;
  copy.archivedAt = "2026-12-24T00:00:00Z";
  await copyArchived(hand, board(), "api-clone1", "another chat", false);
  assert.equal(notices(), 0);
  await copyArchived(hand, board(), "api-clone1", copy.id, false);
  assert.equal(notices(), 1);
  assert.match(x.sent.at(-1)!.text, /assign \(seat api-clone1, follow_up A-001/);
  await x.call(sup, "assign", { seat: "api-clone1", summary: "Review the login", ask: "Read api/a.ts", follow_up: "A-001" });
  const fresh = [...x.agents.values()].find((a) => a.metadata[IDENTITY].seat === "api-clone1" && !a.archivedAt)!;
  assert.ok(fresh && fresh.id !== copy.id);
  await x.call(fresh, "report", { assignment: "A-001", status: "done", result: "Read it", nothing_learned: "routine" });
  await close("A-001");
  await copyArchived(hand, board(), "api-clone1", fresh.id, false);
  assert.equal(notices(), 1, "nothing for an assignment that has ended");
});
