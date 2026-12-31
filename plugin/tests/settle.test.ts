// A gate stopped after two rounds is the supervisor's: at close it settles each open finding as fixed elsewhere, backlog or accepted risk.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { answerSkip, gateOf, gateView, mustPoints, readEntries } from "../server/gates.ts";
import { reflogEnv } from "../server/git.ts";
import { createTeam, workOf } from "../server/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

const git = (root: string, member: string | null, ...args: string[]) =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, GIT_REFLOG_ACTION: undefined, ...(member ? reflogEnv(member) : {}) } });
const F = "the session is lost on reload\nno test for a wrong password\nthe retry can run twice";

/** A team whose first assignment, by api, was stopped after two rounds of review by web, with three findings open.
 * `older`: the check never saw the work, as in a stored gate whose check waited for the review to pass. */
async function stopped(t: TestContext, check?: string, { answer = "F1: fixed", judge = "web", older = false } = {}) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s",
    seats: ["api", "web", "ops"].map((name) => ({ name, owns: [`${name}/**`], model: "copilot/m" })) });
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  let n = 0;
  const commit = () => { const path = `api/f${n++}.ts`; write(join(x.root, path), path); git(x.root, "api", "add", path); git(x.root, "api", "commit", "-q", "-m", path); };
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  // Points given as text are sent as shown ones.
  const say = (who: string, id: string, extra: { must_fix?: unknown; [key: string]: unknown } = {}) => {
    const p = typeof extra.must_fix === "string" ? mustPoints(extra.must_fix) : [];
    return x.call(x.seat(who), "report", { assignment: id, status: "done", result: `${who} says ok`, nothing_learned: "routine", must_fix: "none", ...extra, ...(p.length ? { must_fix: p.map((i) => ({ point: i.text, shown: "seen" })) } : {}) });
  };
  const last = (who: string) => /\[assignment: (A-\d+) /.exec(x.sent.filter((s) => s.to === who).at(-1)!.text)![1];
  await x.call(sup, "assign", { seat: "api", summary: "Login", ask: "Add login", ...(judge === "web" ? { review: "web" } : {}), ...(check && !older ? { check } : {}) });
  const round = async (must_fix: string, said = "api says ok", extra: object = {}) => {
    commit(); await say("api", "A-001", { result: said }); await say(judge, last(judge), { must_fix, ...extra });
    const beside = Object.entries(gateOf(board(), "A-001")?.sent?.steps ?? {}).find(([, p]) => p.kind === "check" && !p.done);
    if (beside && judge === "web") await say("ops", beside[0]);
  };
  const settle = (entries: string[], extra: object = {}) => x.call(sup, "close", { assignment: "A-001", settle: entries, ...extra });
  const status = (id = "A-001") => board().rows().find((r) => r.id === id)!.status;
  const page = () => x.call(sup, "lookup", {});
  const lines = () => gateView(board()).lines.map((l) => `${l.kind} ${l.state}${l.text ? `: ${l.text}` : ""}`);
  const k = { ...x, sup, board, say, last, commit, round, settle, status, page, lines };
  await round("first point");
  await assert.rejects(settle(["F1: backlog, later"]), /no gate that stopped after two rounds/, "not before two rounds");
  await round(F, answer);
  if (older) {
    const file = join(x.root, ".team/run/gates.json"), stored = JSON.parse(readFileSync(file, "utf8"));
    stored.gates["A-001"].check = check;
    writeFileSync(file, JSON.stringify(stored));
  }
  return k;
}
async function finish(k: Awaited<ReturnType<typeof stopped>>, id: string) {
  await k.say("ops", id);
  await k.call(k.sup, "close", { assignment: id });
}
/** An assignment of ops closed as done, to have fixed something in. */
async function fixer(k: Awaited<ReturnType<typeof stopped>>, done = true) {
  const out = await k.call(k.sup, "assign", { seat: "ops", summary: "Keep the session", ask: "Keep it", of: "A-001" });
  const id = /A-\d+/.exec(out)![0];
  if (done) await finish(k, id);
  return id;
}
/** The three open findings of `stopped`: F1 was the first round's. */
const ids = () => ["F2", "F3", "F4"];

test("a stopped gate closes with one finding of each kind settled, without the user, and never counts as passed", async (t) => {
  const k = await stopped(t);
  assert.deepEqual(k.lines(), ["review decide: the supervisor decides"]);
  const fix = await fixer(k, false);
  assert.deepEqual(k.lines(), [`review decide: the supervisor decides, ${fix} is open for it`]);
  await finish(k, fix);
  const [a, b, c] = ids();
  const notes = k.notes.length;
  const out = await k.settle([`${a}: fixed ${fix}, the session is kept now`, `${b}: backlog, needs a test server | later`, `${c}: risk, a retry is harmless`]);
  assert.match(out, /^A-001 closed\. Findings settled by the supervisor \(A-001-F2 fixed in A-\d+, A-001-F3 backlog, A-001-F4 accepted risk\), the result not seen by the reviewer\./);
  assert.equal(k.notes.length, notes, "the user is not asked");
  assert.match(k.status(), /^done: findings settled by the supervisor \(.+\), the result not seen by the reviewer$/);
  assert.equal(gateOf(k.board(), "A-001")!.stage, "work", "not passed");
  const board = readFileSync(join(k.root, ".team/board.md"), "utf8");
  assert.match(board, /\| \d{4}-\d\d-\d\d \| Backlog: A-001-F3 no test for a wrong password \| needs a test server \\\| later \| supervisor \|/);
  assert.match(board, /\| Accepted risk: A-001-F4 the retry can run twice \| a retry is harmless \| supervisor \|/);
  assert.equal(board.includes("Backlog: A-001-F2"), false);
  const page = await k.page();
  assert.match(page, /Decided and put off:\n- Backlog: A-001-F3 no test for a wrong password\n- Accepted risks: A-001-F4 the retry can run twice/);
  assert.match(page, /Findings settled by the supervisor, the result not seen again by a reviewer: A-001 "Login"/);
  assert.doesNotMatch(page, /Passed:|user decides|skipped/);
  assert.deepEqual(k.lines(), [], "a closed assignment leaves \"Reviews and checks\" at once");
});

test("settling is refused: a finding left out, an unknown, cancelled or unreported fix, no reason, and skip", async (t) => {
  const k = await stopped(t);
  const [a, b, c] = ids();
  const rest = [`${b}: backlog, later`, `${c}: risk, fine`];
  await assert.rejects(k.settle(rest), new RegExp(`nothing is said about A-001-${a}`));
  await assert.rejects(k.settle([`${a}: fixed A-099, x`, ...rest]), /no assignment A-099/);
  await assert.rejects(k.settle([`${a}: fixed A-001, x`, ...rest]), /another assignment/);
  const open = await fixer(k, false);
  await assert.rejects(k.settle([`${a}: fixed ${open}, x`, ...rest]), new RegExp(`${open} is not closed as done`));
  await k.say("ops", open);
  await assert.rejects(k.settle([`${a}: fixed ${open}, x`, ...rest]), new RegExp(`${open} is not closed as done \\(reported\\)\\. Close it first`), "reported done is not enough");
  await k.call(k.sup, "close", { assignment: open, outcome: "cancelled" });
  await assert.rejects(k.settle([`${a}: fixed ${open}, x`, ...rest]), new RegExp(`${open} was cancelled`));
  await assert.rejects(k.settle([`${a}: backlog`, ...rest]), /short reason/);
  await assert.rejects(k.settle([`F9: backlog, x`, ...rest]), /F9 is not an open finding/);
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001", skip: "enough" }), /skip does not apply.*the user is not asked.*close: settle/);
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001" }), /close: settle, one entry for each of A-001-F2, A-001-F3, A-001-F4/);
  assert.equal(gateOf(k.board(), "A-001")!.ask, undefined);
  assert.doesNotMatch(k.status(), /^(done|closed)/);
  assert.equal(readFileSync(join(k.root, ".team/board.md"), "utf8").includes("Backlog:"), false, "a refused close records nothing");
});

test("a gates.json that waits for the user loads, and the supervisor settles it", async (t) => {
  const k = await stopped(t);
  const file = join(k.root, ".team/run/gates.json"), state = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(state.gates["A-001"], { stop: "user", more: true });
  writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(k.lines(), ["review decide: the supervisor decides"]);
  assert.match(await k.settle(["F2, F3, F4: risk, fine"]), /A-001 closed/);
});

test("a finished backlog entry leaves the page; its row stays on the board", async (t) => {
  const k = await stopped(t);
  await k.settle(["F2, F3: backlog, later", "F4: risk, fine"]);
  const fix = await fixer(k);
  await assert.rejects(k.settle(["F2: backlog, again"]), /can only become fixed or an accepted risk/);
  assert.match(await k.settle([`F2: fixed ${fix}, done now`]), /Off the backlog: A-001-F2 fixed in/);
  const page = await k.page();
  assert.doesNotMatch(page, /Backlog: A-001-F2/);
  assert.match(page, /Backlog: A-001-F3/);
  const board = readFileSync(join(k.root, ".team/board.md"), "utf8");
  assert.match(board, /Backlog: A-001-F2 the session is lost/);
  assert.match(board, new RegExp(`Backlog done: A-001-F2 \\(fixed in ${fix}\\) \\| done now`));
});

test("settling the review's findings does not drop the check: it runs, and what it finds is settled the same way", async (t) => {
  const k = await stopped(t, "ops", { older: true });
  const out = await k.settle(["F2, F3, F4: risk, fine"]);
  assert.match(out, /not closed yet: ops never looked at it, so the check runs first/);
  assert.equal(k.status(), "in check");
  const check = k.sent.filter((s) => s.to === "ops").at(-1)!.text;
  assert.match(check, /settled these findings, do not report them again/);
  assert.deepEqual(k.lines(), ["review settled: accepted as a risk", "check waiting"]);
  await k.say("ops", k.last("ops"));
  const end = k.sent.filter((s) => s.to === "supervisor").at(-1)!.text;
  assert.match(end, /The check passed[\s\S]*result not seen by the reviewer/);
  assert.doesNotMatch(end, /Gate passed|review and check/);
  assert.deepEqual(k.lines(), ["review settled: accepted as a risk", "check passed"], "still open");
  assert.match(await k.call(k.sup, "close", { assignment: "A-001" }), /A-001 closed\. Findings settled by the supervisor/);
  assert.match(k.status(), /result not seen by the reviewer/);
  assert.doesNotMatch(await k.page(), /Passed:/);
  assert.deepEqual(k.lines(), []);
});

test("a check that could not be sent after settling is sent by the next close; what it finds is settled too", async (t) => {
  const k = await stopped(t, "ops", { older: true });
  await fixer(k); // ops has an agent now, so sending to it can fail
  k.fail.send = true;
  await assert.rejects(k.settle(["F2, F3, F4: risk, fine"]), /no connection/);
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001" }), /check by ops did not take place \(no connection\)[\s\S]*Only the user can skip/);
  k.fail.send = false;
  await assert.rejects(k.settle(["F2, F3, F4: risk, fine"]), /check by ops runs now/);
  assert.equal(k.status(), "in check");
  await k.say("ops", k.last("ops"), { must_fix: "it crashes on start" });
  const g = gateOf(k.board(), "A-001")!;
  assert.equal(g.stop, "supervisor");
  assert.match(await k.settle(["F5: backlog, later"]), /A-001 closed/);
  assert.deepEqual(k.lines(), []);
  assert.match(k.status(), /A-001-F5 backlog.*not seen by the reviewer or the check seat/);
  assert.match(await k.page(), /not seen again by the reviewer or the check seat: A-001/);
});

test("an earlier finding the author did not answer must be settled too", async (t) => {
  const k = await stopped(t, undefined, { answer: "F1: still unresolved" });
  await assert.rejects(k.settle(["F2, F3, F4: risk, fine"]), /nothing is said about A-001-F1\./);
  assert.match(await k.settle(["F1, F2, F3, F4: risk, fine"]), /A-001 closed/);
  assert.match(readFileSync(join(k.root, ".team/board.md"), "utf8"), /Accepted risk: A-001-F1 first point/);
});

test("a follow-up on the stopped gate keeps the unanswered finding to be settled", async (t) => {
  const k = await stopped(t, undefined, { answer: "F1: still unresolved" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F2", follow_up: "A-001", cause: "seat_mistake" });
  await assert.rejects(k.settle(["F2, F3, F4: risk, fine"]), /nothing is said about A-001-F1\./);
  assert.match(await k.settle(["F1, F2, F3, F4: risk, fine"]), /A-001 closed/);
});

test("once two rounds are used the user is not asked to skip: not in the extra round, nor by a request made before", async (t) => {
  const k = await stopped(t);
  const file = join(k.root, ".team/run/gates.json"), state = () => JSON.parse(readFileSync(file, "utf8"));
  const old = state();
  Object.assign(old.gates["A-001"], { stop: "user", more: true, ask: { why: "enough", at: new Date().toISOString(), rev: workOf(k.board(), "A-001").revision, id: "r1", ep: old.epochs["A-001"] } });
  writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(gateView(k.board()).skips, []);
  await assert.rejects(answerSkip({ paseo: k.paseo, reported: k.approvals.reported, compactor: k.compactor }, k.board(), "A-001", true, "r1"), /nothing to ask you/);
  assert.equal(state().gates["A-001"].skipped, undefined);

  const j = await stopped(t);
  await j.call(j.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F2", follow_up: "A-001", cause: "seat_mistake" });
  const notes = j.notes.length;
  await assert.rejects(j.call(j.sup, "close", { assignment: "A-001", skip: "enough" }), /skip does not apply once two rounds are used; the user is not asked/);
  await assert.rejects(j.call(j.sup, "close", { assignment: "A-001" }), (e: Error) => !/Only the user can skip/.test(e.message));
  assert.deepEqual([j.notes.length, gateOf(j.board(), "A-001")!.ask], [notes, undefined]);
});

const own = (n: number) => `.team/out/A-001-review-web-text${n}.md`;
/** A review that hands in its own file for each of these verdicts, in turn. */
async function files(t: TestContext, verdicts: [name: string, body: string, answer: string][]) {
  const k = await stopped(t);
  await k.call(k.sup, "close", { assignment: "A-001", outcome: "cancelled" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Logout", ask: "Add logout", review: "web" });
  const id = k.last("api");
  for (const [i, [name, body, answer]] of verdicts.entries()) {
    if (i === 2) await k.call(k.sup, "assign", { seat: "api", summary: "Logout", ask: `Fix ${id}-F2`, follow_up: id, cause: "seat_mistake" });
    write(join(k.root, ".team/out", name), body);
    k.commit();
    await k.say("api", id, { result: answer });
    await k.say("web", k.last("web"), { findings: `.team/out/${name}` });
  }
  return { ...k, id, settle: (entries: string[]) => k.call(k.sup, "close", { assignment: id, settle: entries }) };
}

test("a file name the reviewer uses again cannot hide the later verdict; what was answered is not asked for", async (t) => {
  const k = await files(t, [["auth.md", "F1: no timeout\n", "ok"], ["retry.md", "F2: retries forever\n", "F1: fixed"], ["auth.md", "F3: the token is logged\n", "F1: fixed, F2: fixed"]]);
  await assert.rejects(k.settle([`F2: backlog, later`]), /F2 is not an open finding of A-004\. Open: A-004-F3\./);
  await assert.rejects(k.call(k.sup, "close", { assignment: k.id }), /one entry for each of A-004-F3:/);
  assert.match(await k.settle(["F3: risk, fine"]), /A-004 closed/);
});

test("a findings file with a space in its name and no numbers is settled, put in the backlog and taken off it", async (t) => {
  const k = await files(t, [["login findings.md", "The token stays valid.\n", "ok"], ["login findings.md", "The token stays valid.\n", "A-004-F1: fixed"]]);
  await k.settle(["F2: backlog, later"]);
  assert.match(await k.page(), /Backlog: A-004-F2 See \.team\/out\/login findings\.md: The token stays valid\./);
  assert.match(await k.settle(["F2: risk, stays"]), /Off the backlog: A-004-F2/);
  const page = await k.page();
  assert.doesNotMatch(page, /Backlog:/);
  assert.match(page, /Accepted risks: A-004-F2/);
});

test("a number used again for another point leaves both open, each to be settled; what was answered is not asked for", async (t) => {
  const k = await files(t, [["auth.md", "F1: no timeout\n", "ok"], ["retry.md", "F2: retries forever\n", "F1: still open"], ["auth.md", "F1: session persists on logout\n", "F1: still open, F2: fixed"]]);
  await assert.rejects(k.settle(["F1: backlog, later"]), /nothing is said about A-004-F1#2\. .*A-004-F1 \(\.team\/out\/A-004-review-web-text1\.md\), A-004-F1#2 \(\.team\/out\/A-004-review-web-text3\.md\):/);
  assert.match(await k.settle(["F1: backlog, later", "F1#2: backlog, later"]), /A-004 closed/);
  assert.match(await k.page(), /Backlog: A-004-F1 no timeout.*A-004-F1#2 session persists on logout/);
});

test("the same point raised again under its number stays one finding; a point that cannot be compared does not", async (t) => {
  const same = await files(t, [["a.md", "F1: no timeout\n", "ok"], ["b.md", "F2: retries\n", "F1: still open"], ["c.md", "- **F1**:  no   timeout\n", "F1: still open, F2: fixed"]]);
  assert.match(await same.settle(["F1: risk, fine"]), /A-004 closed/);
  const bare = await files(t, [["a.md", "F1: BLOCKING\nthe timeout\n", "ok"], ["b.md", "F2: retries\n", "F1: still open"], ["c.md", "### F1\n", "F1: still open, F2: fixed"]]);
  await assert.rejects(bare.settle(["F1: risk, fine"]), /nothing is said about A-004-F1#2/);
});

test("the same number twice in one verdict is two findings, also when only a sign differs between two verdicts", async (t) => {
  const twice = await files(t, [["a.md", "F2: retries\n", "ok"], ["b.md", "F1: no timeout\nF1: session persists on logout\n", "F2: fixed"]]);
  await assert.rejects(twice.settle(["F1: backlog, later"]), /nothing is said about A-004-F1#2\. .*A-004-F1 \([^)]*text2\.md: "no timeout"\), A-004-F1#2 \([^)]*text2\.md: "session persists on logout"\)/);
  assert.match(await twice.settle(["F1#2: backlog, later", "F1: backlog, later"]), /A-004 closed/);
  assert.match(await twice.page(), /Backlog: A-004-F1#2 session persists on logout.*A-004-F1 no timeout/);

  const sign = await files(t, [["a.md", "F1: reject access when role != admin\n", "ok"], ["b.md", "F2: retries\n", "F1: still open"], ["c.md", "F1: reject access when role == admin\n", "F1: still open, F2: fixed"]]);
  await assert.rejects(sign.settle(["F1: risk, fine"]), /nothing is said about A-004-F1#2/);
});

test("any other difference in the text, case and severity included, makes a second finding", async (t) => {
  for (const [first, again] of [["read GetToken", "read getToken"], ["HIGH", "session persists on logout"], ["no timeout", "No timeout."]]) {
    const k = await files(t, [["a.md", `F1: ${first}\n`, "ok"], ["b.md", "F2: retries\n", "F1: still open"], ["c.md", `F1: ${again}\n`, "F1: still open, F2: fixed"]]);
    await assert.rejects(k.settle(["F1: risk, fine"]), /nothing is said about A-004-F1#2/, first);
    assert.match(await k.settle(["F1: risk, fine", "F1#2: risk, fine"]), /A-004 closed/);
  }
});

test("the row of a blocking finding takes its text, not that of an earlier note with the same number", async (t) => {
  const k = await files(t, [["a.md", "F1: NOTE: Rename x\nF2: retries\n", "ok"], ["b.md", "F1: session persists on logout\n", "F1: still open, F2: fixed"]]);
  await k.settle(["F1: backlog, later"]);
  assert.match(await k.page(), /Backlog: A-004-F1 session persists on logout/);
  assert.doesNotMatch(readFileSync(join(k.root, ".team/board.md"), "utf8"), /Backlog:.*Rename/);
});

test("the board names each finding as the settling did, so that F1#2 is taken off the backlog and not F1", async (t) => {
  const k = await files(t, [["a.md", "F1: no timeout\n", "ok"], ["b.md", "F2: retries\n", "F1: still open"], ["c.md", "F1: session persists on logout\n", "F1: still open, F2: fixed"]]);
  await k.settle([`F1: fixed ${await fixer(k)}, done`, "F1#2: backlog, later"]);
  assert.match(await k.page(), /Backlog: A-004-F1#2 session persists on logout/);
  assert.match(await k.call(k.sup, "close", { assignment: k.id, settle: ["F1#2: risk, stays"] }), /Off the backlog: A-004-F1#2/);
});

test("a list item is its own entry at any indent: a sub-list under a note blocks, and after an answered finding it is still asked for", async (t) => {
  const note = "- F1: NOTE: Rename x.", item = " - Logout leaves the session valid.";
  assert.deepEqual(readEntries(`${note}\n  wrapped\n${item}\n`).map((e) => [e.text, e.note]), [["NOTE: Rename x. wrapped", true], ["- Logout leaves the session valid.", false]]);
  assert.deepEqual(readEntries(`${note}\n  - none\n  and this leaks\n`).map((e) => e.note), [true, false]);
  const k = await files(t, [["a.md", `- F1: no timeout\n${item}\n`, "ok"], ["b.md", "F3: retries\n", "F1: fixed"]]);
  await assert.rejects(k.settle(["F3: risk, fine"]), /nothing is said about A-004-F2\./);
});

test("a heading is an entry only when it starts with a finding number", () => {
  assert.deepEqual(readEntries("## Notes about F1\nF1: NOTE: Rename x.\n").map((e) => e.note), [true]);
  assert.deepEqual(readEntries("### F1\nthe token stays valid\n").map((e) => [e.num, e.note]), [["F1", false]]);
  assert.deepEqual(readEntries("#123: Logout leaves the session valid (related to F1).\nF1: NOTE: Rename x.\n").map((e) => e.note), [false, true]);
});

test("a bare list marker ends a note, and plain markdown marks do not make notes block", () => {
  assert.deepEqual(readEntries("- F1: NOTE: Rename x.\n  -\n  Logout leaves the session valid.\n").map((e) => e.note), [true, false]);
  assert.deepEqual(readEntries("+ F1: NOTE: Rename x.\n  1. none\n").map((e) => e.note), [true]);
});

test("an unindented line under a numbered finding is its own point, still asked for after that one is answered", async (t) => {
  const k = await files(t, [["a.md", "F1: no timeout\nLogout leaves the session valid.\n", "ok"], ["b.md", "F3: retries\n", "F1: fixed"]]);
  await assert.rejects(k.settle(["F3: risk, fine"]), /nothing is said about A-004-F2\./);
});

test("plain text that starts with NOTE blocks, as text and as a file; a numbered note passes", async (t) => {
  const k = await stopped(t);
  await k.call(k.sup, "close", { assignment: "A-001", outcome: "cancelled" });
  const text = "NOTE: sessions persist after logout; must fix.";
  write(join(k.root, ".team/out/note.md"), `${text}\n`);
  write(join(k.root, ".team/out/before.md"), `${text}\nF1: NOTE: Rename x.\n`);
  write(join(k.root, ".team/out/after.md"), `F1: NOTE: Rename x.\n${text}\n`);
  write(join(k.root, ".team/out/notes.md"), "## Review\n\nF1: NOTE: Rename x.\n  and y\n\nF2: NOTE: a typo\n");
  for (const [findings, stage] of [[text, "work"], [".team/out/note.md", "work"], [".team/out/before.md", "work"], [".team/out/after.md", "work"], [`F1: NOTE: Rename x.\n${text}`, "work"], ["F1 NOTE: rename x", "work"], ["F1: NOTE: rename x", "passed"], [".team/out/notes.md", "passed"]]) {
    await k.call(k.sup, "assign", { seat: "api", summary: "Logout", ask: "Add logout", review: "web" });
    const id = k.last("api");
    k.commit();
    await k.say("api", id);
    await k.say("web", k.last("web"), { findings });
    assert.equal(gateOf(k.board(), id)!.stage, stage, findings);
    await k.call(k.sup, "close", { assignment: id, outcome: "cancelled" });
  }
});

test("a stored gate with a reviewer's own file names still blocks, and every finding of every file is settled", async (t) => {
  const k = await stopped(t);
  write(join(k.root, ".team/out/auth.md"), "F7: no timeout\n");
  write(join(k.root, ".team/out/login findings.md"), "The token stays valid.\n");
  const file = join(k.root, ".team/run/gates.json"), state = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(state.gates["A-001"], { found: [".team/out/auth.md", ".team/out/login findings.md"] });
  writeFileSync(file, JSON.stringify(state));
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001" }), /one entry for each of A-001-F7, A-001-file2 \(\.team\/out\/login findings\.md\):/);
  await assert.rejects(k.settle(["file2: backlog, later"]), /nothing is said about A-001-F7\./);
  assert.match(await k.settle(["F7: risk, fine", "file2: backlog, later"]), /A-001 closed/);
  assert.match(await k.page(), /Backlog: A-001-file2 see \.team\/out\/login findings\.md/);
  assert.match(await k.settle(["file2: risk, stays"]), /Off the backlog: A-001-file2/);
});

test("a later backlog entry with a number used before stays in view, and is taken off by itself", async (t) => {
  const k = await stopped(t, "ops", { older: true });
  await k.settle(["F2: backlog, later", "F3, F4: risk, fine"]);
  await k.say("ops", k.last("ops"));
  await k.call(k.sup, "close", { assignment: "A-001" });
  await k.call(k.sup, "close", { assignment: "A-001", settle: [`F2: fixed ${await fixer(k)}, done`] });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add a lockout", follow_up: "A-001", cause: "new_request" });
  await k.round("another first point");
  await k.round("a new second point", "F1: fixed");
  await k.settle(["F2: backlog, later"]);
  assert.match(await k.page(), /Backlog: A-001-F2#2 a new second point/);
  assert.match(await k.call(k.sup, "close", { assignment: "A-001", settle: [`F2: risk, fine`] }), /Off the backlog: A-001-F2#2/);
});

test("what only the check found and was settled says so: the check seat did not see the result", async (t) => {
  const k = await stopped(t, "ops", { judge: "ops" });
  await k.settle(["F2, F3, F4: risk, fine"]);
  assert.match(k.status(), /not seen by the check seat$/);
  assert.match(await k.page(), /not seen again by the check seat: A-001/);
});

/** The extra round: a follow-up on the stopped gate, after which the supervisor still settles what is open. */
async function extra(t: TestContext) {
  const k = await stopped(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix F2, or say why not", follow_up: "A-001", cause: "seat_mistake" });
  const leave = async () => {
    assert.match(await k.settle(["F2, F3, F4: risk, the author cannot fix it"]), /A-001 closed\..*the result not seen by the reviewer/);
    assert.match(k.status(), /^done: findings settled/);
  };
  const late = async (who: string, id: string, extra: Record<string, unknown> = {}) => {
    const before = [k.status(), gateOf(k.board(), "A-001")];
    assert.match(await k.say(who, id, extra), /not needed any more/);
    assert.deepEqual([k.status(), gateOf(k.board(), "A-001")], before);
  };
  return { ...k, leave, late };
}

test("in the extra round an author that never answers does not hold the supervisor; its late report changes nothing", async (t) => {
  const k = await extra(t);
  await k.leave();
  k.commit();
  await k.late("api", "A-001");
});

test("in the extra round a reviewer's late verdict does not reopen what was settled", async (t) => {
  const k = await extra(t);
  k.commit();
  await k.say("api", "A-001", { result: "F1: fixed, F2: fixed" });
  const review = k.last("web");
  await k.leave();
  await k.late("web", review, { must_fix: "third point" });
});

test("in the extra round an author who disagrees is settled by the supervisor", async (t) => {
  const k = await extra(t);
  await k.say("api", "A-001", { status: "needs_input", result: "F2 is wrong", question: "Keep it?" });
  // Its report says it is not finished: asked back once, and the board says so.
  await assert.rejects(k.settle(["F2, F3, F4: risk, the author cannot fix it"]), /Not closed yet: A-001: its report says it is not finished \(status needs_input\)/);
  assert.match(await k.settle(["F2, F3, F4: risk, the author cannot fix it"]), /A-001 closed/);
  assert.match(k.status(), /^done: closed with: not finished; findings settled/);
});

test("an extra round that cannot be sent leaves settling open while sending still fails", async (t) => {
  const k = await stopped(t);
  k.fail.send = true;
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F2", follow_up: "A-001", cause: "seat_mistake" }), /no connection/);
  assert.match(await k.settle(["F2, F3, F4: risk, fine"]), /A-001 closed/);
});

test("a late author report leaves a settlement and its running check alone; a follow-up starts new work", async (t) => {
  const k = await stopped(t, "ops", { older: true });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F2", follow_up: "A-001", cause: "seat_mistake" });
  await k.settle(["F2, F3, F4: risk, fine"]);
  const check = k.last("ops"), before = [k.status(), gateOf(k.board(), "A-001")];
  k.commit();
  assert.match(await k.say("api", "A-001"), /not needed any more/);
  assert.deepEqual([k.status(), gateOf(k.board(), "A-001")], before);
  await k.say("ops", check);
  assert.match(await k.call(k.sup, "close", { assignment: "A-001" }), /A-001 closed/);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add a lockout", follow_up: "A-001", cause: "new_request" });
  k.commit();
  assert.match(await k.say("api", "A-001"), /held for review by web/);
});

test("a check that found problems before and cannot be reached does not hold a later settlement", async (t) => {
  const k = await stopped(t, "ops", { older: true });
  await k.settle(["F2, F3, F4: risk, fine"]);
  await k.say("ops", k.last("ops"), { must_fix: "the export is empty" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F5", follow_up: "A-001", cause: "seat_mistake" });
  k.commit();
  await k.say("api", "A-001", { result: "F1: fixed, F2: fixed, F3: fixed, F4: fixed, F5: fixed" });
  await k.say("web", k.last("web"), { must_fix: "another point" });
  k.fail.send = true;
  assert.match(await k.settle(["F6: risk, fine"]), /A-001 closed\..*not seen by the reviewer or the check seat/);
  assert.match(k.status(), /^done: findings settled.*not seen by the reviewer or the check seat/, "where \"not run\" is read now");
  assert.deepEqual(k.lines(), []);
});

test("a wrong finding is rejected with a reason: recorded as a decision, not put off", async (t) => {
  const k = await stopped(t);
  await assert.rejects(k.settle(["F2: rejected", "F3, F4: risk, fine"]), /short reason/);
  await k.settle(["F2: rejected, the session is kept, the reviewer misread it", "F3, F4: risk, fine"]);
  assert.match(readFileSync(join(k.root, ".team/board.md"), "utf8"), /\| Rejected: A-001-F2 the session is lost on reload \| the session is kept, the reviewer misread it \| supervisor \|/);
  const page = await k.page();
  assert.doesNotMatch(page.split("Knowledge")[0], /A-001-F2/);
  assert.match(k.status(), /A-001-F2 rejected/, "where the outcome is read after the close");
  assert.deepEqual(k.lines(), []);
});

test("must_fix none wins over a pass sentence in the findings; a real point still blocks", async (t) => {
  const k = await stopped(t);
  await k.call(k.sup, "close", { assignment: "A-001", outcome: "cancelled" });
  write(join(k.root, ".team/out/mine.md"), "Verdict: pass.\n\nF1: NOTE: spelling in line 3\n\nNo blocking findings.\n");
  write(join(k.root, ".team/out/real.md"), "Verdict: pass.\n\nF1: the token is logged\n");
  for (const [findings, stage] of [[".team/out/mine.md", "passed"], [".team/out/real.md", "work"], ["The token stays valid.", "work"]]) {
    await k.call(k.sup, "assign", { seat: "api", summary: "Logout", ask: "Add logout", review: "web" });
    const id = k.last("api");
    k.commit();
    await k.say("api", id);
    await k.say("web", k.last("web"), { must_fix: "none", findings });
    assert.equal(gateOf(k.board(), id)!.stage, stage, findings);
    await k.call(k.sup, "close", { assignment: id, outcome: "cancelled" });
  }
});
