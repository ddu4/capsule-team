// Done is a claim, and nothing new: what Capsule asks before work counts as finished (server/finish.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { emptyLedger } from "../server/core/ledger.ts";
import { askLong, claimOf, openSentence } from "../server/finish.ts";
import { reflogEnv, SCAN } from "../server/git.ts";
import { paseoLocal, setWork, workOf } from "../server/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

async function team(t: TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  const assign = (extra: object = {}, seat = "api") => x.call(sup, "assign", { seat, summary: "s", ask: "Do it", ...extra });
  const report = (id: string, extra: object = {}, seat = "api") => x.call(x.seat(seat), "report", { assignment: id, result: "Looked", nothing_learned: "routine", ...extra });
  const close = (id: string, extra: object = {}) => x.call(sup, "close", { assignment: id, ...extra });
  const status = (id: string) => board().rows().find((r) => r.id === id)!.status;
  const told = () => x.sent.filter((s) => s.to === "supervisor").at(-1)!.text;
  let n = 0;
  const commit = () => {
    const path = `api/f${n++}.ts`;
    write(join(x.root, path), path);
    const git = (...args: string[]) => spawnSync("git", ["-C", x.root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, ...reflogEnv("api") } });
    git("add", path);
    git("commit", "-q", "-m", path);
  };
  return { ...x, sup, board, assign, report, close, status, told, commit };
}

test("a close is asked back once when the report says it is not finished; the second goes through and the task says so", async (t) => {
  const k = await team(t);
  await k.assign();
  await k.report("A-001", { status: "blocked", checks: "npm test: not possible" });
  await assert.rejects(k.close("A-001"), /Not closed yet: A-001: its report says it is not finished \(status blocked\)\. What was run, and what came out\?/);
  assert.equal(k.status("A-001"), "blocked");
  assert.match(await k.close("A-001", { note: "as far as it goes" }), /A-001 closed/);
  assert.equal(k.status("A-001"), "done: closed with: not finished; as far as it goes");
});

test("a done report without the checks field is sent back once, before anything is saved; the second goes through", async (t) => {
  const k = await team(t);
  await k.assign({ acceptance: ["a", "b", "c"] });
  const sent = k.sent.length, board = readFileSync(join(k.root, ".team/board.md"), "utf8");
  const learned = { decisions: [{ choice: "Cookies", why: "simple" }], nothing_learned: undefined };
  await assert.rejects(k.report("A-001", learned), /3 checks were agreed for A-001 and this report has no checks field.*with checks: what was run and what came out/);
  assert.equal(k.sent.length, sent);
  assert.equal(readFileSync(join(k.root, ".team/board.md"), "utf8"), board);
  assert.equal(existsSync(join(k.root, ".team/out/A-001-api.md")), false);
  assert.equal(workOf(k.board(), "A-001").said, undefined);
  assert.match(await k.report("A-001", learned), /API-DEC-001/);
  await assert.rejects(k.close("A-001"), /3 checks were agreed and its report lists none/);
  // A follow-up is a new request: asked about again.
  await k.assign({ follow_up: "A-001", ask: "Again" });
  await assert.rejects(k.report("A-001", { checks: "  " }), /no checks field/);
  await k.report("A-001", { checks: "npm test: 4 passed" });
});

test("an explicit none, a report that is not done, and work without agreed checks are not sent back", async (t) => {
  const k = await team(t);
  await k.assign({ acceptance: ["a"] });
  await k.report("A-001", { checks: "none" });
  await k.assign({ acceptance: ["a"] });
  await k.report("A-002", { status: "blocked" });
  await k.assign();
  await k.report("A-003");
});

test("agreed checks and a report that lists none: asked back once, kept over a follow-up; a report with checks closes at once", async (t) => {
  const k = await team(t);
  await k.assign({ acceptance: ["npm test passes", "the page loads"] });
  await k.report("A-001", { checks: "None." });
  await assert.rejects(k.close("A-001"), /2 checks were agreed and its report lists none.*"closed with: no checks listed"/s);
  await k.assign({ follow_up: "A-001", ask: "Run them" });
  await k.report("A-001", { checks: "none run" });
  await assert.rejects(k.close("A-001"), /report lists none/);
  await k.close("A-001");
  assert.equal(k.status("A-001"), "done: closed with: no checks listed");

  await k.assign({ acceptance: ["npm test passes"] });
  await k.report("A-002", { checks: "npm test: 4 passed" });
  await k.close("A-002");
  assert.equal(k.status("A-002"), "done");
  // Nothing agreed, nothing listed: no question.
  await k.assign();
  await k.report("A-003");
  await k.close("A-003");
  assert.equal(k.status("A-003"), "done");
});

test("words like 'not run' only show the sentence to the supervisor", async (t) => {
  const k = await team(t);
  await k.assign({ acceptance: ["npm test passes"] });
  await k.report("A-001", { result: "Route added. The browser test was not run.", checks: "npm test: 4 passed, 0 skipped" });
  assert.match(k.told(), /Left open, by its own words: “The browser test was not run\.”/);
  await k.close("A-001");
  assert.equal(k.status("A-001"), "done");
  assert.equal(openSentence("npm test: 4 passed, 0 skipped", "No tests were skipped."), undefined);
  assert.equal(openSentence("3 tests skipped"), "3 tests skipped");
});

test("cancelling is never refused, and an assignment stored with nothing agreed or claimed still closes", async (t) => {
  const k = await team(t);
  await k.assign({ acceptance: ["a"] });
  await k.report("A-001", { status: "needs_input", question: "?" });
  await k.close("A-001", { outcome: "cancelled" });
  assert.match(k.status("A-001"), /^cancelled/);
  // A stored assignment with only a revision, a depth and a base: nothing on what was agreed or claimed.
  await k.assign({ acceptance: ["a"] });
  await k.report("A-002", { status: "blocked" });
  const { revision, depth, base } = workOf(k.board(), "A-002");
  setWork(k.board(), "A-002", { revision, depth, base });
  await k.close("A-002");
  assert.equal(k.status("A-002"), "done");
});

test("a required review holds, and the question about checks comes after it", async (t) => {
  const k = await team(t);
  await k.assign({ acceptance: ["a"], review: "web" });
  k.commit();
  await k.report("A-001", { checks: "none" });
  await assert.rejects(k.close("A-001"), /Only the user can skip it|Wait for the result/);
  assert.equal(workOf(k.board(), "A-001").asked, undefined);
  const review = /\[assignment: (A-\d+) /.exec(k.sent.filter((s) => s.to === "web").at(-1)!.text)![1];
  await k.report(review, { must_fix: "none" }, "web");
  await assert.rejects(k.close("A-001"), /Not closed yet: A-001: 1 check was agreed/);
  await k.close("A-001");
  assert.match(k.status("A-001"), /^done: closed with: no checks listed/);
});

const NOTHING = /2 done reports in a row by api with no commit found and nothing in the finding fields; the result may be in the report's text\. What did the last two rounds bring\?/;

test("two reports without a commit or finding are asked about once; a commit or a finding starts the count over", async (t) => {
  const k = await team(t);
  k.commit();
  const round = async (commit = false, extra: object = {}, how: object = {}) => {
    const id = `A-${String(k.board().rows().length + 1).padStart(3, "0")}`;
    await k.assign(how);
    if (commit) k.commit();
    await k.report(id, extra);
    return NOTHING.test(k.told()) || /reports in a row/.test(k.told());
  };
  assert.equal(await round(), false);
  assert.equal(await round(), true);
  assert.match(k.told(), NOTHING);
  // Once: the third says nothing more. A restart keeps that, as it is in the team's files.
  assert.equal(await round(), false);
  k.restart();
  assert.equal(await round(), false);
  assert.equal(await round(true), false);
  assert.equal(await round(), false);
  // A question is answered in words, so a consult is no round at all.
  assert.equal(await round(false, {}, { type: "consult" }), false);
  assert.equal(await round(false, { must_fix: [{ point: "the retry can run twice", shown: "ran it twice: two rows, expected one" }] }, { type: "review" }), false);
  assert.equal(await round(), false);
  assert.equal(await round(), true);
});

test("two measurements told only in the report's text are not called 'no finding'", async (t) => {
  const k = await team(t);
  k.commit();
  await k.assign();
  await k.report("A-001", { result: "Endpoint /a: 49 of 50 succeeded" });
  await k.assign();
  await k.report("A-002", { result: "Endpoint /b: 40 of 50 failed with 503" });
  assert.match(k.told(), NOTHING);
  assert.doesNotMatch(k.told(), /brought no|no finding\b/);
});

test("commits on another branch or in a worktree the member made itself count, and the report line names them", async (t) => {
  const k = await team(t);
  k.commit();
  const git = (dir: string, by: string | undefined, ...args: string[]) => {
    const { GIT_REFLOG_ACTION: _, ...env } = process.env;
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env: { ...env, ...(by ? reflogEnv(by) : {}) } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const branch = join(k.root, ".wt/branch"), loose = join(k.root, ".wt/loose");
  git(k.root, undefined, "worktree", "add", "-q", "-b", "0.19", branch);
  git(k.root, undefined, "worktree", "add", "-q", "--detach", loose);
  let n = 0;
  const commitIn = (dir: string, by?: string) => { git(dir, by, "commit", "-q", "--allow-empty", "-m", `work ${n++}`); return git(dir, undefined, "rev-parse", "--short=7", "HEAD"); };
  const round = async (work?: () => void) => {
    const id = `A-${String(k.board().rows().length + 1).padStart(3, "0")}`;
    await k.assign();
    work?.();
    await k.report(id);
    return /reports in a row/.test(k.told());
  };
  for (const dir of [branch, loose, branch]) {
    let sha = "";
    assert.equal(await round(() => { sha = commitIn(dir, "api"); }), false);
    assert.match(k.told(), new RegExp(`commits: none; on other branches or worktrees: ${sha}`));
  }
  // Somebody's commit without a mark: Capsule cannot tell, so the round does not count, however many there are.
  for (let i = 0; i < 3; i++) assert.equal(await round(() => { commitIn(branch); }), false);
  // Another member's commit is not this one's: it truly brought nothing, and is asked at the second such round.
  assert.equal(await round(() => { commitIn(branch, "web"); }), false);
  assert.equal(await round(), true);
  assert.match(k.told(), NOTHING);
  assert.match(k.told(), /commits: none ·/);
});

test("a report that says itself there are no checks lists none", async (t) => {
  const k = await team(t);
  for (const [i, checks] of ["No checks.", "none run", "No tests were run."].entries()) {
    const id = `A-00${i + 1}`;
    await k.assign({ acceptance: ["npm test passes"] });
    await k.report(id, { checks });
    await assert.rejects(k.close(id), /1 check was agreed and its report lists none/, checks);
    await k.close(id);
  }
  assert.equal(claimOf("done", "no checks failed: 12 passed").noChecks, undefined);
  assert.equal(claimOf("done", "none of the 12 tests failed").noChecks, undefined);
});

/** A team in a git repository with one commit; `round` is one assignment and its done report, true if Capsule asked then. */
async function rounds(t: TestContext) {
  const k = await team(t);
  k.commit();
  const git = (args: string[], by?: string) => {
    const { GIT_REFLOG_ACTION: _, ...env } = process.env;
    const r = spawnSync("git", ["-C", k.root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env: { ...env, ...(by ? reflogEnv(by) : {}) } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const asked = () => k.sent.filter((s) => s.to === "supervisor" && /reports in a row/.test(s.text)).length;
  const round = async (work?: () => unknown, extra: object = {}) => {
    const id = `A-${String(k.board().rows().length + 1).padStart(3, "0")}`;
    await k.assign();
    await work?.();
    const before = asked();
    await k.report(id, extra);
    return asked() > before;
  };
  return { ...k, git, round, asked };
}

test("a report sent again is not another round", async (t) => {
  const k = await rounds(t);
  await k.assign();
  await k.report("A-001");
  await k.report("A-001");
  assert.equal(k.asked(), 0);
  // Nor after a report that brought a commit, which the second sending no longer sees.
  await k.assign();
  k.commit();
  await k.report("A-002");
  await k.report("A-002");
  assert.equal(await k.round(), false);
  assert.equal(await k.round(), true);
});

test("a report Capsule cannot judge ends the row", async (t) => {
  const k = await rounds(t);
  let n = 0;
  const unmarked = () => k.git(["commit", "-q", "--allow-empty", "-m", `hand ${n++}`]);
  assert.equal(await k.round(), false);
  assert.equal(await k.round(unmarked), false);
  assert.equal(await k.round(), false);
  assert.equal(await k.round(undefined, { status: "blocked" }), false);
  assert.equal(await k.round(), false);
  assert.equal(await k.round(), true);
});

test("a commit without a member's mark is seen however it was made", async (t) => {
  const k = await rounds(t);
  const main = k.git(["symbolic-ref", "--short", "HEAD"]);
  k.git(["checkout", "-q", "-b", "side"]);
  write(join(k.root, "side.txt"), "side");
  k.git(["add", "side.txt"]);
  k.git(["commit", "-q", "-m", "side"], "web");
  k.git(["checkout", "-q", "-b", "topic", main]);
  write(join(k.root, "topic.txt"), "topic");
  k.git(["add", "topic.txt"]);
  k.git(["commit", "-q", "-m", "topic"], "web");
  k.git(["checkout", "-q", main]);
  k.commit();
  const ways: [string, () => unknown][] = [
    ["cherry-pick", () => k.git(["cherry-pick", "side"])],
    ["revert", () => k.git(["revert", "--no-edit", "HEAD"])],
    ["rebase", () => { k.git(["checkout", "-q", "topic"]); k.git(["rebase", "-q", main]); k.git(["checkout", "-q", main]); }],
    ["am", () => {
      write(join(k.root, ".wt/p.patch"), `${k.git(["format-patch", "-1", "--stdout", "side"])}\n`);
      k.git(["reset", "-q", "--hard", "HEAD~2"]);
      // Otherwise, within one second, `am` makes the very commit that the reset took away, and nothing is new.
      spawnSync("sleep", ["1.1"]);
      k.git(["am", "-q", ".wt/p.patch"]);
    }],
  ];
  for (const [name, way] of ways) {
    assert.equal(await k.round(undefined, { status: "blocked" }), false);
    assert.equal(await k.round(), false, name);
    assert.equal(await k.round(way), false, name);
    assert.equal(await k.round(), false, name);
  }
});

test("a commit behind thousands of newer reflog entries is found; a look that is cut off says nothing", async (t) => {
  const k = await rounds(t);
  const bury = () => {
    const head = k.git(["rev-parse", "HEAD"]);
    const r = spawnSync("git", ["-C", k.root, "update-ref", "--create-reflog", "--stdin"], { input: Array.from({ length: 2005 }, (_, i) => `create refs/heads/z/${i} ${head}\n`).join("") });
    assert.equal(r.status, 0);
  };
  assert.equal(await k.round(), false);
  assert.equal(await k.round(() => { k.commit(); bury(); }), false);
  const most = SCAN.entries;
  t.after(() => { SCAN.entries = most; });
  SCAN.entries = 100;
  assert.equal(await k.round(), false);
  assert.equal(await k.round(), false);
  assert.equal(k.asked(), 0);
});

test("without a reflog for what was committed Capsule does not ask", async (t) => {
  const k = await rounds(t);
  const off = () => {
    k.git(["config", "core.logAllRefUpdates", "false"]);
    rmSync(join(k.root, ".git/logs"), { recursive: true });
    k.git(["commit", "-q", "--allow-empty", "-m", "unseen"]);
  };
  assert.equal(await k.round(), false);
  assert.equal(await k.round(off), false);
  k.git(["config", "core.logAllRefUpdates", "true"]);
  k.commit();
  assert.equal(await k.round(), false);
  // Also one branch without one: its tip is in no reflog.
  assert.equal(await k.round(() => {
    const tree = k.git(["write-tree"]), sha = k.git(["commit-tree", tree, "-m", "plumbing"]);
    k.git(["-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/nolog", sha]);
  }), false);
  assert.equal(await k.round(), false);
});

test("an open assignment that was asked about stays on the list however many come after it", async (t) => {
  const k = await team(t);
  await k.assign();
  await k.assign({}, );
  k.board().updateLocal((l) => { (l.paseo as { asked_long?: string[] }).asked_long = ["A-001", ...Array.from({ length: 49 }, (_, i) => `A-9${i}`)]; });
  const ledger = emptyLedger();
  ledger.jobs["A-002"] = { nano: 0, workedMs: 3 * 3_600_000, unpriced: 0 };
  write(join(k.root, ".team/run/metrics.json"), JSON.stringify(ledger));
  await askLong(k.paseo, k.compactor, k.root, "api");
  const list = paseoLocal(k.board())!.asked_long!;
  assert.deepEqual([list.includes("A-001"), list.includes("A-002"), list.length <= 51], [true, true, true]);
});

test("work with three hours on it is asked about once, stops nobody, and is not asked again after a restart", async (t) => {
  const k = await team(t);
  await k.assign();
  const worked = (ms: number) => {
    const ledger = emptyLedger();
    ledger.jobs["A-001"] = { nano: 0, workedMs: ms, unpriced: 0 };
    mkdirSync(join(k.root, ".team/run"), { recursive: true });
    writeFileSync(join(k.root, ".team/run/metrics.json"), JSON.stringify(ledger));
  };
  const asked = () => k.sent.filter((s) => /has had 3 hours of work/.test(s.text));
  worked(3 * 3_600_000 - 1);
  await askLong(k.paseo, k.compactor, k.root, "api");
  assert.equal(asked().length, 0);
  worked(3 * 3_600_000);
  const toApi = k.sent.filter((s) => s.to === "api").length;
  await askLong(k.paseo, k.compactor, k.root, "api");
  await askLong(k.paseo, k.compactor, k.root, "api");
  await askLong(k.paseo, k.restart().compactor, k.root, "api");
  assert.deepEqual(asked().map((s) => s.to), ["supervisor"]);
  assert.match(asked()[0].text, /^\[notice: A-001\].*A-001 \(api\).*What did the last two rounds bring\? If nothing new, tell the user instead of starting a third\./);
  assert.equal(k.status("A-001"), "open");
  assert.equal(k.sent.filter((s) => s.to === "api").length, toApi);
  assert.deepEqual(paseoLocal(k.board())!.asked_long, ["A-001"]);
});
