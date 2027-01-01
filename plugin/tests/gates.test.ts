// Review and check gates, replaced messages, the cheap look for a newer message.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { readMessage, type Note } from "../client/messages.ts";
import { startupFlush } from "../server/watch.ts";
import { identityOf } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { answerSkip, ASK_LIMIT, blocking, evidenced, flushAll, gateOf, gateView, mustPoints, notFixed, stalled, subOf, untold } from "../server/gates.ts";
import { onlyDocs, reflogEnv } from "../server/git.ts";
import { createTeam } from "../server/team.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

const git = (root: string, member: string | null, ...args: string[]) =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, GIT_REFLOG_ACTION: undefined, ...(member ? reflogEnv(member) : {}) } });
let n = 0;
const commit = (root: string, member: string, path: string) => { write(join(root, path), `${n++}`); git(root, member, "add", path); git(root, member, "commit", "-q", "-m", `change ${path} ${n}`); return git(root, null, "rev-parse", "--short", "HEAD").stdout.toString().trim(); };

/** A team of api (author), web (reviewer) and ops (check), with a first commit. */
async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s",
    seats: ["api", "web", "ops"].map((name) => ({ name, owns: [`${name}/**`], model: "copilot/m" })) });
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  const hand = { paseo: x.paseo, reported: x.approvals.reported, compactor: x.compactor };
  const toSup = () => x.sent.filter((s) => s.to === "supervisor");
  // Points given as text are sent as shown ones; `raw` sends them as they are.
  const seen = (m: unknown) => { const p = typeof m === "string" ? mustPoints(m) : []; return p.length ? p.map((x) => ({ point: x.text, shown: "seen" })) : m; };
  const raw = (who: string, id: string, extra: object = {}) => x.call(x.seat(who), "report", { assignment: id, status: "done", result: `${who} says ok`, nothing_learned: "routine", must_fix: "none", ...extra });
  const say = (who: string, id: string, extra: object = {}) => raw(who, id, "must_fix" in extra ? { ...extra, must_fix: seen(extra.must_fix) } : extra);
  const out = (name: string) => { mkdirSync(join(x.root, ".team/out"), { recursive: true }); writeFileSync(join(x.root, ".team/out", name), "SECRET FINDING TEXT"); return `.team/out/${name}`; };
  return { ...x, sup, board, hand, toSup, say, raw, out };
}
const gated = async (k: Awaited<ReturnType<typeof team>>) => { await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web", check: "ops" }); return "A-001"; };

test("a follow-up that never went out leaves the pass that was there", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  await k.say("ops", "A-003");
  k.fail.send = true;
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", follow_up: id, summary: "more", ask: "One more thing" }), /was not sent[\s\S]*The pass it had still holds/);
  k.fail.send = false;
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" }), /A-001 closed/);
});

test("review and check run side by side on the same commit, and the supervisor gets one message at the end", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  assert.match(k.sent.find((s) => s.to === "api")!.text, /Then reviewed by web and checked by ops: report done holds until then\.\nReply:/);
  const c1 = commit(k.root, "api", "api/login.ts");
  const before = k.toSup().length;
  assert.match(await k.say("api", id), /held for review by web and check by ops at /);
  const review = k.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(review, new RegExp(`\\[type: review\\] \\[assignment: A-002 r1\\] \\[depth: quick\\] \\[capsule → web\\]\\nAsk: Review commit ${c1} by api for A-001`));
  assert.match(review, /must_fix .*notes/);
  const check = k.sent.filter((s) => s.to === "ops").at(-1)!.text;
  assert.equal(k.board().rows().find((r) => r.id === id)!.status, "in review");
  assert.match(await k.say("web", "A-002"), /The check is still running/);
  assert.match(check, new RegExp(`Check, by running what can show it works, commit ${c1} by api for A-001`));
  assert.equal(k.board().rows().find((r) => r.id === id)!.status, "in check");
  assert.equal(k.toSup().length, before, "nothing for the supervisor while it runs");
  await k.say("ops", "A-003");
  assert.equal(k.toSup().length, before + 1, "one message");
  const end = k.toSup().at(-1)!.text;
  assert.match(end, /^\[assignment: A-001 r1\] \[api → supervisor\] status: done[\s\S]*\nGate passed on .+: review and check\./);
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" }), /A-001 closed/);
});

test("a close is refused until the gate passed, and the supervisor cannot skip it; only the user can", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/login.ts");
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }).then(() => assert.fail("closed"), (e: Error) => assert.match(e.message, /Not closed: A-001 is not reported yet: it needs review by web and check by ops\. Only the user can skip it/));
  await k.say("api", id);
  const asked = await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "web is gone" });
  assert.match(asked, /not closed[\s\S]*The user was asked/);
  assert.equal(k.notes.at(-1).title, "Skip the review of A-001?");
  assert.equal(k.board().rows().find((r) => r.id === id)!.status, "in review", "asking changes nothing");
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "please" }), /not closed/, "asking again is not an answer");
  await answerSkip(k.hand, k.board(), id, true, gateOf(k.board(), id)!.ask!.id);
  const decision = readFileSync(join(k.root, ".team/board.md"), "utf8").split("\n").find((l) => l.includes("Skipped: review by web and check by ops of A-001"))!;
  assert.match(decision, /\| please \| user \|$/, "who and why are on the board");
  assert.match(decision, /^\| \d{4}-\d\d-\d\d \|/, "and when");
  assert.match(k.toSup().at(-1)!.text, /The user skipped the review by web and check by ops\.$/, "the held report reaches the supervisor");
});

test("commits after the report do not cancel the review or block close; only a new report restarts; the release names them", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const c1 = commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const c2 = commit(k.root, "api", "api/b.ts");
  assert.match(await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "F1 one\n") }), /Recorded/, "findings kept, not voided");
  assert.match(await k.say("ops", "A-003"), /Findings sent to api/);
  assert.deepEqual(gateOf(k.board(), id)!.found, [".team/out/A-001-review-web-text1.md"]);
  const c3 = commit(k.root, "api", "api/c.ts");
  await k.say("api", id, { result: "F1: fixed" });
  assert.match(k.sent.filter((s) => s.to === "web").at(-1)!.text, new RegExp(`commits ${c1}, ${c2}, ${c3} \\(newest ${c3}\\)`));
  await k.say("web", "A-004");
  await k.say("ops", "A-005");
  const c4 = commit(k.root, "api", "api/d.ts");
  assert.match(k.toSup().at(-1)!.text, /Gate passed on /);
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), new RegExp(`closed\\. .*Not reviewed: later commits ${c4}`));
  assert.equal(gateOf(k.board(), id)!.stage, "passed", "not restarted by the commit");
});

test("a commit between the review and the pass is named as not reviewed in the release", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const c1 = commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  const c2 = commit(k.root, "api", "api/b.ts");
  assert.match(await k.say("ops", "A-003"), /Passed/);
  assert.equal(gateOf(k.board(), id)!.commit, c1);
  assert.match(k.toSup().at(-1)!.text, new RegExp(`Not reviewed: later commits ${c2}\\.`));
});

test("reviewer and check get all commits of the author for the assignment, none of other seats", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const c1 = commit(k.root, "api", "api/a.ts");
  const other = commit(k.root, "web", "web/x.ts");
  const c2 = commit(k.root, "api", "api/b.ts");
  await k.say("api", id);
  const review = k.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(review, new RegExp(`commits ${c1}, ${c2} \\(newest ${c2}\\) by api`));
  assert.equal(review.includes(other), false);
  await k.say("web", "A-002");
  const check = k.sent.filter((s) => s.to === "ops").at(-1)!.text;
  assert.match(check, new RegExp(`commits ${c1}, ${c2} \\(newest ${c2}\\) by api`));
  assert.equal(check.includes(other), false);
});

test("an author without a commit of its own is accepted; the reviewer gets the report and the files it names, no other commit as the author's", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const other = commit(k.root, "web", "web/x.ts");
  assert.match(await k.say("api", id, { sources: ["docs/notes.md:1"] }), /held for review by web and check by ops/);
  const review = k.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(review, /there is nothing to diff; read its report \.team\/out\/[^\s;]+ and the files it names/);
  const head = git(k.root, null, "rev-parse", "--short", "HEAD").stdout.toString().trim();
  assert.ok(!review.includes(other) && !review.includes(head) && !/commits? [0-9a-f]{7}/.test(review), "no commit is presented as the author's");
  await k.say("web", "A-002");
  const check = k.sent.filter((s) => s.to === "ops").at(-1)!.text;
  assert.match(check, /there is nothing to diff/);
  assert.ok(!check.includes(other));
  await k.say("ops", "A-003");
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /A-001 closed/);
});

test("a gate without a commit speaks of the work and the report, never of a commit, from the first report to the pass", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const from = k.sent.length, told: string[] = [];
  const say = async (...a: Parameters<typeof k.say>) => { told.push(await k.say(...a)); };
  await say("api", id);
  assert.equal(gateView(k.board()).lines[0].commit, "", "the Team view names none");
  await say("web", "A-002", { findings: k.out("A-001-review-web-r1.md") });
  await say("ops", "A-003");
  const back = k.sent.filter((s) => s.to === "api").at(-1)!.text;
  assert.match(back, /\nAsk: The review of your report found problems: read \.team\/out\/A-001-review-web-text1\.md\. Fix what is right, and report again;/);
  const card = readMessage(back)![0] as Note;
  assert.match(card.title, /Review found problems in A-001/);
  assert.deepEqual(card.lines, ["Findings: .team/out/A-001-review-web-text1.md"]);
  await say("api", id, { result: "F1: fixed" });
  await say("web", "A-004");
  await say("ops", "A-005");
  const end = k.toSup().at(-1)!.text;
  assert.match(end, /\nGate passed: review and check\./);
  for (const text of [...k.sent.slice(from).map((s) => s.text), ...told]) {
    const said = text.replace(/^You are the [\s\S]*?\n\n---\n\n/, "").replace(/^base: .* · commits: none · /m, ""); // not the role; not the report's own count of the seat's commits
    assert.doesNotMatch(said, /commit|\b(?:on|at|of) none\b/i);
  }
});

test("on a repository with no commit yet, the author's first commit is presented, not read as no commit", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s",
    seats: ["api", "web", "ops"].map((name) => ({ name, owns: [`${name}/**`], model: "copilot/m" })) });
  git(x.root, null, "init", "-q");
  assert.equal(git(x.root, null, "rev-parse", "--verify", "--quiet", "HEAD").status !== 0, true, "no HEAD");
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web", check: "ops" });
  const c1 = commit(x.root, "api", "api/a.ts");
  const other = commit(x.root, "web", "web/x.ts");
  assert.match(await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "ok", nothing_learned: "routine" }), /held for review/);
  const review = x.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(review, new RegExp(`commit ${c1} by api`));
  assert.ok(!review.includes(other) && !review.includes("no commit of its own"));
  await x.call(x.seat("web"), "report", { assignment: "A-002", status: "done", result: "ok", nothing_learned: "routine", must_fix: "none" });
  const check = x.sent.filter((s) => s.to === "ops").at(-1)!.text;
  assert.match(check, new RegExp(`commit ${c1} by api`));
  assert.ok(!check.includes(other));
  await x.call(x.seat("ops"), "report", { assignment: "A-003", status: "done", result: "ok", nothing_learned: "routine", must_fix: "none" });
  assert.match(await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "x" }), /A-001 closed/);
});

test("the reviewer gets the whole ask and the acceptance checks, up to a stated bound", async (t) => {
  const k = await team(t);
  const ask = `Add login. ${"Detail. ".repeat(150)}END-OF-ASK`;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask, acceptance: ["password is hashed", "tests pass: LAST-CHECK"], review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001", { checks: "npm test: 2 passed" });
  const review = k.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.ok(ask.length > 1000 && review.includes("END-OF-ASK") && review.includes("LAST-CHECK"));
  assert.ok(gateOf(k.board(), "A-001")!.what.length <= ASK_LIMIT);
  const huge = "x".repeat(ASK_LIMIT * 2);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: huge, follow_up: "A-001", cause: "new_request", review: "web" });
  assert.match(gateOf(k.board(), "A-001")!.what, /cut at 4000 characters/);
  assert.ok(gateOf(k.board(), "A-001")!.what.length < ASK_LIMIT + 100);
});

test("findings go to .team/out and only the path is passed on; two rounds tell the supervisor once", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const before = k.toSup().length;
  await k.say("web", "A-002", { findings: k.out("A-001-review-web-r1.md") });
  await k.say("ops", "A-003");
  const back = k.sent.filter((s) => s.to === "api").at(-1)!.text;
  assert.match(back, /^\[type: task\] \[assignment: A-001 r2\] \[depth: quick\] \[capsule → api\]\nAsk: The review of commit .+ found problems: read \.team\/out\/A-001-review-web-text1\.md\./);
  assert.equal(back.includes("SECRET FINDING TEXT"), false, "the path, not the findings");
  assert.equal(k.board().rows().find((r) => r.id === id)!.status, "open");
  assert.equal(k.toSup().length, before, "no message to the supervisor for one round");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "F1: fixed everything" });
  await k.say("web", "A-004", { findings: k.out("A-001-review-web-r2.md") });
  await k.say("ops", "A-005");
  assert.equal(k.toSup().length, before + 1);
  assert.match(k.toSup().at(-1)!.text, /^\[notice: A-001\] \[capsule → supervisor\] A-001 still has blocking findings after two rounds/);
});

test("a reviewer's question goes on to the supervisor; a seat has no tool to assign or to skip", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const before = k.toSup().length;
  await k.call(k.seat("web"), "report", { assignment: "A-002", status: "needs_input", result: "scope unclear", question: "Is login in scope?", nothing_learned: "x" });
  assert.equal(k.toSup().length, before + 1);
  assert.match(k.toSup().at(-1)!.text, /status: needs_input/);
  const { teamTools } = await import("../server/tools.ts");
  assert.deepEqual(teamTools(k.approvals, k.compactor).seat.map((x) => x.name), ["report", "lookup", "ask"]);
});

test("a gate cannot be made of the author, an unknown seat, or dropped by a follow-up; a follow-up starts it over", async (t) => {
  const k = await team(t);
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "x", ask: "x", review: "api" }), /cannot be done by the author/);
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "x", ask: "x", check: "nobody" }), /no member 'nobody'/);
  assert.equal(k.board().rows().length, 0, "nothing was assigned");
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.call(k.sup, "assign", { seat: "api", summary: "more", ask: "also x", follow_up: id, cause: "new_request" });
  assert.equal(gateOf(k.board(), id)!.stage, "work", "what was in review is outdated");
  assert.match(k.board().rows().find((r) => r.id === "A-002")!.status, /^cancelled: superseded/);
  const toSup = k.toSup().length;
  assert.match(await k.say("web", "A-002"), /not needed any more/);
  assert.equal(k.toSup().length, toSup, "an outdated review is not passed on");
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /not reported yet/);
});

test("no waiting cycle: two seats review each other's work, and a stalled step is named once after the time limit", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a", review: "web" });
  await k.call(k.sup, "assign", { seat: "web", summary: "B", ask: "b", review: "api" });
  commit(k.root, "api", "api/a.ts");
  commit(k.root, "web", "web/b.ts");
  await k.say("api", "A-001");
  await k.say("web", "A-002");
  // each holds a review of the other's work; nobody waits inside a turn
  await k.say("web", "A-003");
  await k.say("api", "A-004");
  assert.equal(gateOf(k.board(), "A-001")!.stage, "passed");
  assert.equal(gateOf(k.board(), "A-002")!.stage, "passed");
  // a review that nobody answers
  await k.call(k.sup, "assign", { seat: "ops", summary: "C", ask: "c", review: "web" });
  commit(k.root, "ops", "ops/c.ts");
  await k.say("ops", "A-005");
  const board = k.board();
  assert.deepEqual(stalled(board, Date.now() + 10 * 60_000, 30 * 60_000), []);
  const found = stalled(board, Date.now() + 31 * 60_000, 30 * 60_000);
  assert.equal(found.length, 1);
  assert.match(found[0].text, /A-005 has waited 3\d minutes for web \(review\)/);
  assert.deepEqual(stalled(board, Date.now() + 90 * 60_000, 30 * 60_000), [], "once");
});

test("a stalled step whose member waits for the user says so, and does not advise a follow-up to it", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001");
  const [notice] = stalled(k.board(), Date.now() + 31 * 60_000, 30 * 60_000, (seat) => (seat === "web" ? "since 13:05: wants to run git push" : undefined));
  assert.match(notice.text, /web \(review\) without a result\. web waits for the user's approval since 13:05: wants to run git push\. Give other work to others; do not interrupt/);
  assert.doesNotMatch(notice.text, /follow_up/);
});

test("the watch tells the supervisor about a stalled gate", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001");
  const file = join(k.root, ".team/run/gates.json"), state = JSON.parse(readFileSync(file, "utf8"));
  state.gates["A-001"].at = Date.now() - 31 * 60_000;
  writeFileSync(file, JSON.stringify(state));
  k.watch.add(k.root);
  k.watch.turnStarted(k.seat("api").id, k.seat("api").metadata[IDENTITY]); // the team was in a turn lately
  const before = k.toSup().length;
  await k.watch.look();
  await k.watch.look();
  assert.equal(k.toSup().length, before + 1);
  assert.match(k.toSup().at(-1)!.text, /^\[notice: A-001\] \[capsule → supervisor\] A-001 has waited 3\d minutes for web/);
});

test("a follow-up never removes a request the seat has not read: it gets all, in order", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "one" });
  const api = k.seat("api");
  api.status = "running";
  for (const word of ["two", "three", "four"]) await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: word, follow_up: "A-001", cause: "new_request" });
  assert.equal(k.sent.filter((s) => s.to === "api" && s.how === "queue").length, 3, "each was sent");
  assert.deepEqual(api.queue.map((q: { text: string }) => /assignment: A-001 (r\d)/.exec(q.text)![1]), ["r2", "r3", "r4"], "none withdrawn, in order");
  await k.call(k.sup, "assign", { seat: "api", summary: "B", ask: "other" });
  assert.equal(api.queue.length, 4);
});

test("lookup tells a seat that a newer message waits, and costs nothing when none does", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "one" });
  const api = k.seat("api");
  const plain = await k.call(api, "lookup", {});
  assert.doesNotMatch(plain, /newer message/);
  api.status = "running";
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "two", follow_up: "A-001", cause: "new_request" });
  const waiting = await k.call(api, "lookup", {});
  assert.equal(waiting, `${plain}\n\nA newer message for you is waiting: end your turn to read it before a long run.`);
  api.queue = [];
  assert.doesNotMatch(await k.call(api, "lookup", {}), /newer message/);
});

test("without gates a report goes straight to the supervisor, and a damaged gates file blocks nothing", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "one" });
  assert.equal(existsSync(join(k.root, ".team/run/gates.json")), false);
  const before = k.toSup().length;
  await k.say("api", "A-001");
  assert.equal(k.toSup().length, before + 1, "the report goes straight to the supervisor");
  assert.match(await k.call(k.sup, "close", { assignment: "A-001", outcome: "done", note: "ok", skip: "not needed" }), /A-001 closed/);
  writeFileSync(join(k.root, ".team/run/gates.json"), "{not json");
  await k.call(k.sup, "assign", { seat: "api", summary: "B", ask: "two" });
  await k.say("api", "A-002");
  assert.match(await k.call(k.sup, "close", { assignment: "A-002", outcome: "done", note: "ok" }), /A-002 closed/, "a damaged gates file blocks nothing");
});

const findingsFile = (k: Awaited<ReturnType<typeof team>>, name: string, body: string) => { mkdirSync(join(k.root, ".team/out"), { recursive: true }); writeFileSync(join(k.root, ".team/out", name), body); return `.team/out/${name}`; };
const toSeat = (k: Awaited<ReturnType<typeof team>>, seat: string) => k.sent.filter((s) => s.to === seat);

test("two authors report at the same time and both reviews are recorded", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a", review: "web" });
  await k.call(k.sup, "assign", { seat: "web", summary: "B", ask: "b", review: "api" });
  commit(k.root, "api", "api/a.ts");
  commit(k.root, "web", "web/b.ts");
  await Promise.all([k.say("api", "A-001"), k.say("web", "A-002")]);
  const board = k.board();
  for (const id of ["A-001", "A-002"]) {
    const g = gateOf(board, id)!;
    assert.equal(g.stage, "review", id);
    assert.ok(g.cur && subOf(board, g.cur), `${id} keeps its review row`);
  }
  const [r1, r2] = [gateOf(board, "A-001")!.cur!, gateOf(board, "A-002")!.cur!];
  await Promise.all([k.say("web", r1), k.say("api", r2)]);
  assert.equal(gateOf(k.board(), "A-001")!.stage, "passed");
  assert.equal(gateOf(k.board(), "A-002")!.stage, "passed");
});

test("a review that waits is taken back when it is outdated, from Paseo's queue and the compaction's", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  k.seat("api").status = "idle";
  commit(k.root, "api", "api/first.ts");
  await k.say("api", id); // starts the review by web and the check by ops
  k.seat("web").status = "running";
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id); // a new review queues for web; the first is outdated
  const web = k.seat("web");
  assert.ok(web.queue.some((q: { text: string }) => q.text.includes("[assignment: A-004 ")), "the new review waits");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "New scope", follow_up: id, cause: "new_request" });
  assert.equal(web.queue.length, 0, "the outdated review is withdrawn");
  const sub = "[assignment: A-006 r1]";
  (k.compactor as any).current.set(web.id, { waiting: [`x ${sub} y`, "other"], me: { root: k.root } });
  await k.compactor.drop(k.paseo, web.id, (text: string) => text.includes(sub));
  assert.deepEqual((k.compactor as any).current.get(web.id).waiting, ["other"]);
  (k.compactor as any).current.delete(web.id);
});

test("a failed send of the findings or of the final report is sent again, unchanged, to the right seat", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id, { result: "api result text" });
  const found = k.out("A-001-review-web-r1.md");
  await k.say("web", "A-002", { findings: found });
  k.fail.send = true;
  await assert.rejects(k.say("ops", "A-003"), /no connection/);
  k.fail.send = false;
  const sup = k.toSup().length;
  await k.say("ops", "A-003");
  const back = toSeat(k, "api").filter((s) => s.text.includes("found problems"));
  assert.equal(back.length, 1, "the author got it once");
  assert.ok(back[0].text.includes(".team/out/A-001-review-web-text1.md"), "with the path");
  assert.equal(k.toSup().length, sup, "the retry was not an ordinary report to the supervisor");
  assert.equal(gateOf(k.board(), id)!.pend, undefined);
  // the end of the gate
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "F1: fixed all" });
  await k.say("web", "A-004");
  k.fail.send = true;
  await assert.rejects(k.say("ops", "A-005"), /no connection/);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /no connection/, "close does not pass over an unsent report");
  k.fail.send = false;
  await k.say("ops", "A-005");
  const end = k.toSup().filter((s) => s.text.includes("fixed all"));
  assert.equal(end.length, 1);
  assert.match(end[0].text, /Gate passed on/);
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" }), /closed/);
});

test("a follow-up with a new scope is reviewed against the new ask", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "NEW scope", follow_up: id, cause: "new_request" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const review = toSeat(k, "web").at(-1)!.text;
  assert.match(review, /NEW scope/);
  assert.equal(review.includes("Add login"), false);
});

test("a skip belongs to its revision; a follow-up asks again, also for a request that is still open", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "no reviewer" });
  await answerSkip(k.hand, k.board(), id, true, gateOf(k.board(), id)!.ask!.id);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "other work", follow_up: id, cause: "new_request" });
  commit(k.root, "api", "api/a.ts");
  assert.match(await k.say("api", id), /held for review by web/);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
  // a request that was open when the work changed cannot be approved
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "again" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "third", follow_up: id, cause: "new_request" });
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, ""), /no request|new work|replaced/);
});

test("a gate that cannot be read never lets its assignment close; an assignment without a gate is not held by it", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  writeFileSync(join(k.root, ".team/run/gates.json"), "{not json");
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /cannot be read/);
  await assert.rejects(k.say("api", id), /cannot be read/, "nor does a done report pass as ungated");
  await k.call(k.sup, "assign", { seat: "ops", summary: "Plain", ask: "no gate" });
  assert.match(await k.call(k.sup, "close", { assignment: "A-003", outcome: "done", note: "ok", nothing_learned: "n" }).catch((e: Error) => e.message), /closed|Not closed: .*knowledge/i);
});

test("findings that are not answered come with the next review, and each needs fixed or disputed", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const path = findingsFile(k, "A-001-review-web-r1.md", "A-001-F1 zebra\nA-001-F2 giraffe\n");
  await k.say("web", "A-002", { findings: path });
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "done, A-001-F1 fixed" });
  const review = toSeat(k, "web").at(-1)!.text;
  assert.ok(review.includes(".team/out/A-001-review-web-text1.md"), "the path of the earlier findings");
  assert.equal(review.includes("zebra"), false, "not the findings themselves");
  assert.match(review, /api gave no answer to: A-001-F2\./, "a clear answer in a sentence counts; the other finding has none, and the report still goes through");
  await k.say("web", "A-004");
  await k.say("ops", "A-005");
  assert.equal(gateOf(k.board(), id)!.found, undefined, "answered at the pass");
});

const rowStatus = (k: Awaited<ReturnType<typeof team>>, id: string) => k.board().rows().find((r) => r.id === id)!.status;
/** Holds the first message that contains `part` at the transport until `release()`. */
const hold = (k: Awaited<ReturnType<typeof team>>, part: string) => {
  let release = () => {}, taken = false, reached = () => {};
  const arrived = new Promise<void>((r) => { reached = r; });
  const gate = new Promise<void>((r) => { release = r; });
  k.fail.hold = (text) => { if (taken || !text.includes(part)) return; taken = true; reached(); return gate; };
  return { arrived, release };
};

test("a user skip whose release failed is sent again before close, exactly once", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id, { result: "held report text" });
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "no reviewer" });
  k.fail.send = true;
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, gateOf(k.board(), id)!.ask!.id), /no connection/);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /no connection/, "the report goes first");
  k.fail.send = false;
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" }), /closed/);
  assert.equal(k.toSup().filter((s) => s.text.includes("held report text")).length, 1);
  assert.equal(gateOf(k.board(), id)!.pend, undefined);
});

test("an answer to an old request is rejected even when a newer request exists", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "first" });
  const old = gateOf(k.board(), id)!.ask!.id;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "second", follow_up: id, cause: "new_request" });
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "second" });
  const now = gateOf(k.board(), id)!.ask!.id;
  assert.notEqual(old, now);
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, old), /replaced by a newer/);
  assert.equal(gateOf(k.board(), id)!.skipped, undefined);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
  await answerSkip(k.hand, k.board(), id, true, now);
  assert.ok(gateOf(k.board(), id)!.skipped);
});

test("every finding needs its own 'ID: fixed' or 'ID: disputed' line; a sentence that mentions them does not count", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "A-001-F1 zebra\nA-001-F2 giraffe\n") });
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "A-001-F1: fixed\nA-001-F2: not fixed" });
  assert.match(toSeat(k, "web").at(-1)!.text, /api gave no answer to: A-001-F2\./);
  assert.equal(gateOf(k.board(), id)!.stage, "review");
});

test("findings without numbers get one from Capsule, and a bare 'fixed' does not answer it", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const path = findingsFile(k, "plain.md", "the login is slow\n");
  await k.say("web", "A-002", { findings: path });
  assert.match(readFileSync(join(k.root, gateOf(k.board(), id)!.found![0]), "utf8"), /^A-001-F1: See \.team\/out\/plain\.md: the login is slow\n\n {4}the login is slow$/m);
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "fixed" });
  assert.match(toSeat(k, "web").at(-1)!.text, /api gave no answer to: A-001-F1\./);
});

test("a review still being sent when the work is revised is not current afterwards", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  const h = hold(k, "[assignment: A-002 ");
  const report = k.say("api", id);
  await h.arrived;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request", review: "ops" });
  h.release();
  assert.match(await report, /not needed any more/);
  const g = gateOf(k.board(), id)!;
  assert.equal(g.stage, "work");
  assert.equal(g.cur, undefined);
  assert.equal(subOf(k.board(), "A-002"), undefined);
  assert.match(await k.say("web", "A-002"), /not needed any more/);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
  assert.equal(rowStatus(k, "A-002").startsWith("cancelled"), true);
});

test("a check still being sent beside the review is not made current under a revised gate", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  const h = hold(k, "[assignment: A-003 ");
  const report = k.say("api", id);
  await h.arrived;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request" });
  h.release();
  assert.match(await report, /not needed any more/);
  assert.equal(gateOf(k.board(), id)!.cur, undefined);
  assert.equal(gateOf(k.board(), id)!.stage, "work");
  assert.match(await k.say("web", "A-002"), /not needed any more/);
  assert.match(await k.say("ops", "A-003"), /not needed any more/);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
});

test("a release that was in flight when the work was revised does not close the new revision", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id, { result: "old report text" });
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "why" });
  const request = gateOf(k.board(), id)!.ask!.id;
  const h = hold(k, "old report text");
  const answer = answerSkip(k.hand, k.board(), id, true, request);
  await h.arrived;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request" });
  h.release();
  await answer;
  assert.equal(rowStatus(k, id), "open", "the new revision stays open");
  assert.equal(gateOf(k.board(), id)!.skipped, undefined);
});

test("a pending send that finished after the gate was replaced does not remove the new gate's pending item", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: k.out("A-001-review-web-r1.md") });
  const h = hold(k, "found problems");
  const verdict = k.say("ops", "A-003");
  await h.arrived;
  assert.equal(gateOf(k.board(), id)!.pend?.length, 1);
  const followUp = k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request" }); // its message waits behind the one in flight
  while (gateOf(k.board(), id)!.what !== "new scope") await new Promise((r) => setImmediate(r));
  h.release();
  await Promise.all([verdict, followUp]);
  assert.equal(gateOf(k.board(), id)!.pend, undefined);
  assert.equal(gateOf(k.board(), id)!.stage, "work");
});

test("an author report that waited for the gate lock does not take a newer revision as its own", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "ops" });
  await k.call(k.sup, "assign", { seat: "web", summary: "Page", ask: "Add page", review: "ops" });
  commit(k.root, "api", "api/a.ts");
  commit(k.root, "web", "web/a.ts");
  const h = hold(k, "[assignment: A-003 ");
  const first = k.say("api", "A-001");
  await h.arrived;
  const second = k.say("web", "A-002");
  await new Promise((r) => setTimeout(r, 30));
  await k.call(k.sup, "assign", { seat: "web", summary: "Page", ask: "new scope", follow_up: "A-002", cause: "new_request" });
  h.release();
  await first;
  assert.match(await second, /changed or was ended/);
  assert.equal(gateOf(k.board(), "A-002")!.stage, "work");
  assert.equal(gateOf(k.board(), "A-002")!.cur, undefined);
  assert.equal(toSeat(k, "ops").some((s) => s.text.includes("for A-002")), false, "no review of the old report");
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-002", outcome: "done", note: "x" }), /Not closed/);
  assert.equal(toSup(k).some((s) => s.text.includes("web says ok")), false);
});
const toSup = (k: Awaited<ReturnType<typeof team>>) => k.toSup();

test("cancelling while the review is being sent retires the gate; the send does not reopen it", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  const h = hold(k, "[assignment: A-002 ");
  const report = k.say("api", id);
  await h.arrived;
  await k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "not wanted" });
  assert.equal(gateOf(k.board(), id), undefined);
  h.release();
  assert.match(await report, /not needed any more/);
  assert.match(rowStatus(k, id), /^cancelled: not wanted/);
  assert.equal(gateOf(k.board(), id), undefined);
  assert.equal(subOf(k.board(), "A-002"), undefined);
  assert.match(rowStatus(k, "A-002"), /^cancelled/);
  assert.match(await k.say("web", "A-002"), /not needed any more/);
  assert.equal(k.toSup().some((s) => s.text.includes("Gate passed")), false);
});

test("a cancelled gated assignment stays cancelled: an author report is refused and close(done) is refused", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  const h = hold(k, "[assignment: A-002 ");
  const first = k.say("api", id);
  await h.arrived;
  const told = k.toSup().length;
  await k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "not wanted" });
  assert.match(await k.say("api", id), /not needed any more/);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /was cancelled/);
  h.release();
  await first;
  assert.match(rowStatus(k, id), /^cancelled: not wanted/);
  assert.equal(k.toSup().length, told, "nothing reached the supervisor");
});

test("a close(done) retry that waits in the transport does not overwrite a cancel", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  k.fail.send = true;
  await assert.rejects(k.say("ops", "A-003"), /no connection/);
  k.fail.send = false;
  const h = hold(k, "Gate passed");
  const closing = k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" });
  await h.arrived;
  await k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "changed mind" });
  h.release();
  await assert.rejects(closing, /changed or was cancelled/);
  assert.match(rowStatus(k, id), /^cancelled: changed mind/);
});

test("a follow-up that could not be delivered puts the old gate back, and the review sent for the old scope does not become current", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  const h = hold(k, "[assignment: A-002 ");
  const report = k.say("api", id);
  await h.arrived;
  k.fail.send = true;
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request", review: "ops" }), /no connection/);
  k.fail.send = false;
  assert.equal(gateOf(k.board(), id)!.what, "Add login");
  assert.equal(gateOf(k.board(), id)!.review, "web");
  h.release();
  assert.match(await report, /not needed any more/);
  assert.equal(gateOf(k.board(), id)!.cur, undefined);
  assert.equal(gateOf(k.board(), id)!.stage, "work");
  assert.equal(subOf(k.board(), "A-002"), undefined);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
});

test("a release that went to the supervisor's queue and is outdated is taken back", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  k.sup.status = "running";
  const h = hold(k, "Gate passed");
  const pass = k.say("ops", "A-003");
  await h.arrived;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request" });
  h.release();
  await pass;
  assert.equal(k.sup.queue.some((q: { text: string }) => q.text.includes("Gate passed")), false);
  assert.equal(rowStatus(k, id), "open");
});

test("an author report that waited for the withdrawal of the old review sends nothing to the replacement reviewer", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  commit(k.root, "api", "api/b.ts");
  const web = k.seat("web").id, real = k.paseo.agents.ref;
  let armed = true, reached = () => {}, release = () => {};
  const arrived = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { release = r; });
  (k.paseo.agents as { ref: unknown }).ref = (agent: string) => {
    const ref = real(agent);
    if (agent !== web) return ref;
    const list = ref.queue.list;
    return { ...ref, queue: { ...ref.queue, list: async () => { if (armed) { armed = false; reached(); await wait; } return list(); } } };
  };
  const again = k.say("api", id);
  await arrived;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request", review: "ops" });
  const before = toSeat(k, "ops").length;
  release();
  assert.match(await again, /changed or was ended|not needed/);
  assert.equal(toSeat(k, "ops").length, before, "no review of the old report reached ops");
  assert.equal(gateOf(k.board(), id)!.cur, undefined);
});

test("a release already in the supervisor's queue is withdrawn by a follow-up, without a held transport", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  k.sup.status = "running";
  await k.say("ops", "A-003");
  assert.equal(k.sup.queue.some((q: { text: string }) => q.text.includes("Gate passed")), true, "the release is queued");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(k.sup.queue.some((q: { text: string }) => q.text.includes("Gate passed")), false);
});

test("a cancelled assignment cannot be followed up, gated or not, so a follow-up cannot drop a required review", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  await k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "not wanted" });
  for (const extra of [{ check: "ops" }, {}]) {
    await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "again", follow_up: id, cause: "new_request", ...extra }), /was cancelled/);
  }
  assert.match(rowStatus(k, id), /^cancelled/);
  assert.equal(gateOf(k.board(), id), undefined);
  await k.call(k.sup, "assign", { seat: "api", summary: "Plain", ask: "plain" });
  await k.call(k.sup, "close", { assignment: "A-002", outcome: "cancelled", note: "no" });
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Plain", ask: "again", follow_up: "A-002", cause: "new_request" }), /was cancelled/);
});

test("a failed first gate on ungated work leaves it ungated, and it closes normally afterwards", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Plain", ask: "plain" });
  k.fail.send = true;
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Plain", ask: "more", follow_up: "A-001", cause: "new_request", review: "web" }), /no connection/);
  k.fail.send = false;
  assert.equal(gateOf(k.board(), "A-001"), undefined);
  assert.equal((k.board().local().paseo as { gated?: object }).gated?.["A-001" as never], undefined);
  commit(k.root, "api", "api/a.ts");
  assert.doesNotMatch(await k.say("api", "A-001"), /held for|cannot be read/);
  await k.call(k.sup, "close", { assignment: "A-001", outcome: "done", note: "ok" });
  assert.match(rowStatus(k, "A-001"), /^(done|closed)/);
});

test("a quoted follow-up that overlaps a cancel does not reopen the cancelled assignment, gated or not", async (t) => {
  for (const gate of [true, false]) {
    const k = await team(t);
    const id = gate ? await gated(k) : (await k.call(k.sup, "assign", { seat: "api", summary: "Plain", ask: "plain" }), "A-001");
    const follow = k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "again", follow_up: id, cause: "new_request", user_quote: "Ship it", ...(gate ? { check: "ops" } : {}) });
    const cancel = k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "not wanted" });
    await assert.rejects(follow, /cancelled/);
    await cancel;
    assert.match(rowStatus(k, id), /^cancelled/);
    assert.equal(gateOf(k.board(), id), undefined);
    await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /cancelled/);
  }
});

const queued = (k: { sup: { queue: { text: string }[] } }) => k.sup.queue.filter((q) => q.text.includes("Gate passed")).length;

test("an author re-report and a close after a new commit withdraw the old pass; the new pass still arrives", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  k.sup.status = "running";
  await k.say("ops", "A-003");
  assert.equal(queued(k), 1);
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(queued(k), 0, "the old pass is gone after the author reported again");
  await k.say("web", "A-004");
  await k.say("ops", "A-005");
  assert.equal(queued(k), 1, "the new pass arrived");
  commit(k.root, "api", "api/c.ts");
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" });
  assert.equal(queued(k), 1, "a later commit does not take the pass back");
});

test("damaged release history never withdraws an unrelated message", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  await k.say("ops", "A-003");
  const f = join(k.root, ".team/run/gates.json"), raw = JSON.parse(readFileSync(f, "utf8"));
  raw.rels = { [id]: ["unrelated message to the supervisor"] };
  writeFileSync(f, JSON.stringify(raw));
  k.sup.status = "running";
  k.sup.queue.push({ id: "q-x", text: "unrelated message to the supervisor", state: "queued" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "new scope", follow_up: id, cause: "new_request" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(k.sup.queue.some((q: { text: string }) => q.text.startsWith("unrelated")), true);
});

const lines = (k: Awaited<ReturnType<typeof team>>) => gateView(k.board()).lines.map((l) => `${l.assignment} ${l.kind} ${l.seat} ${l.state}${l.commit ? " @" : ""}`);

test("the Team view gets one line per review and check, and a pending skip request with its id", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  assert.deepEqual(lines(k), ["A-001 review web waiting", "A-001 check ops waiting"]);
  const c1 = commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  assert.deepEqual(lines(k), ["A-001 review web waiting @", "A-001 check ops waiting @"]);
  assert.equal(gateView(k.board()).lines[0].commit, c1);
  await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "A-001-F1 zebra\n") });
  assert.deepEqual(lines(k), ["A-001 review web findings @", "A-001 check ops waiting @"]);
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "A-001-F1: fixed — done" });
  await k.say("web", "A-004");
  assert.deepEqual(lines(k), ["A-001 review web passed @", "A-001 check ops waiting @"]);
  assert.deepEqual(gateView(k.board()).skips, []);
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "ops is gone" });
  const [ask] = gateView(k.board()).skips;
  assert.deepEqual([ask.assignment, ask.request, ask.why, ask.needs], [id, gateOf(k.board(), id)!.ask!.id, "ops is gone", "check by ops"]); // web has passed this work
  await answerSkip(k.hand, k.board(), id, true, ask.request);
  assert.deepEqual(lines(k), ["A-001 review web skipped @", "A-001 check ops skipped @"]);
  assert.deepEqual(gateView(k.board()).skips, []);
});

test("Deny keeps the gate, tells the supervisor once, and a stale or repeated answer is refused (allow too)", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "first" });
  const old = gateOf(k.board(), id)!.ask!.id;
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "second" });
  const now = gateOf(k.board(), id)!.ask!.id;
  const before = k.toSup().length;
  await assert.rejects(answerSkip(k.hand, k.board(), id, false, old), /replaced by a newer/);
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, old), /replaced by a newer/);
  assert.equal(k.toSup().length, before, "a stale answer tells nobody");
  assert.equal(gateOf(k.board(), id)!.ask!.id, now, "and leaves the current request");
  await answerSkip(k.hand, k.board(), id, false, now);
  assert.equal(k.toSup().length, before + 1, "the supervisor is told once");
  assert.match(k.toSup().at(-1)!.text, /^\[notice: A-001\] \[capsule → supervisor\] The user refused to skip the review by web and check by ops of A-001\. It stays required\. Wait for it, or cancel\. Skill act-on-signals: read [^\n]* and follow it\. Then end your turn\.$/);
  assert.deepEqual([gateOf(k.board(), id)!.ask, gateOf(k.board(), id)!.skipped, gateOf(k.board(), id)!.pend], [undefined, undefined, undefined]);
  assert.deepEqual(gateView(k.board()).skips, []);
  await assert.rejects(answerSkip(k.hand, k.board(), id, false, now), /no request/);
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, now), /no request/);
  assert.equal(k.toSup().length, before + 1);
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
});

test("the messages of the gate read as cards in a chat", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const c1 = commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const one = (text: string) => { const p = readMessage(text); assert.ok(p, text.slice(0, 80)); return p.at(-1) as Note; };
  const ask = one(toSeat(k, "web").at(-1)!.text);
  assert.deepEqual([ask.card, ask.title, ask.lines], [true, "Review of A-001 asked of web", [`Commit ${c1} by api`, "Findings: must_fix and notes"]]);
  await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "A-001-F1 zebra\n") });
  await k.say("ops", "A-003");
  const found = one(toSeat(k, "api").at(-1)!.text);
  assert.deepEqual([found.card, found.title, found.tone], [true, "Review found problems in A-001, sent to api", "warning"]);
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "why" });
  await answerSkip(k.hand, k.board(), id, false, gateOf(k.board(), id)!.ask!.id);
  const refused = one(k.toSup().at(-1)!.text);
  assert.deepEqual([refused.card, refused.title], [true, "The user kept the review or check of A-001 required"]);
});

test("a request ends when the gate passes; an old Allow or Deny is refused and close restarts the gate on the new commit", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/x.ts");
  await k.say("api", id);
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "hurry" });
  const req = gateOf(k.board(), id)!.ask!.id;
  await k.say("web", "A-002");
  await k.say("ops", "A-003");
  assert.equal(gateOf(k.board(), id)!.ask, undefined, "retired at the pass");
  assert.deepEqual(gateView(k.board()).skips, []);
  const y = commit(k.root, "api", "api/y.ts");
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, req), /no request/);
  await assert.rejects(answerSkip(k.hand, k.board(), id, false, req), /no request/);
  assert.match(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), new RegExp(`Not reviewed: later commits ${y}`));
});

test("a skip request that the gates file holds on a passed gate is refused and removed", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/x.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  await k.say("ops", "A-003");
  const f = join(k.root, ".team/run/gates.json"), s = JSON.parse(readFileSync(f, "utf8"));
  s.gates[id].ask = { why: "old", at: new Date().toISOString(), rev: 1, id: "abc12345" };
  writeFileSync(f, JSON.stringify(s));
  await assert.rejects(answerSkip(k.hand, k.board(), id, true, "abc12345"), /nothing left to skip/);
  assert.equal(gateOf(k.board(), id)!.ask, undefined);
  assert.equal(gateOf(k.board(), id)!.skipped, undefined);
});

test("the findings line is on the step that reported them (review+check and check-only)", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/x.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  await k.say("ops", "A-003", { findings: findingsFile(k, "A-001-check-ops-r1.md", "A-001-F1 boom\n") });
  assert.deepEqual(lines(k), ["A-001 review web waiting @", "A-001 check ops findings @"]);
  const k2 = await team(t);
  await k2.call(k2.sup, "assign", { seat: "api", summary: "Only", ask: "Add", check: "ops" });
  commit(k2.root, "api", "api/z.ts");
  await k2.say("api", "A-001");
  await k2.say("ops", "A-002", { findings: findingsFile(k2, "A-001-check-ops-r1.md", "A-001-F1 boom\n") });
  assert.deepEqual(lines(k2), ["A-001 check ops findings @"]);
});

/** A review-only gate on api; each round the author commits and reports, the reviewer answers with `body` as findings. */
async function cap(t: TestContext) {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web" });
  let sub = 1, fix = 0;
  const round = async (body: string, answer = "") => {
    commit(k.root, "api", `api/f${fix++}.ts`);
    await k.say("api", "A-001", answer ? { result: answer } : {});
    const name = `A-001-review-web-r${sub}.md`;
    await k.say("web", `A-00${++sub}`, { findings: findingsFile(k, name, body) });
    return `.team/out/A-001-review-web-text${sub - 1}.md`; // Capsule's copy, one per verdict
  };
  const toApi = () => k.sent.filter((s) => s.to === "api").length;
  return { ...k, round, toApi };
}

test("close after a narrow extra round does not ask again about findings an earlier report answered", async (t) => {
  const k = await cap(t);
  await k.round("F1 one\nF2 two\n");
  await k.round("F3 three\n", "F1: fixed");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix F3 only", follow_up: "A-001", cause: "new_request" });
  await k.round("F4 four\n", "F3: fixed");
  const why = await k.call(k.sup, "close", { assignment: "A-001", outcome: "done" }).then(() => "", (e: Error) => e.message);
  assert.match(why, /A-001-F2/);
  assert.match(why, /A-001-F4/);
  assert.doesNotMatch(why, /A-001-F1\b|A-001-F3\b/);
});

test("close on a closed assignment says that it is closed", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login" });
  await k.say("api", "A-001");
  await k.call(k.sup, "close", { assignment: "A-001", outcome: "done", note: "n" });
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001", outcome: "done", note: "n" }), /Not closed again: A-001 is already closed/);
});

test("round cap: blocking findings after round 2 send nothing more to the author; the supervisor gets one message", async (t) => {
  const k = await cap(t);
  await k.round("F1 one\n");
  const api = k.toApi(), sup = k.toSup().length;
  await k.round("F2 two\n", "F1: fixed");
  assert.equal(k.toApi(), api, "nothing more to the author");
  assert.equal(k.toSup().length, sup + 1);
  assert.match(k.toSup().at(-1)!.text, /after two rounds[\s\S]*A-001-review-web-text2\.md[\s\S]*one more round/);
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001", outcome: "done", note: "x" }), /waits for the supervisor's decision/);
  assert.equal(gateOf(k.board(), "A-001")!.stop, "supervisor");
});

test("round cap: a follow-up naming the findings allows exactly one more round, then the supervisor settles", async (t) => {
  const k = await cap(t);
  await k.round("F1 one\n");
  await k.round("F2 two\n", "F1: fixed");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix F2 only", follow_up: "A-001", cause: "new_request" });
  assert.equal(gateOf(k.board(), "A-001")!.stop, undefined);
  const api = k.toApi(), sup = k.toSup().length;
  await k.round("F3 three\n", "F1: fixed\nF2: fixed");
  assert.equal(k.toApi(), api, "no more for the author");
  assert.equal(k.toSup().length, sup + 1);
  assert.match(k.toSup().at(-1)!.text, /after the extra round[\s\S]*You decide, not the user: close with settle/);
  assert.deepEqual(lines(k), ["A-001 review web decide @"]);
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix F3 again", follow_up: "A-001", cause: "new_request" }), /You decide: settle them when you close/);
  assert.equal(k.toApi(), api);
  assert.equal(gateOf(k.board(), "A-001")!.stop, "user");
  await assert.rejects(k.call(k.sup, "close", { assignment: "A-001", skip: "accept" }), /skip does not apply/);
  assert.equal(gateOf(k.board(), "A-001")!.ask, undefined);
});

test("round cap: a follow-up about the same findings keeps the count; a changed request starts at 0", async (t) => {
  const k = await cap(t);
  await k.round("F1 one\n");
  assert.equal(gateOf(k.board(), "A-001")!.round, 1);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Mind F1", follow_up: "A-001", cause: "new_request" });
  assert.equal(gateOf(k.board(), "A-001")!.round, 1, "same findings");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Now add signup instead", follow_up: "A-001", cause: "new_request" });
  assert.equal(gateOf(k.board(), "A-001")!.round, 0, "changed request");
});

test("round cap: findings all marked NOTE start no round; unmarked ones block", async (t) => {
  const k = await cap(t);
  const api = k.toApi(), sup = k.toSup().length;
  await k.round("F1: NOTE: rename x\nF2: NOTE: typo\n");
  assert.equal(gateOf(k.board(), "A-001")!.round, 0);
  assert.equal(k.toApi(), api);
  assert.match(k.toSup().at(-1)!.text, /Gate passed on .+Notes, none blocking: \.team\/out\/A-001-review-web-text1\.md/);
  assert.equal(k.toSup().length, sup + 1);
  const k2 = await cap(t);
  await k2.round("Verdict: BLOCKING\n- F1: BLOCKING\n- F2: NOTE: low\n");
  assert.equal(gateOf(k2.board(), "A-001")!.round, 1);
});

test("the findings line stays on the reporting step after a follow-up", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/x.ts");
  await k.say("api", id);
  await k.say("web", "A-002");
  await k.say("ops", "A-003", { findings: findingsFile(k, "A-001-check-ops-r1.md", "A-001-F1 boom\n") });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Mind A-001-F1", follow_up: id, cause: "new_request" });
  assert.deepEqual(lines(k), ["A-001 review web waiting", "A-001 check ops findings"]);
  const k2 = await team(t);
  await k2.call(k2.sup, "assign", { seat: "api", summary: "Only", ask: "Add", check: "ops" });
  commit(k2.root, "api", "api/z.ts");
  await k2.say("api", "A-001");
  await k2.say("ops", "A-002", { findings: findingsFile(k2, "A-001-check-ops-r1.md", "A-001-F1 boom\n") });
  await k2.call(k2.sup, "assign", { seat: "api", summary: "Only", ask: "Brand new ask", follow_up: "A-001", cause: "new_request" });
  assert.deepEqual(lines(k2), ["A-001 check ops findings"]);
});

test("gate options on a follow-up follow the same policy, under the cap and past it", async (t) => {
  const k = await cap(t);
  await k.round("F1 one\n");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Mind F1", follow_up: "A-001", cause: "new_request", review: "web" });
  assert.equal(gateOf(k.board(), "A-001")!.round, 1, "same findings, explicit gate option");
  await k.round("F2 two\n", "F1: fixed");
  assert.equal(gateOf(k.board(), "A-001")!.stop, "supervisor");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix F2", follow_up: "A-001", cause: "new_request", review: "web" });
  assert.equal(gateOf(k.board(), "A-001")!.more, true);
  await k.round("F3 three\n", "F1: fixed\nF2: fixed");
  const api = k.toApi();
  await assert.rejects(k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix F3", follow_up: "A-001", cause: "new_request", review: "web", check: "ops" }), /You decide: settle them when you close/);
  assert.equal(k.toApi(), api);
  assert.equal(gateOf(k.board(), "A-001")!.stop, "user");
});

test("severity comes from each finding's own entry", async (t) => {
  const k = await cap(t);
  const f = (name: string, body: string) => findingsFile(k, name, body);
  const b = (body: string) => blocking(k.board(), f("sev.md", body));
  assert.equal(b("A-028-F1: BLOCKING: lost\nA-028-F2: NOTE: see A-028-F1 for context\n"), true);
  assert.equal(b("A-028-F1: NOTE: x\nA-028-F2: NOTE: see A-028-F1\n"), false);
  assert.equal(b("- F1: NOTE: x\n- F1: fix it\n"), true, "conflicting entries");
  assert.equal(b("A-028-F1: HIGH: The check discards NOTE findings.\n"), true, "NOTE in the text");
  assert.equal(b("- F1: NOTE: x\nsee also F9\n"), true, "an id without an entry");
  assert.equal(b("nothing numbered\n"), true);
  for (const x of ["NOTE/BLOCKING: fix required", "NOTE and BLOCKING: x", "NOTE - x", "NOTE x", "NOTED: x"]) assert.equal(b(`A-028-F1: ${x}\n`), true, x);
  assert.equal(b("A-028-F1: NOTE: plain\n"), false);
  assert.equal(b("**A-028-F1**: **NOTE:** wrapped\n"), false);
});

test("NOTE/BLOCKING cannot release or close", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/nb.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "A-028-F1: NOTE/BLOCKING: fix required\n") });
  assert.notEqual(gateOf(k.board(), id)?.stage, "passed");
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
});

test("a review's NOTE file is named in the release when the check is clean", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/n.ts");
  await k.say("api", id);
  const path = findingsFile(k, "A-001-review-web-r1.md", "- F1: NOTE: rename\n");
  await k.say("web", "A-002", { findings: path });
  await k.say("ops", "A-003");
  assert.match(k.toSup().at(-1)!.text, /Notes, none blocking: \.team\/out\/A-001-review-web-text1\.md\./);
});

test("a changed request does not reuse a findings path; both files and ids survive", async (t) => {
  const k = await cap(t);
  const first = await k.round("F1 one\n");
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Now add signup instead", follow_up: "A-001", cause: "new_request" });
  assert.equal(gateOf(k.board(), "A-001")!.round, 0);
  commit(k.root, "api", "api/g.ts");
  await k.say("api", "A-001", { result: "F1: disputed, not a bug" });
  await k.say("web", "A-003", { must_fix: "two" });
  const second = gateOf(k.board(), "A-001")!.found![1];
  assert.notEqual(second, first);
  assert.deepEqual(gateOf(k.board(), "A-001")!.found, [first, second]);
  assert.equal(readFileSync(join(k.root, first), "utf8"), "F1 one\n", "the first file is intact");
  assert.match(readFileSync(join(k.root, second), "utf8"), /^A-001-F2: two$/m, "numbers go on after the earlier ones");
  assert.ok(second.endsWith(".md") && second !== first);
});

test("a HIGH finding that mentions NOTE does not release the report", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/h.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "A-001-F1: HIGH: The check discards NOTE findings.\n") });
  assert.notEqual(gateOf(k.board(), id)?.stage, "passed");
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), /Not closed/);
});

test("the skip release names the notes of the steps already done", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/s.ts");
  await k.say("api", id);
  const path = findingsFile(k, "A-001-review-web-r1.md", "A-001-F1: NOTE: rename\n");
  await k.say("web", "A-002", { findings: path });
  await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", skip: "ops is gone" });
  await answerSkip(k.hand, k.board(), id, true, gateOf(k.board(), id)!.ask!.id);
  assert.ok(k.toSup().at(-1)!.text.includes("Notes, none blocking: .team/out/A-001-review-web-text1.md."));
});

test("acceptance checks reach the reviewer in full, also when the ask is cut", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "x".repeat(ASK_LIMIT * 2), acceptance: ["first check", "LAST-CHECK ".repeat(40) + "END"], review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001", { checks: "npm test: 2 passed" });
  const review = k.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(review, /ask cut at 4000 characters/);
  assert.ok(review.includes("Acceptance: first check; ") && review.includes(`${"LAST-CHECK ".repeat(40)}END`), "all of the acceptance checks");
});

test("the review message states what blocks and names the two fields", async (t) => {
  const k = await team(t);
  await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001");
  assert.match(k.sent.filter((s) => s.to === "web").at(-1)!.text, /Report with must_fix \(what must change, each \{point, shown\}.*look_again: true.*notes \(everything else, blocks nothing\)/);
  assert.match(k.sent.filter((s) => s.to === "web").at(-1)!.text, /must_fix is only what a user would hit, what misses what was asked, a failing check or a wrong shipped text, each with shown/);
});

test("findings given as text are saved as the file; 'none' passes; a secret in them is refused", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await assert.rejects(k.say("web", "A-002", { findings: `token ghp_${"a1B2".repeat(9)} leaks` }), /secret/);
  await k.say("web", "A-002", { findings: "A-001-F1: the login is slow\nA-001-F2: NOTE: rename x" });
  await k.say("ops", "A-003");
  const g = gateOf(k.board(), id)!;
  assert.equal(g.found?.length, 1);
  assert.match(readFileSync(join(k.root, g.found![0]), "utf8"), /A-001-F1: the login is slow/);
  assert.match(k.sent.filter((s) => s.to === "api").at(-1)!.text, new RegExp(`read ${g.found![0].replace(/\./g, "\\.")}`));
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "A-001-F1: fixed\nA-001-F2: fixed" });
  await k.say("web", "A-004", { findings: "none" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
});

test("the reviewer is told which earlier findings have no answer", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: "A-001-F1: slow\nA-001-F2: wrong" });
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "A-001-F1: fixed" });
  assert.match(k.toSup().at(-1)?.text ?? "", /No answer to earlier findings: A-001-F2|./s);
  assert.match(k.sent.filter((s) => s.to === "web").at(-1)!.text, /api gave no answer to: A-001-F2\./);
});

// Reviewers give plain text; Capsule numbers the points and writes the file; only must_fix blocks.
test("must_fix and notes as plain text are numbered and filed; only must_fix blocks", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  assert.match(toSeat(k, "web").at(-1)!.text, /must_fix .*notes/);
  assert.doesNotMatch(toSeat(k, "web").at(-1)!.text, /NOTE: \.\.\./, "the NOTE wording is gone from the message");
  const told = await k.say("web", "A-002", { must_fix: "- Login loses the session\n  after a restart\n- NOTE: this one blocks too", notes: "rename x\nrename y" });
  assert.match(told, /saved as \.team\/out\/A-001-review-web-text1\.md: 2 must fix, 2 notes/);
  await k.say("ops", "A-003");
  const path = gateOf(k.board(), id)!.found![0];
  assert.equal(readFileSync(join(k.root, path), "utf8"), "<!-- capsule: numbered points -->\nA-001-F1: Login loses the session after a restart\n    Shown: seen\nA-001-F2: Must fix: NOTE: this one blocks too\n    Shown: seen\nA-001-F3: NOTE: rename x\nA-001-F4: NOTE: rename y\n");
  assert.equal(blocking(k.board(), path), true);
  assert.equal(toSeat(k, "api").at(-1)!.text.includes(path), true, "the author is sent the file; the blocking findings are not lost");
});

test("an empty must_fix passes, and the notes are named; a bare 'none' is empty", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { must_fix: "none", notes: ["rename x"] });
  assert.equal(gateOf(k.board(), id)!.stage, "check", "a note alone does not hold the work");
  await k.say("ops", "A-003", { must_fix: "none" });
  assert.match(k.toSup().at(-1)!.text, /Gate passed on .+Notes, none blocking: \.team\/out\/A-001-review-web-text1\.md/);
});

test("numbers go on after earlier findings, and a seat that gives both a path and must_fix loses neither", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const old = findingsFile(k, "old.md", "A-001-F1: old format\n");
  await k.say("web", "A-002", { findings: old, must_fix: "new point" });
  const path = gateOf(k.board(), id)!.found![0];
  assert.equal(readFileSync(join(k.root, path), "utf8"), `<!-- capsule: numbered points -->\nA-001-F1: new point\n    Shown: seen\nA-001-F2: See ${old}\n`);
  assert.equal(blocking(k.board(), path), true);
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "Fixed F1, F2" });
  assert.match(toSeat(k, "web").at(-1)!.text, /answered each/);
  await k.say("web", "A-004", { must_fix: "again" });
  assert.match(readFileSync(join(k.root, gateOf(k.board(), id)!.found!.at(-1)!), "utf8"), /^A-001-F3: again$/m);
});

// Any clear answer to a finding counts.
test("'Fixed F1, F2', 'F1: done' and a range answer findings; 'not fixed' does not", async (t) => {
  const answered = async (result: string) => {
    const k = await team(t);
    const id = await gated(k);
    commit(k.root, "api", "api/a.ts");
    await k.say("api", id);
    await k.say("web", "A-002", { findings: findingsFile(k, "A-001-review-web-r1.md", "A-001-F1 zebra\nA-001-F2 giraffe\nA-001-F3 ox\n") });
    await k.say("ops", "A-003");
    commit(k.root, "api", "api/b.ts");
    await k.say("api", id, { result });
    return toSeat(k, "web").at(-1)!.text.match(/gave no answer to: ([^\n]*?)\.\n/)?.[1] ?? "all answered";
  };
  assert.equal(await answered("Fixed F1, F2 and F3"), "all answered");
  assert.equal(await answered("F1: done\nF2: disputed, not a bug\nA-001-F3 addressed"), "all answered");
  assert.equal(await answered("Fixed F1-F3"), "all answered");
  assert.equal(await answered("Fixed F1, F3; F2 is not fixed"), "A-001-F2");
  assert.equal(await answered("All good"), "A-001-F1, A-001-F2, A-001-F3");
});

test("an explicit status that is not done is never a review pass", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { status: "not done", result: "I have not reviewed this", findings: "none" });
  assert.equal(gateOf(k.board(), id)!.stage, "review");
  await k.say("web", "A-002", { status: "incomplete", must_fix: "", notes: "" });
  assert.equal(gateOf(k.board(), id)!.stage, "review");
});

test("notes alone, or a NOTE-only findings file plus notes, do not start a blocking round; a blocker in a file holds", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { notes: "A-001-F1 is fine now\nrename x" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
  const k2 = await team(t);
  const id2 = await gated(k2);
  commit(k2.root, "api", "api/a.ts");
  await k2.say("api", id2);
  mkdirSync(join(k2.root, ".team/out"), { recursive: true });
  writeFileSync(join(k2.root, ".team/out/old-note.md"), "A-001-F1: NOTE: only a remark\n");
  await k2.say("web", "A-002", { findings: ".team/out/old-note.md", notes: "rename y" });
  assert.equal(gateOf(k2.board(), id2)!.stage, "check");
  const k3 = await team(t);
  const id3 = await gated(k3);
  commit(k3.root, "api", "api/a.ts");
  await k3.say("api", id3);
  mkdirSync(join(k3.root, ".team/out"), { recursive: true });
  writeFileSync(join(k3.root, ".team/out/old-real.md"), "A-001-F1: loses data\n");
  await k3.say("web", "A-002", { findings: ".team/out/old-real.md", notes: "rename y" });
  assert.equal(gateOf(k3.board(), id3)!.stage, "work");
});

test("a status governs its own finding: 'F1 fixed, but F2 is not fixed' leaves F2 unanswered", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: "A-001-F1: slow\nA-001-F2: wrong" });
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "F1 fixed, but F2 is not fixed" });
  assert.match(k.sent.filter((s) => s.to === "web").at(-1)!.text, /api gave no answer to: A-001-F2\./);
  assert.doesNotMatch(k.sent.filter((s) => s.to === "web").at(-1)!.text, /no answer to: [^.]*F1/);
});

test("any status that is not plainly finished is no review pass, through close", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  for (const status of ["in progress", "still reviewing", "open", "wip"]) {
    await k.say("web", "A-002", { status, result: "reading the draft", findings: "none" });
    assert.equal(gateOf(k.board(), id)!.stage, "review", status);
  }
  await k.say("web", "A-002", { status: "done", findings: "none" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
});

test("'F1 fixed, F2 still open' leaves F2 unanswered; a path with 'while' in it is not split", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { findings: "A-001-F1: slow\nA-001-F2: wrong" });
  await k.say("ops", "A-003");
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "F1 fixed, F2 still open" });
  const last = k.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(last, /api gave no answer to: A-001-F2\./);
  const k2 = await team(t);
  const id2 = await gated(k2);
  commit(k2.root, "api", "api/a.ts");
  await k2.say("api", id2);
  mkdirSync(join(k2.root, ".team/out"), { recursive: true });
  writeFileSync(join(k2.root, ".team/out/old-while-but.md"), "loses data\n");
  await k2.say("web", "A-002", { findings: ".team/out/old-while-but.md" });
  await k2.say("ops", "A-003");
  commit(k2.root, "api", "api/b.ts");
  await k2.say("api", id2, { result: "F1: fixed" });
  assert.doesNotMatch(k2.sent.filter((s) => s.to === "web").at(-1)!.text, /gave no answer/);
});

test("a report held after the review passed, whose send failed, goes out once at startup", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001", { result: "api result text" });
  k.fail.send = true;
  await assert.rejects(k.say("web", "A-002"), /no connection/);
  k.fail.send = false;
  assert.equal(gateOf(k.board(), "A-001")!.stage, "passed");
  assert.equal(gateOf(k.board(), "A-001")!.pend?.length, 1);
  const before = k.toSup().length;
  await flushAll(k.hand, k.board());
  await flushAll(k.hand, k.board());
  assert.equal(k.toSup().length, before + 1, "delivered once");
  assert.match(k.toSup().at(-1)!.text, /Gate passed on/);
  assert.equal(gateOf(k.board(), "A-001")!.pend, undefined);
});

test("two held releases, the first send rejected: the second still goes out, neither twice", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001", { result: "api result text" });
  await k.call(k.sup, "assign", { seat: "web", summary: "Page", ask: "Add page", review: "api" });
  commit(k.root, "web", "web/a.ts");
  await k.say("web", "A-003", { result: "web result text" });
  k.fail.send = true;
  await assert.rejects(k.say("web", "A-002"), /no connection/);
  await assert.rejects(k.say("api", "A-004"), /no connection/);
  k.fail.send = false;
  assert.equal(gateOf(k.board(), "A-001")!.pend?.length, 1);
  assert.equal(gateOf(k.board(), "A-003")!.pend?.length, 1);
  const before = k.toSup().length;
  k.fail.hold = async (text: string) => { if (/A-001/.test(text)) throw new Error("no connection"); };
  await flushAll(k.hand, k.board());
  k.fail.hold = undefined;
  assert.equal(k.toSup().length, before + 1, "the second one went out");
  assert.equal(gateOf(k.board(), "A-001")!.pend?.length, 1, "the first stays pending");
  await flushAll(k.hand, k.board());
  await flushAll(k.hand, k.board());
  assert.equal(k.toSup().length, before + 2);
  assert.equal(gateOf(k.board(), "A-001")!.pend, undefined);
  assert.equal(gateOf(k.board(), "A-003")!.pend, undefined);
});

test("a gate review passes only with must_fix; any status with must_fix goes to the author; the pass carries the result and checks", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  for (const none of [undefined, "", []]) {
    await assert.rejects(k.call(k.seat("web"), "report", { assignment: "A-002", status: "done", result: "looks fine", nothing_learned: "x", must_fix: none }), /passes only with must_fix/);
  }
  assert.equal(gateOf(k.board(), id)!.stage, "review", "nothing passed by accident");
  await k.say("web", "A-002", { status: "blocked", must_fix: "Login loses the session" });
  await k.say("ops", "A-003");
  assert.match(toSeat(k, "api").at(-1)!.text, /found problems: read \.team\/out\/A-001-review-web-text1\.md/);
  assert.match(readFileSync(join(k.root, gateOf(k.board(), id)!.found![0]), "utf8"), /A-001-F1: Login loses the session/);
  commit(k.root, "api", "api/b.ts");
  await k.say("api", id, { result: "F1: fixed" });
  await k.say("web", "A-004", { must_fix: "none", result: "reviewed all of api", checks: "ran the login tests" });
  await k.say("ops", "A-005", { must_fix: "none", result: "ops all green", checks: "npm test 12 pass" });
  assert.match(k.toSup().at(-1)!.text, /Gate passed on .+review says: reviewed all of api Checks: ran the login tests.*check says: ops all green Checks: npm test 12 pass/s);
});

test("a review without a gate puts must_fix and notes into the report and the message", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: [{ name: "web", owns: ["web/**"], model: "copilot/m" }] });
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "Review", ask: "Review the login" });
  await x.call(x.seat("web"), "report", { assignment: "A-001", status: "done", result: "reviewed", nothing_learned: "x", must_fix: "Login loses the session", notes: "rename x" });
  const text = x.sent.filter((s) => s.to === "supervisor").at(-1)!.text;
  assert.match(text, /Must fix: Login loses the session/);
  assert.match(text, /Notes: rename x/);
});

test("plain status words for finished work mean done", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: [{ name: "web", owns: ["web/**"], model: "copilot/m" }] });
  for (const [i, word] of ["Done.", "fixed", "completed successfully", "lgtm", "approved"].entries()) {
    await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: `T${i}`, ask: "Do it" });
    await x.call(x.seat("web"), "report", { assignment: `A-00${i + 1}`, status: word, result: "ok", nothing_learned: "x" });
    assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /status: done/, word);
  }
});

test("a pass marks cut excerpts and links the full reviewer reports", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  await k.say("web", "A-002", { result: `${"read the code. ".repeat(40)} WEBTAIL`, checks: `${"ran the suite. ".repeat(30)} CHECKTAIL` });
  await k.say("ops", "A-003", { result: "short ops result" });
  const text = k.toSup().at(-1)!.text;
  assert.match(text, /… \(cut\)/);
  assert.match(text, /\[full report: \.team\/out\/A-002-web\.md\]/);
  assert.match(text, /short ops result \[full report: \.team\/out\/A-003-ops\.md\]/);
  assert.match(readFileSync(join(k.root, ".team/out/A-002-web.md"), "utf8"), /WEBTAIL[\s\S]*CHECKTAIL/);
});

test("every value that leaves the report tool is checked for secrets; gate ask says none, details is kept, longer done phrases pass", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const token = `ghp_${"a1B2".repeat(9)}`;
  for (const field of ["contract_impact", "nothing_learned", "question", "already_there"]) {
    await assert.rejects(k.call(k.seat("api"), "report", { assignment: id, result: "ok", [field]: `token ${token}` }), /secret/, field);
  }
  commit(k.root, "api", "api/a.ts");
  await k.call(k.seat("api"), "report", { assignment: id, status: "done - all tests pass", result: "main result", details: "the details text", nothing_learned: "x" });
  assert.match(readFileSync(join(k.root, ".team/out/A-001-api.md"), "utf8"), /main result[\s\S]*the details text/);
  assert.match(toSeat(k, "web").at(-1)!.text, /"none" if nothing must; never leave it empty/);
  assert.doesNotMatch(toSeat(k, "web").at(-1)!.text, /leave it empty if nothing/);
  await k.say("web", "A-002", { status: "approved with notes", notes: "rename x" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
});

test("unfinished work with a done word does not pass", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: [{ name: "web", owns: ["web/**"], model: "copilot/m" }] });
  for (const [i, word] of ["done but tests fail", "partially done", "done - still open", "not done"].entries()) {
    await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: `T${i}`, ask: "Do it" });
    await x.call(x.seat("web"), "report", { assignment: `A-00${i + 1}`, status: word, result: "ok", nothing_learned: "x" });
    assert.doesNotMatch(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, /status: done/, word);
  }
});

test("an old held release and an old gate ping do not wake an abandoned team; a team in a turn lately gets them", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001", { result: "api result text" });
  k.fail.send = true;
  await assert.rejects(k.say("web", "A-002"), /no connection/);
  k.fail.send = false;
  const before = k.toSup().length;
  await startupFlush(k.hand, k.board(), k.root); // no record of a turn, as for a team left alone
  assert.equal(k.toSup().length, before, "nothing sent to an abandoned team");
  assert.equal(gateOf(k.board(), "A-001")!.pend?.length, 1, "still pending");
  const file = join(k.root, ".team/run/watch.json");
  writeFileSync(file, JSON.stringify({ silent: {}, stuck: [], running: { x: true }, ranAt: { x: Date.now() - 2 * 24 * 3_600_000 } }));
  await startupFlush(k.hand, k.board(), k.root);
  assert.equal(k.toSup().length, before, "a two-day-old record is no better");
  k.watch.turnStarted(k.seat("api").id, k.seat("api").metadata[IDENTITY]); // deliberately resumed
  await startupFlush(k.hand, k.board(), k.root);
  assert.equal(k.toSup().length, before + 1, "delivered once");
  assert.equal(gateOf(k.board(), "A-001")!.pend, undefined);
});

test("the first watch tick sends no gate ping to a team without a recent turn", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001");
  const file = join(k.root, ".team/run/gates.json"), state = JSON.parse(readFileSync(file, "utf8"));
  state.gates["A-001"].at = Date.now() - 2 * 24 * 3_600_000;
  writeFileSync(file, JSON.stringify(state));
  k.watch.add(k.root);
  const before = k.toSup().length;
  await k.watch.look();
  assert.equal(k.toSup().length, before);
});

test("a double-quoted password in any report field is refused with no side effects; an incomplete verification does not pass the gate", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  const secret = `password = "correct-horse-battery-staple"`;
  const files = () => readdirSync(join(k.root, ".team/out")).length;
  const before = [files(), k.toSup().length];
  for (const field of ["contract_impact", "nothing_learned", "result", "already_there", "checks"]) {
    await assert.rejects(k.call(k.seat("api"), "report", { assignment: id, result: "ok", [field]: secret }), /secret/, field);
  }
  assert.deepEqual([files(), k.toSup().length], before);
  commit(k.root, "api", "api/a.ts");
  await k.call(k.seat("api"), "report", { assignment: id, status: "done", result: "main", nothing_learned: "x" });
  for (const status of ["approved - tests timed out", "done - tests could not run"]) {
    await k.say("web", "A-002", { status, result: "approved" });
    assert.notEqual(gateOf(k.board(), id)!.stage, "passed", status);
  }
});

test("a held release alone is work for the Continue line, also when no board row is open", async (t) => {
  const k = await team(t);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web" });
  commit(k.root, "api", "api/a.ts");
  await k.say("api", "A-001", { result: "api result text" });
  k.fail.send = true;
  await assert.rejects(k.say("web", "A-002"), /no connection/);
  k.fail.send = false;
  assert.equal(k.board().rows().some((r) => r.status === "open"), false);
  const line = k.watch.interrupted(k.board(), k.root, []);
  assert.match(line!.text, /1 held message/);
  assert.ok(line!.at);
});

test("a done word with a negative or neutral phrase, or a timeout in checks, does not pass the gate", async (t) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.call(k.seat("api"), "report", { assignment: id, status: "done", result: "main", nothing_learned: "x" });
  for (const x of [{ status: "approved - no tests passed" }, { status: "approved - not all tests pass" }]) {
    await k.say("web", "A-002", { result: "ok", ...x });
    assert.equal(gateOf(k.board(), id)!.stage, "review", JSON.stringify(x));
  }
  await k.say("web", "A-002", { status: "approved - all tests pass", checks: "npm test: 12 passed" });
  assert.equal(gateOf(k.board(), id)!.stage, "check", "a real pass moves on to the check");
});

async function review(t: TestContext) {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.call(k.seat("api"), "report", { assignment: id, status: "done", result: "main", nothing_learned: "x" });
  return { k, id };
}

test("a clean review whose words say 'did not find' or 'timed out' still passes", async (t) => {
  const { k, id } = await review(t);
  await k.say("web", "A-002", { result: "I did not find any problem; the first run timed out, the second was clean", checks: "could not reproduce a failure" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
});

test("must_fix that only says there is nothing is none; anything more is a finding", async (t) => {
  for (const [text, passes] of [["None - looks good", true], ["no changes needed", true], ["LGTM", true], ["nothing", true], ["none, but the login still leaks the token", false]] as const) {
    const { k, id } = await review(t);
    await k.say("web", "A-002", { must_fix: text });
    assert.equal(gateOf(k.board(), id)!.stage === "check", passes, text);
  }
});

test("with must_fix none a plain approval is done; a held review says what to send", async (t) => {
  const { k, id } = await review(t);
  await k.say("web", "A-002", { status: "ready to merge", must_fix: "none" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
  const j = await review(t);
  const answer = await j.k.say("web", "A-002", { status: "in progress", must_fix: "none" });
  assert.match(String(answer), /still held.*"done" with must_fix "none"/);
  assert.equal(gateOf(j.k.board(), j.id)!.stage, "review");
});

test("'Nothing to fix' with notes is no finding, and phrases join only at punctuation", async (t) => {
  const { k, id } = await review(t);
  await k.say("web", "A-002", { must_fix: "Nothing to fix", notes: "One naming nit in a.ts" });
  assert.equal(gateOf(k.board(), id)!.stage, "check");
  for (const text of ["nothing passes", "no pass", "no ok"]) {
    const j = await review(t);
    await j.k.say("web", "A-002", { must_fix: text });
    assert.equal(gateOf(j.k.board(), j.id)!.stage, "work", text);
  }
  for (const text of ["Nothing to fix; looks good", "no issues. lgtm", "none, ok"]) {
    const j = await review(t);
    await j.k.say("web", "A-002", { must_fix: text });
    assert.equal(gateOf(j.k.board(), j.id)!.stage, "check", text);
  }
});

type Team = Awaited<ReturnType<typeof team>>;
/** The assignment in the last message to `seat`. */
const asked = (k: Team, seat: string) => /\[assignment: (A-\d+) /.exec(toSeat(k, seat).at(-1)!.text)![1];
const answer = (k: Team, seat: string, must_fix = "none") => k.say(seat, asked(k, seat), { must_fix });
/** The findings files a message to the author names. */
const named = (text: string) => [...text.matchAll(/\.team\/(?:out|review)\/\S+?\.md/g)].map((m) => m[0]);
const counts = (k: Team) => [toSeat(k, "web").length, toSeat(k, "ops").length];
/** A gated assignment reported once, with the review and the check out. */
const beside = async (t: TestContext) => {
  const k = await team(t);
  const id = await gated(k);
  commit(k.root, "api", "api/a.ts");
  await k.say("api", id);
  const report = async (result = "api says ok", fix = true) => { if (fix) commit(k.root, "api", "api/fix.ts"); return k.say("api", id, { result }); };
  return { k, id, report, gate: () => gateOf(k.board(), id)! };
};

test("parallel gate: whatever answers first, the author hears once, when both have, with every findings file", async (t) => {
  for (const first of ["web", "ops"]) for (const bad of [[], ["web"], ["ops"], ["web", "ops"]]) {
    const { k, id, gate } = await beside(t);
    const second = first === "web" ? "ops" : "web", what = `${first} first, ${bad.join("+") || "both pass"}`;
    const heard = () => [toSeat(k, "api").length, k.toSup().length];
    const before = heard();
    await answer(k, first, bad.includes(first) ? `${first} found a crash` : "none");
    assert.deepEqual(heard(), before, what);
    await answer(k, second, bad.includes(second) ? `${second} found a crash` : "none");
    if (!bad.length) {
      assert.deepEqual(heard(), [before[0], before[1] + 1], what);
      assert.match(k.toSup().at(-1)!.text, /Gate passed on \w+: review and check\./, what);
      continue;
    }
    assert.deepEqual(heard(), [before[0] + 1, before[1]], what);
    const files = named(toSeat(k, "api").at(-1)!.text);
    assert.equal(files.length, bad.length, what);
    for (const seat of bad) assert.ok(files.some((f) => readFileSync(join(k.root, f), "utf8").includes(`${seat} found a crash`)), what);
    assert.equal(gate().round, 1, what);
    assert.equal(rowStatus(k, id), "open", what);
  }
});

test("parallel gate: a round counts once, numbers stay unique, each finding needs an answer, and the second round goes to the supervisor", async (t) => {
  const { k, id, report, gate } = await beside(t);
  await answer(k, "web", "zebra");
  await answer(k, "ops", "giraffe");
  const keys = named(toSeat(k, "api").at(-1)!.text).flatMap((f) => readFileSync(join(k.root, f), "utf8").match(/^A-001-F\d+/gm) ?? []);
  assert.deepEqual(keys.sort(), ["A-001-F1", "A-001-F2"]);
  await report("A-001-F1: fixed");
  for (const seat of ["web", "ops"]) assert.match(toSeat(k, seat).at(-1)!.text, /api gave no answer to: A-001-F2\./);
  await answer(k, "web", "still a zebra");
  assert.equal(gate().stop, undefined);
  const before = toSeat(k, "api").length;
  await answer(k, "ops", "still a giraffe");
  assert.equal(gate().round, 2);
  assert.equal(gate().stop, "supervisor");
  assert.equal(toSeat(k, "api").length, before, "nothing more for the author");
  assert.match(k.toSup().at(-1)!.text, new RegExp(`${id} still has blocking findings after two rounds \\(review by web and check by ops`));
  assert.equal(named(k.toSup().at(-1)!.text).length, 2);
});

test("parallel gate: after a fix, who asked for a change runs again, and everything after a new commit", async (t) => {
  for (const [bad, fix, again] of [["web", true, [1, 1]], ["ops", true, [1, 1]], ["web", false, [1, 0]], ["ops", false, [0, 1]]] as const) {
    const { k, report } = await beside(t), what = `${bad}, ${fix ? "new commit" : "disputed"}`;
    for (const seat of ["web", "ops"]) await answer(k, seat, seat === bad ? "a crash" : "none");
    const before = counts(k);
    await report("A-001-F1: disputed — it is meant", fix);
    assert.deepEqual(counts(k).map((c, i) => c - before[i]), again, what);
    for (const [i, seat] of ["web", "ops"].entries()) if (again[i]) await answer(k, seat);
    assert.match(k.toSup().at(-1)!.text, /Gate passed on \w+: review and check\./, what);
  }
});

test("parallel gate: with one result in and the other silent, the notice and the view name both, and a follow_up loses nothing", async (t) => {
  const { k, id, gate } = await beside(t);
  const silent = asked(k, "ops");
  await answer(k, "web", "a crash");
  const [file] = gate().found!;
  const [notice] = stalled(k.board(), Date.now() + 31 * 60_000, 30 * 60_000);
  assert.match(notice.text, /for ops \(check\) without a result\. Findings already in: \.team\//);
  assert.ok(notice.text.includes(file) && notice.text.includes(`follow_up ${silent}`));
  assert.deepEqual(gateView(k.board()).lines.map((l) => `${l.kind} ${l.state}`), ["review findings", "check waiting"]);
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Go on without waiting", follow_up: id, cause: "new_request" });
  assert.ok(toSeat(k, "api").at(-1)!.text.includes(`Findings on the earlier work that you have not seen yet: ${file}.`));
  assert.match(await k.say("ops", silent), /moved on/);
});

test("parallel gate: a seat that was stopped keeps the gate waiting until it answers", async (t) => {
  const { k, gate } = await beside(t);
  k.seat("ops").status = "closed";
  await answer(k, "web", "a crash");
  assert.equal(gate().stage, "work");
  assert.equal(gate().round, 1);
  const before = toSeat(k, "api").length;
  assert.equal(untold(gate()).length, 1);
  await answer(k, "ops");
  assert.equal(toSeat(k, "api").length, before + 1);
});

test("parallel gate: a skip request is taken back when findings come in; with a pass in, it releases the gate", async (t) => {
  for (const found of ["a crash", "none"]) {
    const { k, id, gate } = await beside(t);
    const silent = asked(k, "ops");
    const skip = { assignment: id, outcome: "done", note: "x", skip: "ops is gone" };
    await k.call(k.sup, "close", skip);
    const request = gate().ask!.id;
    await answer(k, "web", found);
    const before = toSeat(k, "api").length;
    if (found === "none") {
      await answerSkip(k.hand, k.board(), id, true, request);
      assert.match(k.toSup().at(-1)!.text, /The user skipped the check by ops\./);
      assert.match(await k.say("ops", silent), /moved on/);
      continue;
    }
    assert.equal(gate().ask, undefined);
    assert.match(k.toSup().at(-1)!.text, /request to skip A-001 is withdrawn: findings came in/);
    await assert.rejects(answerSkip(k.hand, k.board(), id, true, request), /no request to skip/);
    assert.equal(toSeat(k, "api").length, before);
    await assert.rejects(k.call(k.sup, "close", skip), /skip does not apply while findings are in/);
    await answer(k, "ops");
    assert.equal(toSeat(k, "api").length, before + 1);
  }
});

test("side by side: reports that come while the requests are still going out get numbers of their own", async (t) => {
  const { k, report, gate } = await beside(t);
  await answer(k, "web", "a crash");
  await answer(k, "ops");
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  k.fail.hold = (text) => (text.includes("Check, by running") ? held : undefined);
  const before = toSeat(k, "web").length;
  const sent = report("A-001-F1: fixed");
  while (toSeat(k, "web").length === before) await new Promise((r) => setTimeout(r, 5));
  const review = asked(k, "web"), check = `A-${String(Number(review.slice(2)) + 1).padStart(3, "0")}`;
  const answers = [k.say("web", review, { must_fix: "a crash" }), k.say("ops", check, { must_fix: "a leak" })];
  release();
  await Promise.all([sent, ...answers]);
  const files = gate().found!.slice(-2);
  assert.deepEqual(files.map((f) => /A-001-F\d+/.exec(readFileSync(join(k.root, f), "utf8"))![0]).sort(), ["A-001-F2", "A-001-F3"]);
});

test("side by side: a number that only a note has is not given again, however the next point is written", async (t) => {
  for (const next of [{ must_fix: "another crash" }, { findings: "A-001-F2: another crash" }]) {
    const { k, report, gate } = await beside(t);
    await answer(k, "web", "a crash");
    await k.say("ops", asked(k, "ops"), { notes: "a naming point" });
    await report("A-001-F1: fixed");
    await k.say("web", asked(k, "web"), next);
    await answer(k, "ops");
    assert.match(readFileSync(join(k.root, gate().last![0]), "utf8"), /A-001-F3: another crash/);
  }
});

test("side by side: a verdict that comes before the only request of a round is acknowledged counts for the gate", async (t) => {
  const { k, report, gate } = await beside(t);
  await answer(k, "web", "a crash");
  await answer(k, "ops");
  let release!: () => void, holding = false;
  const held = new Promise<void>((r) => (release = r));
  k.fail.hold = (text) => (text.includes("Review commit") ? ((holding = true), held) : undefined);
  const before = counts(k);
  const sent = report("A-001-F1: disputed — meant so", false); // no new commit: the check's pass stands
  while (!holding) await new Promise((r) => setTimeout(r, 5));
  const verdict = k.say("web", k.board().rows().at(-1)!.id, { must_fix: "none" });
  release();
  await Promise.all([sent, verdict]);
  assert.equal(toSeat(k, "ops").length, before[1]);
  assert.equal(gate().stage, "passed");
});

test("side by side: a follow_up while findings are being settled gets no check before its report", async (t) => {
  const { k, id, report, gate } = await beside(t);
  for (const found of ["a crash", "still a crash"]) {
    await answer(k, "web", found);
    await answer(k, "ops");
    if (found === "a crash") await report("A-001-F1: disputed — meant so");
  }
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F2", follow_up: id, cause: "new_request" });
  await report("A-001-F2: fixed");
  await answer(k, "web", "a leak"); // the check is still out
  const drop = k.compactor.drop.bind(k.compactor);
  let followed = false, before: number[] = [];
  k.compactor.drop = async (...a: Parameters<typeof drop>) => {
    if (!followed) {
      followed = true;
      await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "And the logout", follow_up: id, cause: "new_request" });
      before = counts(k);
    }
    return drop(...a);
  };
  const open = [...new Set((gate().found ?? []).flatMap((f) => readFileSync(join(k.root, f), "utf8").match(/^A-001-F\d+/gm) ?? []))].slice(-1);
  assert.match(String(await k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x", settle: [`${open}: risk, fine`] })), /changed while this was done/);
  assert.ok(followed);
  assert.deepEqual(counts(k), before);
  assert.equal(gate().stage, "work");
});

test("side by side: a reviewer the user stops while its request is on the way is not started", async (t) => {
  const { k, report } = await beside(t);
  await answer(k, "web", "a crash");
  await answer(k, "ops");
  const web = k.seat("web"), sent = toSeat(k, "web").length;
  let up!: (v: null) => void;
  Object.assign(k.compactor, { host: new Promise((r) => (up = r)) });
  const reported = report("A-001-F1: fixed");
  await new Promise((r) => setTimeout(r, 200)); // the request waits for Paseo
  await k.watch.turnEnded(web.id, identityOf(web.metadata)!, true);
  up(null);
  await reported;
  assert.equal(toSeat(k, "web").length, sent);
});

test("side by side: a reviewer the user lets go on before its request is kept gets it", async (t) => {
  const { k, report } = await beside(t);
  await answer(k, "web", "a crash");
  await answer(k, "ops");
  const web = k.seat("web"), me = identityOf(web.metadata)!;
  await k.watch.turnEnded(web.id, me, true);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  k.fail.hold = (text) => (text === "busy" ? held : undefined);
  const busy = k.compactor.wake(k.paseo, web.id, "busy");
  const sent = toSeat(k, "web").length;
  const reported = report("A-001-F1: fixed");
  await new Promise((r) => setTimeout(r, 200)); // the request waits behind the other send
  k.watch.turnStarted(web.id, me);
  release();
  await Promise.all([busy, reported]);
  assert.match(toSeat(k, "web").at(-1)!.text, /^\[type: review\]/);
  assert.ok(toSeat(k, "web").length > sent);
});

test("side by side: a passed step that reports again is not a new report for the supervisor", async (t) => {
  const { k, gate } = await beside(t);
  const sub = asked(k, "web");
  await answer(k, "web");
  const before = [k.toSup().length, JSON.stringify(k.board().rows()), gate().found];
  assert.match(await k.say("web", sub, { must_fix: "on second thought, a crash" }), /Already recorded/);
  assert.deepEqual([k.toSup().length, JSON.stringify(k.board().rows()), gate().found], before);
});

test("side by side: findings whose message never reached the author are named in a follow_up", async (t) => {
  const { k, id, gate } = await beside(t);
  await answer(k, "web", "a crash");
  k.fail.send = true;
  await assert.rejects(answer(k, "ops"), /no connection/);
  k.fail.send = false;
  const [file] = gate().found!;
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "And the logout", follow_up: id, cause: "new_request" });
  assert.ok(toSeat(k, "api").at(-1)!.text.includes(`Findings on the earlier work that you have not seen yet: ${file}.`));
});

test("side by side: a follow_up on the open gate keeps the number a note took", async (t) => {
  const { k, id, report, gate } = await beside(t);
  await answer(k, "web", "a crash");
  await k.say("ops", asked(k, "ops"), { notes: "a naming point" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F1", follow_up: id, cause: "seat_mistake" });
  await report("A-001-F1: fixed");
  await answer(k, "web", "another crash");
  await answer(k, "ops");
  assert.match(readFileSync(join(k.root, gate().last![0]), "utf8"), /A-001-F3: another crash/);
});

test("side by side: a cancel while the first request is on its way sends nothing to the second", async (t) => {
  const { k, id, report } = await beside(t);
  await answer(k, "web", "a crash");
  await answer(k, "ops");
  let release!: () => void, holding = false;
  const held = new Promise<void>((r) => (release = r));
  k.fail.hold = (text) => (text.includes("Review commit") ? ((holding = true), held) : undefined);
  const before = toSeat(k, "ops").length;
  const sent = report("A-001-F1: fixed");
  while (!holding) await new Promise((r) => setTimeout(r, 5));
  const cancel = k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "not wanted" });
  while (gateOf(k.board(), id)) await new Promise((r) => setTimeout(r, 5));
  release();
  await Promise.all([sent, cancel]);
  assert.equal(toSeat(k, "ops").length, before);
});

test("side by side: a cancel while a round is being ended stands", async (t) => {
  const { k, id, report } = await beside(t);
  await answer(k, "web", "a crash");
  const drop = k.compactor.drop.bind(k.compactor);
  let cancelled = false;
  k.compactor.drop = async (...a: Parameters<typeof drop>) => {
    if (!cancelled) { cancelled = true; await k.call(k.sup, "close", { assignment: id, outcome: "cancelled", note: "not wanted" }); }
    return drop(...a);
  };
  await report("done again");
  assert.ok(cancelled);
  assert.match(k.board().rows().find((r) => r.id === id)!.status, /^cancelled/);
});

test("side by side: in the extra round, a check that answers first leaves the review's unanswered finding to settle", async (t) => {
  const { k, id, report } = await beside(t);
  for (const found of ["a crash", "still a crash"]) {
    await answer(k, "web", found);
    await answer(k, "ops");
    if (found === "a crash") await report("A-001-F1: disputed — meant so");
  }
  await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Fix A-001-F2", follow_up: id, cause: "new_request" });
  await report("looked at it");
  await answer(k, "ops", "a leak");
  await assert.rejects(k.call(k.sup, "close", { assignment: id, outcome: "done", note: "x" }), (e: Error) => e.message.includes("A-001-F2") && e.message.includes("A-001-F3"));
});

test("a reviewer the user stopped is not started: the request waits, the supervisor hears it, and it goes once the user lets it go on", async (t) => {
  for (const check of ["ops", undefined]) {
    const k = await team(t);
    await k.call(k.sup, "assign", { seat: "web", summary: "Look", ask: "Look around" });
    await k.say("web", "A-001");
    await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", review: "web", ...(check ? { check } : {}) });
    const web = k.seat("web"), me = identityOf(web.metadata)!, sent = toSeat(k, "web").length;
    await k.watch.turnEnded(web.id, me, true);
    commit(k.root, "api", "api/a.ts");
    await k.say("api", "A-002");
    assert.equal(toSeat(k, "web").length, sent);
    assert.match(k.toSup().at(-1)!.text, /waits for web \(review\), which the user stopped/);
    assert.equal(gateOf(k.board(), "A-002")!.stage, "review");
    Object.assign(k.compactor, { host: Promise.resolve({ paseo: k.paseo }) });
    await k.compactor.goOn(web.id, k.root);
    while (toSeat(k, "web").length === sent) await new Promise((r) => setTimeout(r, 5));
    assert.match(toSeat(k, "web").at(-1)!.text, /^\[type: review\]/);
  }
});


test("parallel gate: a findings message or a request that cannot be delivered is sent once later", async (t) => {
  const { k, gate } = await beside(t);
  await answer(k, "web", "a crash");
  k.fail.send = true;
  const last = asked(k, "ops");
  await assert.rejects(k.say("ops", last), /no connection/);
  k.fail.send = false;
  const before = toSeat(k, "api").length;
  await k.say("ops", last);
  assert.equal(toSeat(k, "api").length, before + 1);
  assert.equal(gate().pend, undefined);

  const j = await team(t);
  const id = await gated(j);
  commit(j.root, "api", "api/a.ts");
  j.fail.hold = (text) => (text.includes("Check, by running") ? Promise.reject(new Error("no connection")) : undefined);
  await assert.rejects(j.say("api", id), /no connection/);
  j.fail.hold = undefined;
  const reviews = j.board().rows().filter((r) => r.id !== id && r.status.startsWith("open"));
  assert.deepEqual(reviews, [], "the request that went out was withdrawn");
  await j.say("api", id);
  for (const seat of ["web", "ops"]) await answer(j, seat);
  assert.match(j.toSup().at(-1)!.text, /Gate passed/);
});


// Only a shown point blocks, and the second look follows the size of the fix.
const must = (point: string, extra: object = {}) => ({ must_fix: [{ point, shown: "ran the login: got 200, should get 401", ...extra }] });

test("a point that does not say how it was seen is asked for once, then counts as a note that all can see", async (t) => {
  const { k, id, gate } = await beside(t);
  const sub = asked(k, "web"), points = { must_fix: ["Login takes any password", { point: "A wrong name crashes", shown: "POST x: 500, should be 401" }, { point: "Slow", shown: "  " }] };
  await assert.rejects(k.raw("web", sub, points), /do not say how you saw the fault:\n1\. Login takes any password\n3\. Slow\nReport again with every point/);
  assert.deepEqual([gate().found, toSeat(k, "api").length], [undefined, 1], "nothing is recorded");
  assert.match(await k.raw("web", sub, points), /1 must fix, 2 notes \(2 of them not shown\)/);
  const [path] = gate().found!;
  assert.equal(readFileSync(join(k.root, path), "utf8"), "<!-- capsule: numbered points -->\nA-001-F1: A wrong name crashes\n    Shown: POST x: 500, should be 401\nA-001-F2: NOTE: (not shown) Login takes any password\nA-001-F3: NOTE: (not shown) Slow\n");
  await answer(k, "ops");
  assert.match(toSeat(k, "api").at(-1)!.text, new RegExp(path));
  await k.say("api", id, { result: "F1: fixed" });
  await answer(k, "web");
  await answer(k, "ops");
  assert.match(k.toSup().at(-1)!.text, new RegExp(`Points counted as notes, not blocking, because they were not shown: see ${path}`));
});

/** The next assignment message of `seat`, where Capsule's lines for it arrive. */
async function nextFor(k: Awaited<ReturnType<typeof team>>, seat: string) {
  await k.call(k.sup, "assign", { seat, summary: "Next", ask: "Next thing" });
  return toSeat(k, seat).at(-1)!.text;
}

test("points that were not shown reach the author on a pass, in the fix request and at a stop", async (t) => {
  const bare = { must_fix: "Bad name" };
  const file = async (b: Awaited<ReturnType<typeof beside>>) => {
    const sub = asked(b.k, "web");
    await assert.rejects(b.k.raw("web", sub, bare));
    await b.k.raw("web", sub, bare);
    return b.gate().notes!.at(-1)!;
  };

  const passed = await beside(t), note = await file(passed);
  await answer(passed.k, "ops");
  assert.match(await nextFor(passed.k, "api"), new RegExp(`from capsule \\(A-001\\): Points counted as notes, not blocking, because they were not shown: see ${note}`));

  const b = await beside(t), downgraded = await file(b);
  const line = new RegExp(`Points counted as notes, not blocking, because they were not shown: see ${downgraded}`);
  await b.k.say("ops", asked(b.k, "ops"), must("crash"));
  assert.match(toSeat(b.k, "api").at(-1)!.text, line);
  commit(b.k.root, "api", "api/fix.ts");
  await b.k.say("api", b.id, { result: "F2: fixed" });
  await answer(b.k, "web");
  await b.k.say("ops", asked(b.k, "ops"), must("still crashes"));
  assert.ok(b.gate().stop);
  assert.match(b.k.toSup().at(-1)!.text, line);
  assert.match(await nextFor(b.k, "api"), line);
});

test("with no point shown the review passes; a quoted passage with its source is shown", async (t) => {
  const one = await beside(t), sub = asked(one.k, "web");
  await assert.rejects(one.k.raw("web", sub, { must_fix: "Bad name" }), /do not say how you saw/);
  await one.k.raw("web", sub, { must_fix: "Bad name" });
  await answer(one.k, "ops");
  assert.equal(one.gate().stage, "passed");
  assert.match(one.k.toSup().at(-1)!.text, /Gate passed .*not shown/);
  const two = await beside(t);
  await two.k.raw("web", asked(two.k, "web"), { must_fix: [{ point: "Wrong limit", shown: "README.md says \"up to 5\"; api/a.ts:1 stops at 3; it should say 3" }] });
  await answer(two.k, "ops");
  assert.equal(two.gate().stage, "work");
  assert.equal(blocking(two.k.board(), two.gate().found![0]), true);
});

test("a review without a gate asks for the same, and its report tells the two apart", async (t) => {
  const x = await team(t);
  await x.call(x.sup, "assign", { seat: "web", type: "review", summary: "Look", ask: "Review api" });
  await assert.rejects(x.raw("web", "A-001", { must_fix: "Bad name" }), /do not say how you saw/);
  await x.raw("web", "A-001", { must_fix: ["Bad name", { point: "Crash", shown: "ran it: 500, should be 200" }] });
  assert.match(x.toSup().at(-1)!.text, /Must fix: Crash \(shown: ran it: 500, should be 200\)\nNotes: \(not shown\) Bad name/);
});

/** Both asked, the review and the check as given, then the author reports a fix of that size. */
async function fixedAs(t: TestContext, fix_size: string | undefined, review: object, check: object = { must_fix: "none" }, more: { result?: string; commit?: boolean; files?: string[] } = {}) {
  const b = await beside(t);
  await b.k.say("web", asked(b.k, "web"), review);
  await b.k.say("ops", asked(b.k, "ops"), check);
  assert.match(toSeat(b.k, "api").at(-1)!.text, /Give fix_size: small, wording \(no change of behaviour\) or large\./);
  const before = counts(b.k);
  if (more.commit !== false) for (const file of more.files ?? ["api/notes.md"]) commit(b.k.root, "api", file);
  const told = await b.k.say("api", b.id, { result: more.result ?? "F1: fixed, F2: fixed", ...(fix_size ? { fix_size } : {}) });
  return { ...b, told, again: counts(b.k).map((n, i) => n - before[i]), request: () => toSeat(b.k, "web").at(-1)!.text };
}

test("a small fix is looked at alone; a large one, no size, or an unanswered finding get a full look", async (t) => {
  const small = await fixedAs(t, "small", must("crash"));
  const fix = git(small.k.root, null, "rev-parse", "--short", "HEAD").stdout.toString().trim();
  assert.deepEqual(small.again, [1, 1], "the check runs again after a new commit");
  assert.match(small.request(), new RegExp(`Ask: Review only the fix by api for A-001: commit ${fix}\\.[\\s\\S]*Look at nothing else\\.`));
  for (const [size, result] of [["large", undefined], [undefined, undefined], ["small", "I changed things"], ["wording", "I changed things"]] as const) {
    const full = await fixedAs(t, size, must("crash"), undefined, { result });
    assert.match(full.request(), /Ask: Review commits \w+, \w+ \(newest \w+\) by api for A-001/, `${size} ${result}`);
  }
  const none = await fixedAs(t, "wording", must("crash"), undefined, { commit: false });
  assert.match(none.request(), /Ask: Review commit/, "nothing was changed, so the size says nothing");
});

test("a fix called wording is looked at again unless every file it changed is documentation", async (t) => {
  for (const [files, again] of [[["api/a.md", "api/b.rst"], [0, 0]], [["api/a.md", "api/fix.ts"], [1, 1]], [["api/requirements.txt"], [1, 1]], [["api/data.bin"], [1, 1]], [["api/page.mdx"], [1, 1]]] as const) {
    const f = await fixedAs(t, "wording", must("a typo"), undefined, { files: [...files] });
    assert.deepEqual(f.again, again, files.join());
  }
  const lost = await fixedAs(t, "wording", must("a typo"), undefined, { result: "F1: could not reproduce", commit: false });
  assert.deepEqual(lost.again, [1, 0], "nothing was changed, so the reviewer is asked");

  const k = await team(t);
  commit(k.root, "api", "api/code.ts");
  git(k.root, "api", "mv", "api/code.ts", "api/code.md");
  git(k.root, "api", "commit", "-q", "-m", "rename");
  assert.equal(onlyDocs(k.root, ["HEAD"]), false, "code renamed to documentation");
  for (const unknown of [[], ["0".repeat(40)]]) assert.equal(onlyDocs(k.root, unknown), false);

  const changed = (file: string, content: string | Buffer) => {
    writeFileSync(join(k.root, file), content);
    git(k.root, "api", "add", file);
  };
  const committed = () => {
    git(k.root, "api", "commit", "-q", "-m", "x");
    return onlyDocs(k.root, ["HEAD"]);
  };
  changed("api/notes.md", "text\n");
  assert.equal(committed(), true, "ordinary text");
  changed("api/binary.md", Buffer.from([0, 1, 2]));
  assert.equal(committed(), false, "a binary file");
  git(k.root, "api", "config", "diff.ignoreSubmodules", "all");
  changed("api/notes.md", "more\n");
  git(k.root, "api", "update-index", "--add", "--cacheinfo", `160000,${git(k.root, null, "rev-parse", "HEAD").stdout.toString().trim()},api/vendor.md`);
  assert.equal(committed(), false, "another repository that git's settings hide");
});

test("evidence counts in shown, in the point's text and in JSON; broken JSON keeps the finding", () => {
  const read = (v: Parameters<typeof mustPoints>[0]) => mustPoints(v).map((p) => [p.text, evidenced(p)]);
  const seen = "POST x gave 500";
  assert.deepEqual(read([{ point: "Crash", shown: seen }]), [["Crash", true]]);
  for (const text of [`Crash. Shown: ${seen}`, `Crash — **Shown**: ${seen}`, `Crash (shown: ${seen})`, `- Crash\n  Shown: ${seen}`, `Crash\nShown: ${seen}`]) assert.deepEqual(mustPoints(text).map(evidenced), [true], text);
  assert.deepEqual(read(JSON.stringify([{ point: "Crash", shown: seen }, { point: "Slow" }])), [["Crash", true], ["Slow", false]]);
  assert.deepEqual(read(JSON.stringify({ point: "Crash", shown: [seen, "twice"] })), [["Crash", true]]);
  assert.deepEqual(read([JSON.stringify({ point: "Crash", shown: seen })]), [["Crash", true]]);
  assert.deepEqual(read('[{"point": "Crash", "shown": "x"'), [['[{"point": "Crash", "shown": "x"', false]]);
  assert.deepEqual(read('{"status": 500}'), [['{"status": 500}', false]]);
  for (const text of [`Crash: Shown: ${seen}`, `Crash\nShown:\n ${seen},\n expected 200.`, `Crash\n  Shown:\n    ${seen}`]) assert.deepEqual(mustPoints(text).map(evidenced), [true], text);
  assert.deepEqual(read("Crash\nShown:\nSlow"), [["Crash Shown:", false], ["Slow", false]], "an empty block takes nothing that is not indented");
  assert.deepEqual(read(`Crash\nShown:\n ${seen}\nSlow`), [[`Crash Shown: ${seen}`, true], ["Slow", false]]);
  for (const text of ["Crash", "The total is not shown: it stays 0", "Crash. Shown:", "Crash: Shown:", "Crash (shown: )"]) assert.deepEqual(mustPoints(text).map(evidenced), [false], text);
});

test("a gated reviewer's point without evidence reaches the supervisor with its question", async (t) => {
  const { k } = await beside(t);
  const report = { assignment: asked(k, "web"), status: "needs_input", result: "scope unclear", question: "Is login in scope?", must_fix: "Login takes any password", nothing_learned: "x" };
  await assert.rejects(k.call(k.seat("web"), "report", report), /do not say how you saw the fault/);
  await k.call(k.seat("web"), "report", report);
  assert.match(k.toSup().at(-1)!.text, /Notes: [^\n]*Login takes any password; saved in \.team\/out\//);
});

test("a fix of wording is not looked at again, and the supervisor is told and can send it back", async (t) => {
  const w = await fixedAs(t, "wording", must("a typo in the message"));
  assert.match(w.told, /No second look, as you call the fix wording only/);
  assert.deepEqual([w.again, w.gate().stage], [[0, 0], "passed"]);
  const head = git(w.k.root, null, "rev-parse", "--short", "HEAD").stdout.toString().trim();
  assert.match(w.k.toSup().at(-1)!.text, new RegExp(`Gate passed on ${head} without a second look\\. Not asked again: review by web and check by ops, as api calls the fix wording only and it changed only documentation\\. For a look anyway, assign web and ops a review \\(type review\\) of commits \\w+, ${head}\\.`));
  assert.match(lines(w.k).join(), /passed/);
  await w.k.call(w.k.sup, "assign", { seat: "api", follow_up: w.id, summary: "more", ask: "It changes behaviour", cause: "seat_mistake" });
  commit(w.k.root, "api", "api/more.ts");
  await w.k.say("api", w.id, { fix_size: "wording" });
  assert.match(toSeat(w.k, "web").at(-1)!.text, /Ask: Review commit/, "after a follow_up the look is a full one");
});

test("a check that failed runs again on a fix of wording, and a point marked look_again brings its reviewer back", async (t) => {
  const c = await fixedAs(t, "wording", must("a typo"), must("the test fails"));
  assert.deepEqual([c.again, c.gate().stage], [[0, 1], "check"]);
  assert.match(gateView(c.k.board()).lines.map((l) => `${l.kind} ${l.text ?? ""}`).join(), /review not asked again: wording only/);
  await answer(c.k, "ops");
  assert.match(c.k.toSup().at(-1)!.text, /Gate passed on \w+: check\. Not asked again: review by web/);
  const view = () => gateView(c.k.board()).lines.map((l) => `${l.kind} ${l.state} ${l.text ?? ""}`.trim());
  assert.deepEqual(view(), ["review passed not asked again: wording only", "check passed"], "the passed gate still tells them apart");
  const l = await fixedAs(t, "wording", must("the message must name the file", { look_again: true }));
  assert.deepEqual(l.again, [1, 0]);
  assert.match(l.request(), /Review only the fix/);
  assert.equal(l.gate().stage, "review");
  await answer(l.k, "web");
  assert.equal(l.gate().stage, "passed");
});

test("with one step only, wording passes a review and runs a failed check again", async (t) => {
  for (const kind of ["review", "check"] as const) {
    const k = await team(t), seat = kind === "review" ? "web" : "ops";
    await k.call(k.sup, "assign", { seat: "api", summary: "Login", ask: "Add login", [kind]: seat });
    commit(k.root, "api", "api/a.ts");
    await k.say("api", "A-001");
    await k.say(seat, asked(k, seat), must("a typo"));
    commit(k.root, "api", "api/fix.md");
    await k.say("api", "A-001", { result: "F1: fixed", fix_size: "wording" });
    assert.equal(gateOf(k.board(), "A-001")!.stage, kind === "review" ? "passed" : "check", kind);
  }
});

test("a disputed finding brings its member back, whatever the size says", async (t) => {
  const m = await fixedAs(t, "wording", must("a typo"), undefined, { result: "F1: disputed — it is right" });
  assert.deepEqual([m.again, m.gate().stage], [[1, 0], "review"]);
  const w = await fixedAs(t, "wording", { must_fix: [...must("a typo").must_fix, ...must("a crash").must_fix] }, undefined, { result: "F1: fixed, F2: disputed — meant so" });
  assert.match(w.request(), /Ask: Review only the fix[\s\S]*did not answer A-001-F2 as fixed[\s\S]*Look at nothing else/);
  // Review and check: the check that passed stays out, and a disputed check finding narrows the check.
  const c = await fixedAs(t, "wording", must("a typo"), must("the test fails"), { result: "F1: fixed, F2: won't fix" });
  assert.deepEqual(c.again, [0, 1]);
  assert.match(toSeat(c.k, "ops").at(-1)!.text, /Check, by running what can show it, only the fix[\s\S]*did not answer A-001-F2 as fixed/);
  // A team without commits, a dispute alone.
  const b = await beside(t);
  await b.k.say("web", asked(b.k, "web"), must("a typo"));
  await b.k.say("ops", asked(b.k, "ops"), { must_fix: "none" });
  const before = counts(b.k);
  await b.k.say("api", b.id, { result: "F1: disputed", fix_size: "wording" });
  assert.deepEqual([counts(b.k).map((n, i) => n - before[i]), b.gate().stage], [[1, 0], "review"]);
});

test("only a clear 'fixed' counts", async (t) => {
  const b = await beside(t);
  await b.k.say("web", asked(b.k, "web"), { must_fix: [...must("one").must_fix, ...must("two").must_fix] });
  await b.k.say("ops", asked(b.k, "ops"), { must_fix: "none" });
  const open = (text: string) => notFixed(b.k.board(), b.id, text).map((d) => d.key.replace(/.*-/, "")).join();
  for (const ok of ["F1: fixed, F2: fixed", "Fixed F1, F2", "F1-F2 done", "F1, F2: fixed — the text now says it", "A-001-F1: fixed — added\nA-001-F2: fixed, as F1"]) assert.equal(open(ok), "", ok);
  for (const [text, keys] of [["F1: fixed, F2: disputed", "F2"], ["F1: fixed, F2: won't fix", "F2"], ["F1 fixed and F2 disputed", "F1,F2"], ["F1: fixed\nF2: partly fixed", "F2"],
    ["F1: fixed\nF2: nothing changed", "F2"], ["F1: fixed, F2: will be fixed later", "F2"], ["F1, F2: disputed", "F1,F2"], ["F1: fixed", "F2"]]) assert.equal(open(text), keys, text);
});


test("a review that passes with only notes reads as passed with notes, until a later round without any", async (t) => {
  const { k, id, gate } = await beside(t);
  const sub = asked(k, "web");
  await k.say("web", sub, { notes: "rename x" });
  await answer(k, "ops");
  assert.equal(gate().stage, "passed");
  assert.match(k.board().rows().find((r) => r.id === sub)!.status, /^closed: passed, with notes in \.team\/out\/A-001-review/);
  const view = () => gateView(k.board()).lines.map((l) => `${l.kind} ${l.state} ${l.text ?? ""}`.trim());
  assert.deepEqual(view(), ["review passed passed, with notes", "check passed"]);
  assert.match(await k.say("web", sub, { notes: "rename x" }), /Already recorded/);
  await k.call(k.sup, "assign", { seat: "api", follow_up: id, summary: "more", ask: "Also this", cause: "seat_mistake" });
  commit(k.root, "api", "api/more.ts");
  await k.say("api", id);
  await answer(k, "web");
  await answer(k, "ops");
  assert.deepEqual(view(), ["review passed", "check passed"]);
});
