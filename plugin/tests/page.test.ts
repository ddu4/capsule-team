// The team page: made without a model from what the plugin records, for the supervisor and the user.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { fit, PAGE_MAX, pageAfter, pageText, pageView, teamPage, type Item } from "../server/page.ts";
import { adopt, FILES, request, setUp, TEAMS } from "./paseo.ts";

const minutes = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

/** api and web under a supervisor, with what each member's timeline shows. */
async function team(t: TestContext) {
  const x = setUp(t);
  const turns = new Map<string, any[]>();
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  (x.paseo.agents as any).ref = (id: string) => ({ ...ref(id), timeline: { refetch: async () => ({ entries: turns.get(id) ?? [] }) } });
  await x.create();
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  const sources = { paseo: x.paseo, approvals: x.approvals, watch: x.watch, compactor: x.compactor };
  const page = () => teamPage(sources, board(), x.root);
  const assign = (seat: string, ask: string, more: object = {}) => x.call(sup, "assign", { seat, summary: ask, ask, ...more });
  const report = (seat: string, id: string, extra: { must_fix?: string } & Record<string, unknown> = {}) => x.call(x.seat(seat), "report", { assignment: id, status: "done", result: "ok", nothing_learned: "routine", ...extra,
    ...(extra.must_fix && extra.must_fix !== "none" ? { must_fix: [{ point: extra.must_fix, shown: "seen" }] } : {}) });
  /** A member in the middle of a turn that started `since` minutes ago. */
  const running = (seat: string, since: number, calls: { status: string; ago: number; command?: string }[]) => {
    const agent = x.seat(seat);
    agent.status = "running";
    mkdirSync(join(x.root, ".team/run"), { recursive: true });
    writeFileSync(join(x.root, ".team/run/watch.json"), JSON.stringify({ silent: {}, stuck: [], ranAt: { [agent.id]: Date.now() - since * 60_000 } }));
    turns.set(agent.id, calls.map((c, i) => ({ timestamp: minutes(c.ago), item: { type: "tool_call", callId: `c${i}`, name: "bash", status: c.status, detail: { type: "shell", command: c.command ?? "npm test" } } })));
    return agent;
  };
  return { ...x, sup, board, sources, page, assign, report, running };
}

test("a busy team gets one page with what is stuck, waiting, only said and coming back", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.assign("web", "Draw the page");
  await k.report("web", "A-002");
  await k.assign("web", "Fix the button", { of: "a-002" });
  k.running("api", 30, [{ status: "running", ago: 20, command: "npm run e2e" }, { status: "failed", ago: 15, command: "make a" }, { status: "failed", ago: 14, command: "make b" }, { status: "failed", ago: 13, command: "make c" }]);
  const page = await k.page(), text = pageText(page);
  assert.match(text, /^Team page\nStuck:\n/);
  assert.match(text, /api has had the command `npm run e2e` running for 20 min on A-001 "Add login"/);
  assert.match(text, /api: bash failed 3 times in this turn on A-001 "Add login", last `make c`/);
  assert.match(text, /Waiting:\n- Reported, waiting for the supervisor to close: A-002 "Draw the page"/);
  assert.match(text, /Only the author's report, no review or check: A-002 "Draw the page"/);
  assert.match(text, /Coming back:\n- A-002 "Draw the page": followed by A-003/);
  // The member list shows the report that waits; the view does not say it again.
  const view = pageView(page);
  assert.equal(JSON.stringify(view).includes("waiting for the supervisor to close"), false);
  assert.equal(view.groups[0].title, "Stuck");
});

test("similar titles without a recorded link are not grouped, and an unknown link is refused", async (t) => {
  const k = await team(t);
  await k.assign("api", "Fix the login test");
  await k.assign("web", "Fix the login test again");
  assert.doesNotMatch(pageText(await k.page()), /Coming back/);
  await assert.rejects(k.assign("web", "Review", { of: "A-009" }), /There is no assignment A-009/);
  assert.equal(k.board().rows().length, 2);
});

test("a linked review assignment is named without a judgement, and finished rework takes one line", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  await k.report("web", "A-002", { must_fix: "none" });
  const first = pageText(await k.page());
  assert.match(first, /A-001 "Add login" was looked at in A-002: read that report\. This page does not know/);
  assert.doesNotMatch(first, /Passed|Only the author's report/);
  for (const id of ["A-001", "A-002"]) await k.call(k.sup, "close", { assignment: id, status: "done" });
  const text = pageText(await k.page());
  assert.match(text, /A-001 "Add login" was looked at in A-002/);
  // Somebody read it: that is not the work coming back.
  assert.doesNotMatch(text, /coming back|Coming back/);
});

test("a fix linked to a review counts as the work coming back, the review itself does not", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  await k.report("web", "A-002");
  await k.assign("api", "Fix what was found", { of: "A-002" });
  assert.match(pageText(await k.page()), /Coming back:\n- A-001 "Add login": followed by A-003$/m);
  await k.report("api", "A-003");
  for (const id of ["A-001", "A-002", "A-003"]) await k.call(k.sup, "close", { assignment: id, status: "done" });
  assert.match(pageText(await k.page()), /Finished in the last day after coming back: A-001 "Add login" \(1 time\)/);
});

test("a consult changes no files, so it is not listed as unreviewed", async (t) => {
  const k = await team(t);
  await k.assign("api", "Where is the config?", { type: "consult" });
  await k.report("api", "A-001");
  await k.assign("web", "Draw");
  await k.report("web", "A-002");
  assert.match(pageText(await k.page()), /no review or check: A-002 "Draw"$/m);
});

test("the page says nothing about tokens, also when Paseo reports them", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  Object.assign(k.seat("api"), { provider: "copilot", lastUsage: { inputTokens: 12_000, outputTokens: 300 } });
  assert.doesNotMatch(pageText(await k.page()), /token|12k/i);
  assert.doesNotMatch(JSON.stringify(pageView(await k.page())), /token|12k/i);
});

test("titles are cut and checked for secrets, and lists of them lose whole entries within 2,000 characters", async (t) => {
  const k = await team(t);
  const secret = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
  await k.assign("web", `Use ${secret}`);
  await k.report("web", "A-001");
  assert.match(pageText(await k.page()), /no review or check: A-001 \(title left out\)/);
  for (let i = 2; i <= 30; i++) {
    const id = `A-${String(i).padStart(3, "0")}`;
    await k.assign("api", `Number ${i} ${"has a very long title ".repeat(6)}`);
    await k.report("api", id, i % 2 ? {} : { status: "blocked", result: "No access to the staging server ".repeat(5) });
  }
  const page = await k.page(), text = pageText(page);
  assert.ok(text.length <= PAGE_MAX, `${text.length}`);
  assert.match(text, /less important left out\)$/);
  assert.match(text, /A-\d+ "Number \d+ has a very long[^"\n]*…" \(api\) is blocked/);
  assert.equal(JSON.stringify(page).includes(secret), false);
  const said = page.find((i) => i.text.startsWith("Only the author's report"))!.text;
  assert.match(said, /A-029 "Number 29 has a very long[^"]*…" and \d+ earlier$/);
});

test("work sent back twice is named with why", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  for (const cause of ["seat_mistake", "seat_mistake"]) { await k.report("api", "A-001"); await k.call(k.sup, "assign", { seat: "api", follow_up: "A-001", ask: "Again", cause }); }
  assert.match(pageText(await k.page()), /A-001 "Add login": sent back 2 times \(2 for the member's mistake\)/);
});

test("nothing is left out silently past 2,000 characters, and the most important stays", () => {
  const items: Item[] = [{ part: "stuck", rank: 80, text: "api is stuck", view: true }, ...Array.from({ length: 40 }, (_, i): Item => ({ part: "putoff", rank: 10, text: `${i} ${"x".repeat(150)}`, view: true }))];
  const page = fit(items), text = pageText(items);
  assert.ok(text.length <= PAGE_MAX, `${text.length}`);
  assert.match(text, /api is stuck/);
  assert.ok(page.left > 0 && text.endsWith(`(${page.left} less important left out)`));
  assert.equal(page.items.length + page.left, items.length);
});

test("what the Team view does not show takes none of its room", () => {
  const items: Item[] = [...Array.from({ length: 20 }, (): Item => ({ part: "waits", rank: 90, text: "x".repeat(200), view: false })), { part: "proof", rank: 40, text: "only said: A-001", view: true }];
  assert.deepEqual(pageView(items), { groups: [{ title: "Checked or only said", lines: ["only said: A-001"] }], left: 0 });
  assert.equal(pageView(items.map((i) => ({ ...i, view: true }))).left > 0, true);
});

test("a quiet team gets one line, and reading the page writes and sends nothing", async (t) => {
  const k = await team(t);
  const before = FILES(join(k.root, ".team")), sent = k.sent.length;
  assert.equal(pageText(await k.page()), "Team page: nothing needs saying; nobody is stuck or waiting for anything.");
  assert.deepEqual(pageView(await k.page()), { groups: [], left: 0 });
  assert.deepEqual(FILES(join(k.root, ".team")), before);
  assert.equal(k.sent.length, sent);
});

test("a team without git gets a page with no word about commits", async (t) => {
  const k = await team(t);
  rmSync(join(k.root, ".git"), { recursive: true });
  await k.assign("api", "Write the note");
  await k.report("api", "A-001");
  const text = pageText(await k.page());
  assert.match(text, /Only the author's report, no review or check: A-001 "Write the note"/);
  assert.doesNotMatch(text, /commit/i);
});


test("a command that waits for a permission is a wait, not also a long command, and a secret in it does not appear", async (t) => {
  const k = await team(t);
  await k.assign("api", "Ship");
  const secret = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
  const command = `git push https://x:${secret}@github.com/o/r`;
  const api = k.running("api", 30, [{ status: "running", ago: 20, command }]);
  api.pendingPermissions.push({ ...request(command, "c0"), id: "p1" });
  await k.approvals.consider(k.paseo, api.id, "p1");
  const text = pageText(await k.page());
  assert.match(text, /api has waited 1 min for the user's approval/);
  assert.doesNotMatch(text, /running for/);
  assert.equal(text.includes(secret), false);
});

test("a long command with a secret is named without it, and time before the turn does not count", async (t) => {
  const k = await team(t);
  await k.assign("api", "Ship");
  const secret = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
  k.running("api", 12, [{ status: "running", ago: 600, command: `old` }, { status: "running", ago: 11, command: `curl -H 'Authorization: Bearer ${secret}' https://example.com` }]);
  const text = pageText(await k.page());
  assert.match(text, /running for 11 min/);
  assert.match(text, /left out: it looks like it holds a secret/);
  assert.equal(text.includes(secret), false);
  k.running("api", 2, [{ status: "running", ago: 600 }]);
  assert.doesNotMatch(pageText(await k.page()), /Stuck/);
});

test("the supervisor gets the page with an empty lookup, and a member does not", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  assert.match(await k.call(k.sup, "lookup", {}), /^Team page\n/);
  assert.doesNotMatch(await k.call(k.sup, "lookup", { query: "login" }), /Team page/);
  assert.doesNotMatch(await k.call(k.seat("api"), "lookup", {}), /Team page/);
});

const lookedAt = (ids: string) => new RegExp(`A-001 "[^"]+" was looked at in ${ids}: read th`);

test("a linked review never puts work under Passed, and a finished one stays named", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  const text = async () => pageText(await k.page());
  await k.report("web", "A-002", { status: "blocked", result: "Cannot open the runbook", must_fix: "none" });
  assert.doesNotMatch(await text(), /looked at|Passed/, "a blocked review is not a look");
  await k.report("web", "A-002", { must_fix: "Rollback loses customer data" });
  assert.match(await text(), lookedAt("A-002"));
  // The author reports again and does not address it; a second review, with no finding, joins the first.
  await k.call(k.sup, "assign", { seat: "api", follow_up: "A-001", ask: "Rename it", cause: "new_request" });
  assert.match(await text(), lookedAt("A-002"), "also while the work is redone");
  await k.report("api", "A-001", { result: "Title changed, rollback as before" });
  assert.match(await text(), lookedAt("A-002"));
  await k.assign("web", "Read it again", { type: "review", of: "A-001" });
  await k.report("web", "A-003", { must_fix: "none" });
  assert.match(await text(), lookedAt("A-002, A-003"));
  await k.call(k.sup, "assign", { seat: "web", follow_up: "A-002", ask: "Look once more", cause: "new_request" });
  assert.match(await text(), lookedAt("A-003"), "a reopened review is open until it reports");
  assert.doesNotMatch(await text(), /in A-002, A-003/);
  await k.report("web", "A-002");
  assert.match(await text(), lookedAt("A-002, A-003"));
  await k.call(k.sup, "close", { assignment: "A-003" });
  await k.call(k.sup, "close", { assignment: "A-002", outcome: "cancelled" });
  assert.match(await text(), lookedAt("A-003"));
  assert.doesNotMatch(await text(), /Passed|in A-002, A-003/);
});

test("a review that runs while the author reports again is named without a pass", async (t) => {
  const k = await team(t);
  await k.assign("api", "Write the runbook");
  await k.report("api", "A-001");
  await k.assign("web", "Read it", { type: "review", of: "A-001" });
  await k.call(k.sup, "assign", { seat: "api", follow_up: "A-001", ask: "Replace it", cause: "new_request" });
  await k.report("api", "A-001");
  await k.report("web", "A-002", { must_fix: "none" });
  const text = pageText(await k.page());
  assert.match(text, lookedAt("A-002"));
  assert.doesNotMatch(text, /Passed/);
});

test("work whose gate passed is under Passed", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login", { review: "web" });
  await k.report("api", "A-001");
  await k.report("web", "A-002", { must_fix: "none" });
  assert.match(pageText(await k.page()), /Passed: A-001 "Add login" \(review\)/);
});

test("a queued message is a wait, and a paused queue is stuck", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  k.running("api", 1, []).queue = [{ id: "q1", state: "queued", enqueuedAt: minutes(1), text: "[assignment: A-002 r1] [supervisor → api]" }];
  assert.match(pageText(await k.page()), /Waiting:\n- Queued: 1 message for api \(A-002\), the oldest for 1 min/);
  k.seat("api").queue[0].held = true;
  assert.match(pageText(await k.page()), /Stuck:\n- Not being delivered, the queue is paused: 1 message for api/);
});

test("a permission wait that Watch has noticed too appears once", async (t) => {
  const k = await team(t);
  await k.assign("api", "Ship");
  const api = k.running("api", 30, []);
  api.pendingPermissions.push({ ...request("git push", "c0"), id: "p1" });
  await k.approvals.consider(k.paseo, api.id, "p1");
  (k.watch as any).stuck.set(api.id, [{ kind: "stuck", text: "It has waited 7 minutes for your answer: it wants to push." }]);
  const text = pageText(await k.page());
  assert.equal(text.match(/waited/g)!.length, 1);
  assert.doesNotMatch(text, /Stuck/);
});

test("a preview left running by a seat that has reported is not stuck", async (t) => {
  const k = await team(t);
  await k.assign("api", "Show it");
  await k.report("api", "A-001");
  k.running("api", 30, [{ status: "running", ago: 20, command: "npm run dev" }]);
  assert.doesNotMatch(pageText(await k.page()), /Stuck|npm run dev/);
});

test("a blocked report says what blocks, without a secret", async (t) => {
  const k = await team(t);
  await k.assign("api", "Ship");
  await k.assign("web", "Draw");
  await k.report("api", "A-001", { status: "blocked", result: "The staging endpoint does not answer" });
  await k.report("web", "A-002", { status: "needs_input", question: "Which colour?" });
  const page = await k.page(), text = pageText(page);
  assert.match(text, /A-001 "Ship" \(api\) is blocked \(1 min\): The staging endpoint does not answer/);
  assert.match(text, /A-002 "Draw" \(web\) needs input from the supervisor \(1 min\): Which colour\?/);
  assert.match(JSON.stringify(pageView(page)), /staging endpoint/);
});

test("reading the page does not write the git index", async (t) => {
  const locks = process.env.GIT_OPTIONAL_LOCKS;
  delete process.env.GIT_OPTIONAL_LOCKS;
  t.after(() => { if (locks !== undefined) process.env.GIT_OPTIONAL_LOCKS = locks; });
  const k = await team(t);
  await k.assign("api", "Add login", { review: "web" });
  writeFileSync(join(k.root, "login.ts"), "1\n");
  execFileSync("git", ["-C", k.root, "add", "login.ts"]);
  await k.report("api", "A-001");
  utimesSync(join(k.root, "login.ts"), new Date(), new Date(Date.now() + 60_000));
  const index = () => statSync(join(k.root, ".git/index")).mtimeMs, before = index();
  assert.match(pageText(await k.page()), /review of A-001 "Add login" is open while/);
  assert.equal(index(), before);
});

test("after a compaction the page has no second title and does not repeat the open work", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login");
  await k.assign("web", "Draw");
  await k.report("api", "A-001");
  const text = await pageAfter(k.sources, k.board(), k.root);
  assert.doesNotMatch(text, /Team page|waiting for the supervisor to close/);
  assert.match(text, /Only the author's report/);
});

test("after a compaction only what can still need a decision is listed; the history stays in the lookup", async (t) => {
  const k = await team(t);
  await k.assign("api", "Add login", { review: "web" });
  await k.report("api", "A-001");
  await k.report("web", "A-002", { must_fix: "none" });
  await k.report("web", "A-002", { must_fix: "none" });
  await k.assign("web", "Draw");
  await k.report("web", "A-003");
  await k.assign("web", "Fix the drawing", { of: "a-003" });
  await k.report("web", "A-004");
  await k.call(k.sup, "close", { assignment: "A-003" });
  await k.call(k.sup, "close", { assignment: "A-004" });
  await k.assign("api", "Ship it");
  await k.report("api", "A-005", { status: "blocked", result: "No access" });
  const lookup = await k.call(k.sup, "lookup", { query: "" });
  assert.match(lookup, /Passed: A-001 "Add login"/);
  assert.match(lookup, /Finished in the last day after coming back/);
  const after = await pageAfter(k.sources, k.board(), k.root);
  assert.doesNotMatch(after, /Passed:|after coming back|skipped by the user/);
  assert.match(after, /A-005 "Ship it" \(api\) is blocked/);
});
