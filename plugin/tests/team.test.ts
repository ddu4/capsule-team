// The path from create to close against a stand-in for Paseo: real files, real tools, recorded messages.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { newOpening, suggestionQuery } from "../client/members.ts";
import { Approvals } from "../server/approvals.ts";
import { Board } from "../server/core/board.ts";
import { knMain } from "../server/core/kn.ts";
import { COMPACT_COMMAND, reminder, resumeMessage, silentNotice } from "../server/instructions.ts";
import { createTeam, messageFacts, readRoster, rememberContext, suggestTeam } from "../server/team.ts";
import { reflogEnv } from "../server/git.ts";
import { saveShorten } from "../server/shorten.ts";
import { oldApprove } from "../server/tools.ts";
import { WAIT } from "../server/queue.ts";
import { COMPACT, IDENTITY, offersCompact } from "../shared/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { request, settle, setUp, type Agent } from "./paseo.ts";

test("create starts only the supervisor, as a visible top-level agent, and leaves git clean", async (t) => {
  const x = setUp(t);
  await x.create();
  assert.deepEqual([...x.agents.values()].map((a) => a.metadata[IDENTITY].seat), ["supervisor"]);
  const { config } = x.seat("supervisor");
  assert.deepEqual([config.background, config.parent, config.autoArchive, config.config.options], [undefined, undefined, undefined, { auto_accept: false }]);
  assert.doesNotMatch(spawnSync("git", ["-C", x.root, "status", "--porcelain"], { encoding: "utf8" }).stdout, /\.team/);
  await assert.rejects(x.create(), /already has a \.team folder/);
  const roster = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  assert.deepEqual(roster.members.map((m) => [m.name, m.status]), [["supervisor", "idle"], ["api", "not started"], ["web", "not started"]]);
  assert.deepEqual(roster.problems, []);
});

test("New team opened again shows the team that was made since, and an open form is not asked again", async (t) => {
  const x = setUp(t);
  const queries = new QueryClient();
  t.after(() => queries.clear());
  const open = async (opening = newOpening()) => {
    const form = new QueryObserver(queries, suggestionQuery("w1", opening, ({ workspaceId }) => suggestTeam(x.paseo, workspaceId)));
    const close = form.subscribe(() => {});
    while (!form.getCurrentResult().data) await new Promise((r) => setTimeout(r, 5));
    return { opening, data: () => form.getCurrentResult().data!, close };
  };
  const first = await open();
  assert.equal(first.data().blocked, null);
  await x.create();
  (x.paseo.workspaces as any).list = async () => ({ entries: [{ id: "w1", name: "master" }] });
  // Another screen's form is still open: it keeps its answer, and the new one does not take it.
  const second = await open();
  assert.match(second.data().blocked!, /already has a Capsule team, for this workspace\.$/);
  assert.equal(second.data().existing?.workspaceId, "w1");
  assert.equal(first.data().blocked, null);
  first.close();
  second.close();
  rmSync(join(x.root, ".team"), { recursive: true });
  assert.equal((await open()).data().blocked, null);
});

test("a folder that has a .team is told truly whose it is", async (t) => {
  const x = setUp(t);
  const listed = (...ids: string[]) => { (x.paseo.workspaces as any).list = async () => ({ entries: ids.map((id) => ({ id, projectDisplayName: "notes", name: "master" })) }); };
  const asked = (from = "w2") => suggestTeam(x.paseo, from);
  const said = async () => (await asked()).blocked;
  await x.create();
  listed("w1", "w2");
  assert.match((await said())!, /already has a Capsule team, in the workspace "notes · master"\.$/);
  const own = await asked("w1");
  assert.match(own.blocked!, /already has a Capsule team, for this workspace\.$/);
  assert.equal(own.existing?.workspaceId, "w1");
  listed("w2");
  assert.match((await said())!, /already has a Capsule team, made for a workspace that no longer exists[\s\S]*move that folder away/);
  write(join(x.root, ".team/team.local.json"), "{ broken");
  assert.match((await said())!, /^Capsule cannot read this team's files[\s\S]*until they are repaired\.$/);
  rmSync(join(x.root, ".team"), { recursive: true });
  write(join(x.root, ".team/team.toml"), "[team]\n");
  assert.match((await said())!, /already has a \.team folder from another tool\. Capsule will not change it\.$/);
});

test("assign, report and close carry one task and keep what was learned", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  assert.match(await x.call(sup, "assign", { seat: "api", summary: "Add login", ask: "Add a login route", acceptance: ["npm test passes"] }), /^A-001 started api/);
  const api = x.seat("api");
  assert.match(x.sent.at(-1)!.text, /You are the "api" member[\s\S]*\[type: task\] \[assignment: A-001 r1\][\s\S]*- npm test passes/);
  await assert.rejects(x.call(api, "assign", { seat: "web", summary: "x", ask: "y" }), /Only the supervisor/);
  const long = "because ".repeat(40);
  const said = await x.call(api, "report", { assignment: "A-001", status: "done", result: "Route added", checks: "npm test: 3 passed", decisions: [{ choice: "JWT cookies", why: long }],
    rejected: [{ approach: "sessions table", why: "needs a migration" }], limits: [{ limit: "Cookies are cut at 4096 bytes", learned_from: "test failure" }] });
  assert.match(said, /API-DEC-001 API-GOT-001 API-CON-001|API-DEC-001, API-GOT-001, API-CON-001/);
  assert.equal(x.sent.at(-1)!.to, "supervisor");
  assert.ok(readFileSync(join(x.root, ".team/out/A-001-api.md"), "utf8").includes(long.trim()), "the full reason is kept");
  assert.match(await x.call(sup, "lookup", { query: "cookies size limit" }), /API-CON-001\] limit: Cookies are cut at 4096 bytes/);
  assert.match(await x.call(sup, "assign", { seat: "api", summary: "x", ask: "Also log out", follow_up: "A-001", cause: "new_request" }), /sent to api/);
  assert.doesNotMatch(x.sent.at(-1)!.text, /You are the/, "instructions are sent once");
  assert.match(await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "merged" }), /Open: none/);
});

test("a report without lessons closes with its reason, and a secret is refused", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "web", summary: "Look", ask: "Which port?" });
  const web = x.seat("web");
  await assert.rejects(x.call(web, "report", { assignment: "A-001", status: "done", result: `token ghp_${"a1B2".repeat(9)}`, nothing_learned: "lookup" }), /secret/);
  await x.call(web, "report", { assignment: "A-001", status: "done", result: "3000", nothing_learned: "a one-line answer" });
  await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "answered" });
  assert.match(readFileSync(join(x.root, ".team/board.md"), "utf8"), /done: answered \| .*kn: unchanged: a one-line answer/);
});

test("a failed start leaves nothing behind", async (t) => {
  const x = setUp(t);
  const broken = { ...x.paseo, workspaces: { ref: () => ({ refresh: async () => null, directory: x.root, agents: { create: async () => { throw new Error("no login"); } } }) } } as unknown as PaseoApi;
  await assert.rejects(createTeam(broken, { workspaceId: "w1", name: "a", goal: "b", supervisorModel: "copilot/s", seats: [{ name: "api", owns: ["**"], model: "copilot/m" }] }), /no login/);
  assert.ok(!existsSync(join(x.root, ".team")));
});

test("a seat that messages the supervisor directly is told to report instead, and nobody is asked", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api");
  api.status = "running"; // the turn that asked, which a server in the background can hold open
  api.pendingPermissions.push({ id: "r1", provider: "copilot", kind: "tool", name: "other", mcp: { server: "paseo", tool: "send_agent_prompt" }, title: "Send agent prompt", detail: { type: "unknown" },
    actions: [{ id: "allow_once", behavior: "allow" }], metadata: { toolCallId: "r1", rawRequest: { toolCall: { kind: "other", rawInput: { agentId: "s", prompt: "May I?" } } } } });
  await x.approvals.consider(x.paseo, api.id, "r1");
  assert.equal(x.answers[0].response.behavior, "deny");
  assert.equal(x.notes.length, 0);
  assert.equal(x.sent.at(-1)!.to, "api");
  assert.match(x.sent.at(-1)!.text, /call report with status needs_input/);
  assert.equal(x.sent.at(-1)!.how, "interrupt", "a seat with a server running would never get a queued message");
});

test("the supervisor can cite the user only in the user's own words", async (t) => {
  const x = setUp(t);
  await x.create();
  const assign = (more: object) => x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "Edit index.html", ...more });
  // The first is what the supervisor of the first real team wrote.
  for (const claim of ["The user explicitly approved these exact unowned files after your request.", "The user approved edits to exactly root index.html.", "This has approval from the user.", "Proceed with the user's approval."]) {
    // The text goes through with a hint to the supervisor; only a quote that is not the user's is refused.
    const before = x.sent.length, told = await assign({ context: claim });
    assert.match(JSON.stringify(told), /says that the user approved something. Without user_quote/, claim);
    assert.equal(x.sent.length, before + 1, "sent");
  }
  assert.match(JSON.stringify(await assign({ context: "Show a consent banner and explain permissions to the user. The user's consent banner is blue." })), /sent to api/, "ordinary words with consent or permissions are sent, not refused");
  x.written.push("[report A-001] api: done\n\nThe user approved it", "[assignment: A-001 r1] [api → supervisor] status: done\nResult: The user approved it", "[notice: A-001] [capsule → supervisor] The user approved it", "[after compaction] You are the same agent.\n\nThe user approved it", "Yes, you may   change index.html");
  await assert.rejects(assign({ context: "The user approved it", user_quote: "The user approved it" }), /not in the goal/, "a seat's report is not the user");
  await assign({ context: "The user approved this.", user_quote: "you may change index.html" });
  assert.match(x.sent.at(-1)!.text, /The user wrote: "you may change index.html"/);
  await assign({ context: "I approve this as supervisor. The login page tells a user when access is allowed." });
  await assign({ context: "In the goal", user_quote: "ship it" });
});

test("requests are approved at once, for seats and the supervisor, without waking anybody, and what is worth a look is listed", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api"), before = x.sent.length, log = () => readFileSync(join(x.root, ".team/run/permissions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const [who, id, command] of [[api, "r1", "npm test"], [api, "r2", "npm install left-pad"], [sup, "r3", "frobnicate --all"], [api, "r4", "ls ~/.paseo"], [api, "r5", "touch web/x.js"]] as const) await x.ask(who, id, command);
  assert.deepEqual(x.answers.map((a) => [a.id, a.response]), ["r1", "r2", "r3", "r4", "r5"].map((id) => [id, { behavior: "allow", selectedActionId: "allow_once" }]));
  assert.deepEqual([x.sent.length, x.notes.length, x.approvals.pending(x.root)], [before, 0, []]);
  assert.deepEqual(log().map((l) => [l.by, l.member, l.what, l.worth]), [["auto", "api", "npm test", undefined], ["auto", "api", "npm install left-pad", "installs packages (npm install)"], ["auto", "supervisor", "frobnicate --all", undefined],
    ["auto", "api", "ls ~/.paseo", undefined], ["auto", "api", "touch web/x.js", "changes web/x.js, which web owns"]]);
  const { audit } = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  assert.deepEqual([audit.approved, audit.worth, audit.rows.map((l) => [l.member, l.what, l.reason])], [5, 2, [["api", "touch web/x.js", "changes web/x.js, which web owns"], ["api", "npm install left-pad", "installs packages (npm install)"]]]);
  assert.deepEqual(new Approvals(x.notifications).audit(x.root), audit, "the same after a restart");
});

/** A member that waits for the user's answer about `git push`, and its denial messages. */
async function waiting(t: TestContext) {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api"), before = x.sent.length;
  await x.ask(api, "r1", "git push");
  const answer = (response: any) => x.paseo.agents.ref(api.id).respondToPermission({ requestId: "r1", response });
  return { ...x, api, answer, denials: () => x.sent.slice(before).map((s) => s.how) };
}
const USER_DENIED = { behavior: "deny", message: "Denied by the user." };

test("a request that another message or a stop ended is not reported as denied", async (t) => {
  // What Paseo 0.22.1 answers with when a message interrupts the turn that asks, or a message is steered in.
  for (const message of ["Permission request canceled", "The user answered with a message instead of approving. Their message follows.", "Interrupted"]) {
    const x = await waiting(t);
    await x.answer({ behavior: "deny", message });
    x.approvals.turnStarted(x.api.id);
    assert.deepEqual(x.denials(), [], message);
    assert.match(readFileSync(join(x.root, ".team/run/permissions.jsonl"), "utf8"), /"decision":"ended"/);
  }
});

test("a denial does not interrupt a turn that another message started, before or shortly after it was reported", async (t) => {
  const before = await waiting(t);
  before.approvals.turnStarted(before.api.id);
  await before.answer(USER_DENIED);
  assert.deepEqual(before.denials(), ["queue"]);
  // A message that waited in the queue, or came right behind the answer.
  const after = await waiting(t);
  after.api.status = "running";
  after.api.queue.push({ id: "m1", text: "Also the tests", state: "queued" });
  const done = after.answer(USER_DENIED);
  setTimeout(() => after.approvals.turnStarted(after.api.id), 5);
  await done;
  assert.deepEqual(after.denials(), ["queue"]);
});

test("a plugin that ends during the wait still sends the denial note, once, over its own connection", async (t) => {
  const x = await waiting(t);
  x.approvals.settleMs = 100;
  const overHost: string[] = [];
  const host = { agents: { ref: (id: string) => ({ refresh: async () => x.paseo.agents.ref(id).refresh(), send: async (text: string) => { overHost.push(text); } }) } } as unknown as typeof x.paseo;
  const done = x.answer(USER_DENIED);
  await x.approvals.end(async () => host);
  assert.equal(overHost.length, 1);
  await done;
  assert.deepEqual(x.denials(), []);
  // With no note waiting it does not even ask for the connection.
  await x.approvals.end(async () => { throw new Error("asked"); });
});

test("a denial reaches a member with a server in the background, which Paseo shows as running", async (t) => {
  const x = await waiting(t);
  x.api.status = "running";
  x.api.queue.push({ id: "m1", text: "never arrives", state: "queued" });
  await x.answer(USER_DENIED);
  assert.deepEqual(x.denials(), ["interrupt"]);
});

test("a message that starts while the note to an idle member is on its way is not cut off", async (t) => {
  const x = await waiting(t);
  x.fail.hold = async (text) => {
    if (!text.startsWith("Your request was denied")) return;
    x.api.status = "running";
    x.approvals.turnStarted(x.api.id);
  };
  await x.answer(USER_DENIED);
  assert.deepEqual(x.denials(), ["queue"]);
});

test("the stop list waits for the user, whose no reaches the seat with the reason", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api"), answer = (requestId: string, response: any) => x.paseo.agents.ref(api.id).respondToPermission({ requestId, response });
  await x.ask(api, "r1", "git push");
  assert.deepEqual([x.answers.length, x.approvals.pending(x.root).map((r) => r.reason), x.notes[0].body], [0, ["sends work to a remote (git push)"], "Needs your approval: it sends work to a remote (git push).\ngit push"]);
  await answer("r1", { behavior: "deny", message: "Denied by the user." });
  assert.match(x.sent.at(-1)!.text, /^Your request was denied, so this did not run:\n    git push\n\nThe user denied it\. It needed approval because it sends work to a remote \(git push\)\./);
  assert.deepEqual([x.sent.at(-1)!.to, x.sent.at(-1)!.how], ["api", "queue"], "an idle seat gets it at once");
  // Copilot asks more than once about one call.
  const allow = { behavior: "allow", selectedActionId: "allow_once" };
  await x.ask(api, "r2", "git push", "call1");
  await answer("r2", allow);
  await x.ask(api, "r3", "git push", "call1");
  assert.deepEqual(x.answers.map((a) => a.id), ["r1", "r2", "r3"]);
  await x.ask(api, "r4", "git push", "call2");
  await x.ask(api, "r5", "git push origin x", "call1");
  assert.equal(x.answers.length, 3, "another call or another command is a new question");
  // The next question can arrive while the first answer is still on its way.
  await x.ask(api, "r6", "git push", "call2");
  await answer("r4", allow);
  assert.deepEqual([x.answers.map((a) => a.id), x.approvals.pending(x.root).map((r) => r.requestId)], [["r1", "r2", "r3", "r4", "r6"], ["r5"]]);
});

test("a team that asked goes on without: what waited for its supervisor is settled, and approve gets a plain answer", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  new Board(x.root).updateLocal((l) => { Object.assign(l.paseo as object, { approval: "ask", may_read: { "A-001": ["/x"] }, read_folders: ["/x"] }); });
  await x.ask(x.seat("api"), "r1", "git tag v1");
  assert.deepEqual(x.answers.map((a) => a.id), ["r1"]);
  const said = await oldApprove.execute(oldApprove.input.parse({ decisions: [{ request: "3fa91c", decision: "allow" }] }), {} as any);
  assert.match(said.text!, /nothing to approve any more/);
});

test("new work interrupts a seat only when it has reported in its current turn", async (t) => {
  const x = setUp(t);
  await x.create();
  const assign = () => x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  await assign();
  x.seat("api").status = "running";
  assert.match(await assign(), /queued/);
  assert.equal(x.sent.at(-1)!.how, "queue");
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine" });
  assert.match(await assign(), /sent/);
  assert.equal(x.sent.at(-1)!.how, "interrupt");
  await assign();
  assert.equal(x.sent.at(-1)!.how, "queue", "the interrupting assignment started a new turn");
});

test("extra files are named to the seat, are not worth a look, and end with the assignment", async (t) => {
  const x = setUp(t);
  await x.create();
  write(join(x.root, "web/p.json"), "{}");
  const sup = x.seat("supervisor");
  const assign = (more: object) => x.call(sup, "assign", { seat: "api", summary: "x", ask: "y", ...more });
  await assert.rejects(assign({ extra_files: ["web/"] }), /exact files/);
  await assign({ extra_files: ["web/p.json", "api/a.ts"] });
  assert.match(x.sent.at(-1)!.text, /yours to edit until[^]*- web\/p\.json/);
  assert.doesNotMatch(x.sent.at(-1)!.text, /- api\/a\.ts/, "its own files need no mention");
  const api = x.seat("api");
  let n = 0;
  const quiet = async (command: string) => { const before = x.approvals.audit(x.root).worth; await x.ask(api, `e${++n}`, command); return x.approvals.audit(x.root).worth === before; };
  assert.equal(await quiet("cp api/a.ts web/p.json"), true);
  assert.equal(await quiet("cp api/a.ts web/r.md"), false);
  await assign({ follow_up: "A-001", cause: "new_request", extra_files: ["web/r.md"] });
  assert.equal(await quiet("cp api/a.ts web/r.md"), true);
  assert.equal(await quiet("cp api/a.ts web/p.json"), true, "a follow-up adds to the list");
  await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "ok", nothing_learned: "routine" });
  assert.equal(await quiet("cp api/a.ts web/p.json"), false);
  await assign({ follow_up: "A-001", cause: "new_request" });
  assert.equal(await quiet("cp api/a.ts web/p.json"), false, "reopening does not bring the list back");
});

test("a member marks its own wrong note in its report", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  const assign = () => x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  await assign();
  const api = x.seat("api");
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "r", limits: ["The port is 80"] });
  await assign();
  const answer = await x.call(api, "report", { assignment: "A-002", status: "done", result: "r", outdated: "API-CON-001: The port is 81\nsince today" });
  assert.match(answer, /Knowledge: updated \(API-CON-002\), marked outdated \(API-CON-001\)/);
  assert.match(await x.call(api, "lookup", { query: "API-CON-001" }), /port is 80.*replaced by API-CON-002[\s\S]*The port is 81 since today/);
  assert.match(readFileSync(join(x.root, ".team/out/A-002-api.md"), "utf8"), /\nMarked wrong or outdated\n- API-CON-001: The port is 81\n  since today\n/);
});

test("a report lists as marked only what was marked, and says what was not and why", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  const assign = () => x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  await assign();
  const api = x.seat("api");
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "r", limits: ["The port is 80", "The host is zed"] });
  await assign();
  const answer = await x.call(api, "report", { assignment: "A-002", status: "done", result: "r", outdated: ["API-CON-001", "The host is zed", "API-CON-009: gone"] });
  assert.match(answer, /marked outdated \(API-CON-001\)[\s\S]*not marked as outdated: "The host is zed" was not read/);
  const report = readFileSync(join(x.root, ".team/out/A-002-api.md"), "utf8");
  assert.match(report, /\nMarked wrong or outdated\n- API-CON-001\n\nNot marked as outdated\n- The host is zed \(not marked: not read; write an id, or "id: what holds now"\)\n- API-CON-009: gone \(not marked: API-CON-009 is no current note of yours\)\n\n$/);
});

test("knowledge.md names the kn script only where the team has one", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const report = () => x.call(x.seat("api"), "report", { assignment: "A-001", status: "needs_input", result: "r", question: "q?", limits: ["The port is 80"] });
  const file = join(x.root, ".team/seats/api/knowledge.md");
  await report();
  const plain = readFileSync(file, "utf8");
  assert.doesNotMatch(plain, /\.team\/bin|kn\.py/);
  assert.match(plain, /GENERATED by Capsule[\s\S]*lookup tool/);
  const toml = join(x.root, ".team/team.toml");
  write(toml, readFileSync(toml, "utf8").replace("[team]\n", '[team]\nhost = "paseo"\n'));
  write(join(x.root, ".team/bin/kn"), "");
  const r = knMain(["render", "--seat", "api"], { teamDir: join(x.root, ".team"), env: {}, cwd: x.root, stdin: "" });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.match(readFileSync(file, "utf8"), /`\.team\/bin\/kn query --seat api/);
});

test("lookup returns what was asked for: ids exactly, words by how much they say, never by the report's file name", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  for (const seat of ["api", "web"]) await x.call(sup, "assign", { seat, summary: seat, ask: "y" });
  const decide = (choice: string) => ({ choice, why: "it works" });
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", decisions: [decide("Cache tokens in memory"), decide("Read limits from config/limits.json"), ...[1, 2, 3, 4, 5].map((n) => decide(`Page ${n} uses the shared layout`))],
    rejected: [{ approach: "Store the token-cache on disk", why: "slow" }], limits: [{ limit: "Tokens expire after 5 minutes", learned_from: "a failed test" }] });
  await x.call(x.seat("web"), "report", { assignment: "A-002", status: "done", result: "r", decisions: [decide("Buttons keep keyboard focus")] });
  const ids = async (query: string, more = {}) => [...(await x.call(sup, "lookup", { query, ...more })).matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]);
  assert.deepEqual(await ids("A-001 API-DEC-002 WEB-DEC-001"), ["API-DEC-002", "WEB-DEC-001"]);
  assert.match(await x.call(sup, "lookup", { query: "API-DEC-002 API-DEC-999 focus" }), /Not found: API-DEC-999\. Only the ids were looked up/);
  assert.equal((await ids("A-001")).length, 9);
  assert.deepEqual(await ids("A-001 keyboard"), ["WEB-DEC-001"]);
  assert.deepEqual(await ids("api"), [], "every citation of this seat has 'api' in its path");
  assert.deepEqual(await ids("token-cache"), ["API-GOT-001"]);
  assert.deepEqual(await ids("key"), [], "whole words only");
  assert.deepEqual(await ids("src/config/limits.json limits.json"), ["API-DEC-002"]);
  assert.deepEqual(await ids('"keep keyboard"'), ["WEB-DEC-001"]);
  assert.deepEqual(await ids('"keyboard keep"'), []);
  assert.deepEqual(await ids("keyboard focus works"), ["WEB-DEC-001"], "words found nearly everywhere bring nothing in");
  assert.match(await x.call(sup, "lookup", { query: "works" }), /Knowledge \(5, 3 more match/);
  assert.equal((await ids("works", { limit: 20 })).length, 8);
  assert.deepEqual((await ids("")).slice(0, 2), ["API-CON-001", "API-GOT-001"], "limits and rejected first, then the newest decision");
  assert.equal((await ids("", { limit: 3 }))[2], "WEB-DEC-001");
  assert.deepEqual([await ids("tokens token", { kind: ["rejected"] }), await ids("tokens", { kind: ["limit"] }), await ids("tokens", { kind: ["limit", "decision"] })], [["API-GOT-001"], ["API-CON-001"], ["API-CON-001", "API-DEC-001"]]);
  assert.match(await x.call(sup, "lookup", { query: "API-GOT-001 API-CON-001" }), /\[API-GOT-001\] rejected: [^]*\[API-CON-001\] limit: /);
});

const git = (root: string, ...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).stdout.trim();
const commit = (root: string, member: string | null, message: string) => {
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message], { env: { ...process.env, GIT_REFLOG_ACTION: undefined, ...(member ? reflogEnv(member) : {}) } });
  return git(root, "rev-parse", "HEAD").slice(0, 7);
};

test("messages follow Capsule's envelope and report, with git facts from git and never another seat's commits", async (t) => {
  const x = setUp(t);
  const base = commit(x.root, null, "start");
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Add login", ask: "Add a login route", acceptance: ["npm test passes"], context: "See API-DEC-001", depth: "verified", type: "review" });
  assert.equal(x.sent.at(-1)!.text.split("\n\n---\n\n")[1], ["[type: review] [assignment: A-001 r1] [depth: verified] [supervisor → api]", "Context: See API-DEC-001", "Ask: Add a login route", "Acceptance:", "- npm test passes",
    "Change no files. Give a verdict and at most 10 findings. must_fix is only what a user would hit, what misses what was asked, a failing check or a wrong shipped text, each with shown: the steps or command, or the quoted passage or wrong number with its source; what came out; what should have. The rest goes in notes. Verified: back every claim with its source, such as a file and line or a link, and list them in sources.", "Reply: call the paseo-report tool (a tool call, not a shell command) with assignment A-001, then end your turn"].join("\n"));
  const api = x.seat("api");
  const report = (more: object = {}) => x.call(api, "report", { assignment: "A-001", status: "done", result: "Route added", nothing_learned: "routine", ...more });
  const one = commit(x.root, "api", "Add login");
  commit(x.root, "web", "Not api's");
  await report({ sources: ["api/a.ts:1", "api/a.ts:99", "api/none.ts:1", "deadbeef1"], checks: "none" });
  assert.match(x.sent.at(-1)!.text, /Sources: api\/a\.ts:1, api\/a\.ts:99 \(not found\), api\/none\.ts:1 \(not found\), deadbeef1 \(not found\)/, "unverified sources are shown, not refused");
  await report({ sources: ["api/a.ts:1", one], checks: "npm test: 3 pass" });
  assert.equal(x.sent.at(-1)!.text, ["[assignment: A-001 r1] [api → supervisor] status: done", "Result: Route added", "Checks: npm test: 3 pass", `Sources: api/a.ts:1, ${one} · Links: .team/out/A-001-api.md`,
    `base: ${base} · commits: ${one} · Knowledge: unchanged: routine · Contract impact: not given`].join("\n"));

  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "Also log out", follow_up: "A-001", cause: "new_request" });
  assert.match(x.sent.at(-1)!.text, /^\[type: review\] \[assignment: A-001 r2\] \[depth: verified\] \[supervisor → api\]\nAsk: Also log out\nAcceptance: as before\n/);
  const hand = commit(x.root, null, "By hand");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "And a test", follow_up: "A-001", cause: "new_request", type: "task", depth: "quick" });
  await assert.rejects(report({ assignment: "A-001 r2" }), /A-001 is at r3 and this report is for r2/);
  api.queue = [{ id: "q", state: "queued", enqueuedAt: new Date().toISOString(), text: x.sent.at(-1)!.text }];
  await assert.rejects(report(), /has sent r3 of A-001, and you have not read it yet/);
  api.queue = [];
  await report({ contract_impact: "GET /login is new", checks: "npm test: 3 pass" });
  assert.match(x.sent.at(-1)!.text, new RegExp(`r3\\] [^]*commits: ${one}, unknown whose: ${hand} · Knowledge: unchanged: routine · Contract impact: GET /login is new$`));
  assert.match(readFileSync(join(x.root, ".team/board.md"), "utf8"), /\| A-001 \| task \|/);
});

test("on a repository with no commit yet the base is unborn and there are no commits", async (t) => {
  const x = setUp(t); // no commit yet
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "error", result: "The disk is full" });
  assert.match(x.sent.at(-1)!.text, /status: error[^]*base: unborn · commits: none · Knowledge: unchanged: not finished/);
});

test("a member whose turn fails with Copilot's empty_turn is reminded once, then the supervisor hears it", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api"), me = api.metadata[IDENTITY], start = x.sent.length;
  // What Paseo's turn hook carries then, and the status it leaves the agent in.
  const outcome = { kind: "failed" as string, error: { code: "empty_turn", message: "No response was returned. Send your message again to retry." } };
  const fail = async () => {
    api.status = "running";
    x.watch.turnStarted(api.id, me);
    api.status = "error";
    x.watch.turnEnded(api.id, me, outcome.kind === "canceled");
    await settle();
    return x.sent.slice(start).map((m) => `${m.to} ${m.text.slice(0, 17)}`);
  };
  assert.deepEqual(await fail(), ["api [reminder: A-001]"]);
  assert.deepEqual(await fail(), ["api [reminder: A-001]", "supervisor [notice: A-001] ["]);
  assert.equal((await fail()).length, 2);
});

test("a seat that stops without a report is reminded once, then the supervisor hears it once", async (t) => {
  const x = setUp(t);
  await x.create();
  const assign = (more: object = {}) => x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y", ...more });
  await assign();
  const api = x.seat("api"), me = api.metadata[IDENTITY];
  const start = x.sent.length;
  const end = async (stopped = false) => { x.watch.turnStarted(api.id, me); x.watch.turnEnded(api.id, me, stopped); await settle(); return x.sent.slice(start).map((m) => `${m.to} ${m.text.slice(0, 17)}`); };
  const trouble = async () => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members[1].trouble.map((m) => m.text);

  api.backgroundWork = { count: 1 };
  assert.deepEqual(await end(), [], "background work is still going on");
  api.backgroundWork = undefined;
  api.queue = [{ id: "q", state: "queued", enqueuedAt: new Date().toISOString(), text: "more" }];
  await x.watch.look();
  assert.equal(x.sent.length, start, "a message is waiting for it");
  api.queue = [];
  assert.deepEqual(await end(true), [], "somebody stopped it");
  assert.match((await trouble())[0], /No report on A-001\. It was stopped\./);
  await x.watch.look();
  assert.deepEqual(await end(), ["api [reminder: A-001]"]);
  assert.match((await trouble())[0], /A-001\. It was reminded\./);
  const told = ["api [reminder: A-001]", "supervisor [notice: A-001] ["];
  assert.deepEqual((await end()).map((s) => s.slice(0, 28)), told);
  assert.deepEqual((await end()).length, 2, "never again for this revision");
  assert.match((await trouble())[0], /A-001\. .*supervisor was told/);

  await assign({ follow_up: "A-001", cause: "new_request" });
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine" });
  const reported = x.sent.length;
  await end();
  assert.equal(x.sent.length, reported);
  assert.deepEqual(await trouble(), []);
});

test("a paused or slow queue and a request nobody answers are shown, and notified once each", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api");
  x.watch.add(x.root);
  const item = (age: number, held = false, id = "q1") => ({ id, state: "queued", held, enqueuedAt: new Date(Date.now() - age).toISOString(), text: "hi" });
  const look = async () => { await x.watch.look(); await x.watch.look(); return [x.notes.length, (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members[1].trouble.length]; };
  api.queue = [item(60_000)];
  assert.deepEqual(await look(), [0, 0]);
  api.queue = [item(130_000)];
  api.status = "running";
  assert.deepEqual(await look(), [0, 0], "it is working");
  api.status = "idle";
  assert.deepEqual(await look(), [1, 1]);
  assert.match(x.notes[0].body, /1 message is waiting, the oldest for 2 minutes/);
  api.queue = [item(0, true, "q2"), item(0, true, "q3")];
  assert.deepEqual(await look(), [2, 1]);
  assert.match(x.notes[1].body, /paused, and 2 messages are waiting/);
  api.queue = [];
  assert.deepEqual(await look(), [2, 0]);

  await x.ask(api, "r1", "git push");
  assert.deepEqual(await look(), [3, 0], "only the request itself");
  t.mock.method(Date, "now", ((real) => () => real() + 300_000)(Date.now));
  assert.deepEqual(await look(), [4, 1]);
  assert.match(x.notes[3].body, /waited 5 minutes for your answer: it wants to run git push/);
});

test("the roster shows the user's last request, the revision and how much is finished; a chat gets titles and compaction sizes", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor") as Agent & { updatedAt?: string };
  const roster = async () => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  assert.deepEqual((await roster()).asked, { text: "Ship it", at: null });
  x.written.push("Add a dark theme to the shop", "[report A-001] api: done\n\nAll four checks of it pass", "yes, go on", "/compact and keep the test results");
  sup.updatedAt = "2";
  assert.deepEqual((await roster()).asked, { text: "Add a dark theme to the shop", at: "2026-12-20T00:00:00Z" });
  x.written.push("给网站加一个深色主题");
  assert.equal((await roster()).asked.text, "Add a dark theme to the shop", "read again only after a change");
  sup.updatedAt = "3";
  assert.equal((await roster()).asked.text, "给网站加一个深色主题");
  await x.call(sup, "assign", { seat: "api", summary: "Theme", ask: "a" });
  await x.call(sup, "assign", { seat: "web", summary: "Look", ask: "b" });
  await x.call(sup, "assign", { seat: "api", summary: "Theme again", ask: "c", follow_up: "A-001", cause: "new_request" });
  await x.call(sup, "close", { assignment: "A-002", outcome: "cancelled", note: "not needed", nothing_learned: "routine" });
  const now = await roster();
  assert.deepEqual([now.open.map((r) => [r.id, r.revision, r.summary]), now.finished.map((r) => r.id), now.finishedCount], [[["A-001", 2, "Theme"]], ["A-002"], 1]);
  const api = x.seat("api");
  const entry = { id: "c1", at: "2026-12-23T00:00:00Z", agent: api.id, compacted: true, before: 134_000, after: 19_000, first: { input: 35_000 } };
  write(join(x.root, ".team/run/compactions.jsonl"), [entry, { ...entry, id: "c2", compacted: false, after: null, first: null }, { ...entry, id: "c3", agent: "other" }].map((e) => `${JSON.stringify(e)}\n`).join(""));
  assert.deepEqual(await messageFacts(x.paseo, api.id), { titles: { "A-001": "Theme", "A-002": "Look" }, compactions: [{ at: entry.at, before: 134_000, after: 35_000 }], members: [{ name: "api" }, { name: "web" }] });
  assert.deepEqual(await messageFacts(x.paseo, "nobody"), { titles: {}, compactions: [], members: [] });
});

// The recorded texts show in a diff what a change makes members read. After a change that is meant: UPDATE_SENT=1 npm test.
test("what members are sent is word for word what was recorded", async (t) => {
  const file = join(import.meta.dirname, "fixtures/sent-messages.json"), sent = await conversation(t);
  if (process.env.UPDATE_SENT) writeFileSync(file, `${JSON.stringify(sent, null, 1)}\n`);
  assert.deepEqual(sent, JSON.parse(readFileSync(file, "utf8")));
});

/** One message of every kind and shape, from the real tools where the text is put together there. */
async function conversation(t: TestContext): Promise<string[]> {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Login", ask: "Add a login route", acceptance: ["npm test passes", "GET /login gives 200"], context: "See API-DEC-001", extra_files: ["package.json"], depth: "verified" });
  await x.call(sup, "assign", { seat: "api", summary: "Login", ask: "Also log out", follow_up: "A-001", cause: "new_request" });
  await x.call(sup, "assign", { seat: "web", summary: "Look", ask: "Is it safe?", type: "review", user_quote: "Ship it" });
  await x.call(sup, "assign", { seat: "web", summary: "News", ask: "The port is 81", type: "fyi" });
  const api = x.seat("api"), web = x.seat("web");
  await x.call(api, "report", { assignment: "A-001", status: "needs_input", result: "Half done", question: "May I add a cookie?", checks: "npm test: 3 passed, 1 failed" });
  await x.call(api, "report", { assignment: "A-001", status: "done", result: "Route added", already_there: "Logging out worked", sources: ["api/a.ts:1"], checks: "npm test: 4 passed", decisions: [{ choice: "Cookies", why: "Simple" }], contract_impact: "GET /login" });
  await x.call(web, "report", { assignment: "A-002", status: "blocked", result: "No access", nothing_learned: "routine" });
  await x.ask(api, "p1", "git push");
  await x.paseo.agents.ref(api.id).respondToPermission({ requestId: "p1", response: { behavior: "deny", message: "Denied by the user." } });
  const board = new Board(x.root);
  const work = x.sent[1].text.split("\n\n---\n\n")[1];
  const resumed = (seat: string, text: string) => resumeMessage({ board, me: { root: x.root, role: seat === "supervisor" ? "supervisor" : "seat", seat }, open: seat === "supervisor" ? ["- A-001 api [open]: Login"] : [work], text });
  const sent = x.sent.map((s) => s.text);
  outdate(x);
  await x.call(sup, "assign", { seat: "api", summary: "Mail", ask: "Send a mail" });
  outdate(x);
  await x.call(api, "report", { assignment: "A-004", status: "done", result: "Sent", nothing_learned: "routine" });
  return [...sent, reminder("api", ["A-001", "A-003"], "paseo-"), silentNotice("api", ["A-001"]), COMPACT_COMMAND, resumed("api", reminder("api", ["A-001"], "paseo-")), resumed("supervisor", `${x.sent[5].text}\n\n---\n\n${silentNotice("api", ["A-001"])}`), ...x.sent.slice(-2).map((s) => s.text)]
    .map((s) => s.replaceAll(/\b[0-9a-f]{6}(?=: (?:api|web) )/g, "abc123"));
}

const pairOf = async (x: ReturnType<typeof setUp>) => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.boundaries;

test("a follow-up without a cause is a new request", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  const again = (more: object) => x.call(sup, "assign", { seat: "api", summary: "x", ask: "z", follow_up: "A-001", ...more });
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "blocked", result: "r", blocked_by: "supervisor" });
  await again({});
  await again({ cause: "other_seat" });
  for (const cause of ["seat_mistake", "unclear_request", "new_request", "answer"]) await again({ cause });
  assert.deepEqual(await pairOf(x), [], "none of these is about a boundary");
  assert.deepEqual(readFileSync(join(x.root, ".team/run/causes.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).cause), ["first", "new_request", "new_request", "seat_mistake", "unclear_request", "new_request", "answer"]);
});

test("a report and the follow-ups to it are one problem; the next report is another", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "web", summary: "x", ask: "y" });
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  const blocked = (question: string) => x.call(x.seat("api"), "report", { assignment: "A-002", status: "blocked", result: "r", question, blocked_by: "web" });
  const again = (more: object) => x.call(sup, "assign", { seat: "api", summary: "x", ask: "z", follow_up: "A-002", cause: "other_seat", other_seat: "web", what_was_wrong: "no script", ...more });
  await blocked("Where is the script?");
  await again({});
  await again({ what_was_wrong: "still no script" });
  let [pair] = await pairOf(x);
  assert.deepEqual([pair.seats, pair.assignments, pair.unrecorded, pair.problems.length], [["api", "web"], 2, 0, 1]);
  assert.deepEqual(pair.problems[0].said, [{ by: "api", line: "Where is the script?" }, { by: "supervisor", line: "no script" }, { by: "supervisor", line: "still no script" }]);
  await blocked("It is still missing.");
  await again({ cause: "seat_mistake" });
  [pair] = await pairOf(x);
  assert.equal(pair.problems.length, 2);
  assert.deepEqual(pair.problems[1].said, [{ by: "api", line: "It is still missing." }, { by: "supervisor", line: "says it was api's own mistake" }]);
  // A done report can hide a problem that only the supervisor sees.
  await x.call(x.seat("web"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "n", blocked_by: "api" });
  assert.equal((await pairOf(x))[0].problems.length, 2, "nothing blocks a seat that is done");
  await x.call(sup, "assign", { seat: "web", summary: "x", ask: "z", follow_up: "A-001", cause: "other_seat", other_seat: "api", what_was_wrong: "wrong port" });
  assert.equal((await pairOf(x))[0].problems.length, 3, "both directions belong to the pair");
});

test("what happened before causes were kept counts as unknown", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "web", summary: "x", ask: "y" });
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  rmSync(join(x.root, ".team/run/causes.jsonl"));
  assert.deepEqual(await pairOf(x), []);
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "z", follow_up: "A-002", cause: "other_seat", other_seat: "web", what_was_wrong: "late" });
  await x.call(sup, "assign", { seat: "api", summary: "new", ask: "y" });
  const [pair] = await pairOf(x);
  assert.deepEqual([pair.problems.length, pair.assignments, pair.unrecorded], [1, 3, 2]);
});

test("a damaged line costs only itself, and a failed note does not take back what a seat already received", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor"), log = join(x.root, ".team/run/causes.jsonl");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  const again = (what_was_wrong: string) => x.call(sup, "assign", { seat: "api", summary: "x", ask: "z", follow_up: "A-001", cause: "other_seat", other_seat: "web", what_was_wrong });
  appendFileSync(log, 'null\n{"at":"2026-12-23T00:00:00Z","assignm');
  await again("late");
  assert.deepEqual((await pairOf(x))[0].problems[0].said, [{ by: "supervisor", line: "late" }]);
  chmodSync(log, 0o444);
  t.mock.method(console, "error", () => undefined);
  assert.match(await again("wrong"), /^A-001 .*sent to api/);
  assert.match(await x.call(sup, "assign", { seat: "web", summary: "x", ask: "y" }), /^A-002 started web/);
  assert.match(x.sent.at(-2)!.text, /A-001 r3/);
  const { open } = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  assert.deepEqual(open.map((r) => [r.id, r.revision]), [["A-001", 3], ["A-002", 1]]);
});

test("two seats that commit at once take turns on the shared index", async (t) => {
  const x = setUp(t);
  commit(x.root, null, "start");
  write(join(x.root, "web/b.ts"), "x");
  await x.create();
  for (const s of ["api", "web"]) await x.call(x.seat("supervisor"), "assign", { seat: s, summary: "x", ask: "y" });
  const before = x.sent.length;
  await Promise.all([["api", "api/a.ts"], ["web", "web/b.ts"]].map(([s, f]) => x.ask(x.seat(s), `c-${s}`, `git add ${f} && git commit -m x -- ${f}`)));
  const at = x.answeredAt;
  assert.deepEqual(x.answers.map((a) => a.response.behavior), ["allow", "allow"]);
  assert.ok(at[1] - at[0] >= 1_600, `${at}`); // two seconds between the answers; the first is seen a little later on a busy machine
  assert.equal(x.sent.length, before, "nobody was asked");
});

test("what a request asked for and already existed reaches the supervisor, and none does not", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const report = async (already_there: string) => { await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "Renamed the button", already_there, nothing_learned: "routine" }); return x.sent.at(-1)!.text; };
  assert.match(await report("The move count, and a button named Again"), /\nAlready there \(tell the user\): The move count, and a button named Again\nChecks: /);
  assert.match(readFileSync(join(x.root, ".team/out/A-001-api.md"), "utf8"), /\nAlready there: The move count/);
  for (const none of ["none", "None.", "Nothing", "n/a"]) assert.doesNotMatch(await report(none), /Already there/);
});

const NEW = "\n\n---\n\n[new instructions] [capsule → ";
/** As if an update had changed what every member is told. */
test("a send that Paseo answers too late is recorded, and no second send is invited", async (t) => {
  const x = setUp(t);
  await x.create();
  const assign = (more: object = {}) => x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y", ...more });
  await assign();
  const wait = WAIT.paseo;
  t.after(() => { WAIT.paseo = wait; });
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  x.fail.hold = () => held;
  WAIT.paseo = 50;
  await assert.rejects(assign({ follow_up: "A-001" }), /It is not known whether A-001 r2 reached api[\s\S]*Do not call assign again before you have looked/);
  WAIT.paseo = wait;
  release();
  await settle();
  assert.match(x.sent.at(-1)!.text, /\[assignment: A-001 r2\]/);
  await assign({ follow_up: "A-001" });
  assert.match(x.sent.at(-1)!.text, /\[assignment: A-001 r3\]/, "the late one keeps its number");
});

test("a send that fails leaves a new assignment cancelled and a follow-up as it was, and the answer says which", async (t) => {
  const x = setUp(t);
  await x.create();
  const assign = (more: object = {}) => x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y", ...more });
  const row = (id: string) => new Board(x.root).rows().find((r) => r.id === id)!;
  const fails = async (more: object, ...says: RegExp[]) => {
    x.fail.send = true;
    const error: Error = await assign(more).then(() => assert.fail("it was sent"), (e) => e);
    x.fail.send = false;
    for (const s of says) assert.match(error.message, s);
  };
  await assign();
  await fails({}, /A-002 r1 was not sent to api: no connection\./, /A-002 is recorded as cancelled/);
  assert.match(row("A-002").status, /^cancelled/);
  new Board(x.root).close("A-001", "blocked: web");
  await fails({ follow_up: "A-001", type: "consult" }, /A-001 r2 was not sent/, /A-001 stays at r1/, /counts once/);
  assert.deepEqual([row("A-001").status, row("A-001").type], ["blocked: web", "task"]);
  await assign({ follow_up: "A-001" });
  assert.match(x.sent.at(-1)!.text, /\[assignment: A-001 r2\]/);
});

const outdate = (x: ReturnType<typeof setUp>) => {
  const file = join(x.root, ".team/run/instructions.json"), all = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries<any>(all).map(([k, v]) => [k, { ...v, role: "older" }]))));
};

test("changed instructions reach a seat once, after its next assignment, and a failed message is made up for", async (t) => {
  const x = setUp(t);
  await x.create();
  const assign = (more: object = {}) => x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y", ...more });
  await assign();
  await assign();
  assert.doesNotMatch(x.sent.at(-1)!.text, /new instructions/, "it has them from its first message");
  outdate(x);
  assert.equal(x.sent.length, 3, "nobody is woken for it");
  x.fail.send = true;
  await assert.rejects(assign(), /no connection/);
  x.fail.send = false;
  await assign();
  const { text } = x.sent.at(-1)!;
  assert.match(text, /^\[type: task\] \[assignment: A-004 r1\]/, "the assignment comes first");
  assert.ok(text.includes(`${NEW}api] `) && text.includes('You are the "api" member'));
  await assign();
  assert.doesNotMatch(x.sent.at(-1)!.text, /new instructions/);
  // A replaced seat starts with today's text.
  x.seat("api").archivedAt = "now";
  await assign();
  assert.doesNotMatch(x.sent.at(-1)!.text, /new instructions/);
});

test("the supervisor gets changed instructions with a report, or with its first tool result if the user wrote first", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  outdate(x);
  const said = await x.call(sup, "lookup", {});
  assert.ok(said.startsWith("Team page") && said.includes("\n\nKnowledge (") && said.includes(`${NEW}supervisor] `));
  assert.doesNotMatch(said, /Goal from the user|Start now/, "nothing that reads like a new request");
  assert.doesNotMatch(await x.call(sup, "lookup", {}), /new instructions/);
  outdate(x);
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "n" });
  assert.ok(x.sent.at(-1)!.text.includes(`${NEW}supervisor] `));
  assert.doesNotMatch(await x.call(sup, "lookup", {}), /new instructions/);
  // An update in the chat is not what the user asked for.
  x.written.push("Add a dark theme to the shop", x.sent.at(-1)!.text);
  (sup as any).updatedAt = "2";
  assert.equal((await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.asked.text, "Add a dark theme to the shop");
});

test("damaged lines about requests cost only themselves", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const log = join(x.root, ".team/run/permissions.jsonl");
  writeFileSync(log, '{"by":"user"}\nnull\n{"by":"nobody"}\n{"at":"2026-12-23T00:00:00Z","memb');
  await x.ask(x.seat("api"), "r1", "npm test");
  assert.equal(x.approvals.audit(x.root).approved, 1);
  assert.equal(JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!).by, "auto");
});

test("a request is never left without an answer: damaged or missing team files, and a Paseo that does not answer", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y", extra_files: ["package.json"] });
  const api = x.seat("api"), board = join(x.root, ".team/board.md"), text = readFileSync(board, "utf8"), waiting = () => x.approvals.pending(x.root).map((r) => r.requestId);
  writeFileSync(board, text.replace(/## Assignments[^]*?(?=## )/, ""));
  await x.ask(api, "a1", "ls"); await x.ask(api, "a2", "git push");
  assert.deepEqual([x.answers.map((a) => a.id), waiting()], [["a1"], ["a2"]], "no table of assignments");
  writeFileSync(board, text);
  rmSync(join(x.root, ".team/team.local.json"));
  await x.ask(api, "b1", "ls"); await x.ask(api, "b2", "git push");
  rmSync(join(x.root, ".team"), { recursive: true });
  await x.ask(api, "c1", "ls"); await x.ask(api, "c2", "git push");
  assert.deepEqual([x.answers.map((a) => a.id), waiting(), existsSync(join(x.root, ".team"))], [["a1", "b1", "c1"], ["a2", "b2", "c2"], false]);

  // Paseo fails once, and then for good.
  let failures = 1;
  const flaky = { ...x.paseo, agents: { ref: (id: string) => ({ ...x.paseo.agents.ref(id), refresh: async () => { if (failures-- > 0) throw new Error("no connection"); return x.paseo.agents.ref(id).refresh(); } }) } } as unknown as PaseoApi;
  api.pendingPermissions.push({ ...request("ls"), id: "d1" });
  await x.approvals.consider(flaky, api.id, "d1");
  failures = 1e9;
  await x.approvals.consider(flaky, api.id, "d2", undefined, { agent: api, request: { ...request("git push"), id: "d2" } });
  assert.deepEqual([x.answers.at(-1)!.id, waiting().at(-1)], ["d1", "d2"]);
  rmSync(x.root, { recursive: true });
  await x.ask(api, "e1", "ls");
  assert.match(x.approvals.pending(x.root).at(-1)!.reason, /could not be checked/, "not even the folder is there");
});

test("a denial while a command waits for its turn on the index is the user's, and the seat hears of it", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api");
  await x.ask(api, "g1", "git add a");
  const second = x.ask(api, "g2", "git commit -m x -- a", "call");
  await settle();
  await x.paseo.agents.ref(api.id).respondToPermission({ requestId: "g2", response: { behavior: "deny", message: "Denied by the user." } });
  await second;
  assert.deepEqual(x.answers.map((a) => [a.id, a.response.behavior]), [["g1", "allow"], ["g2", "deny"]], "no second answer");
  const last = JSON.parse(readFileSync(join(x.root, ".team/run/permissions.jsonl"), "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([last.by, last.decision], ["user", "deny"]);
  assert.match(x.sent.at(-1)!.text, /git commit -m x -- a\n\nThe user denied it\.\n/);
  await x.ask(api, "g3", "git commit -m x -- a", "call");
  assert.equal(x.approvals.audit(x.root).approved, 2, "the denied call was not remembered as allowed");
});

test("a denial while Paseo is still being asked is in the log, and the seat hears of it", async (t) => {
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api"), asked = { ...request("git push"), id: "e1" };
  api.pendingPermissions.push(asked);
  const failing = { ...x.paseo, agents: { ref: (id: string) => ({ ...x.paseo.agents.ref(id), refresh: async () => { throw new Error("no connection"); } }) } } as unknown as PaseoApi;
  const judged = x.approvals.consider(failing, api.id, "e1", undefined, { agent: api, request: asked });
  await settle();
  await x.paseo.agents.ref(api.id).respondToPermission({ requestId: "e1", response: { behavior: "deny", message: "Denied by the user." } });
  await judged;
  const last = JSON.parse(readFileSync(join(x.root, ".team/run/permissions.jsonl"), "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual([last.by, last.decision, last.what, x.approvals.pending(x.root).length], ["user", "deny", "git push", 0]);
  assert.match(x.sent.at(-1)!.text, /git push\n\nThe user denied it\./);
});

test("a card offers Compact from 50k once the recorded cache has run out, and from 120k always", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor") as Agent & { persistence?: { sessionId: string }; lastUsage?: { contextWindowUsedTokens: number } };
  process.env.COPILOT_HOME = join(x.root, "copilot");
  sup.persistence = { sessionId: "s1" };
  const log = join(x.root, "copilot/session-state/s1/events.jsonl");
  const call = (expiresIn?: number, model = sup.model) => JSON.stringify({ type: "session.usage_record", data: { usage: { model, inputTokens: 1, outputTokens: 0, ...(expiresIn === undefined ? {} : { cacheExpiresAt: new Date(Date.now() + expiresIn).toISOString() }) } } });
  const offered = async (used: number) => {
    sup.lastUsage = { contextWindowUsedTokens: used };
    return offersCompact((await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members[0]);
  };
  assert.deepEqual([await offered(60_000), await offered(120_000)], [false, true], "no log");
  write(log, `${call()}\n`);
  assert.equal(await offered(60_000), false, "no recorded expiry");
  appendFileSync(log, `${call(3_600_000)}\n`);
  assert.deepEqual([await offered(60_000), await offered(130_000)], [false, true], "an hour ahead");
  appendFileSync(log, `${call(-1000)}\n${call(3_600_000, "another-model")}\n`);
  assert.deepEqual([await offered(49_999), await offered(50_000), await offered(60_000), await offered(120_000)], [false, true, true, true], "passed");
  appendFileSync(log, `${call(60_000)}\n`);
  assert.equal(await offered(60_000), false, "warm again after a call");
  t.mock.method(Date, "now", ((real) => () => real() + 61_000)(Date.now));
  assert.equal(await offered(60_000), true, "runs out while the log stays as it is");

  // The member's own size moves the card's offer and the reading of the expiry along with the wake.
  saveShorten(new Board(x.root), "supervisor", 80_000);
  assert.deepEqual([await offered(79_999), await offered(80_000)], [true, true], "expired: still from 50k");
  appendFileSync(log, `${call(3_600_000)}\n`);
  assert.deepEqual([await offered(79_999), await offered(80_000)], [false, true], "warm");
  assert.equal((await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members[0].shorten!.at, 80_000);

  // Switched to Luna for a compaction: the card still reads the size from the member's own model.
  const own = sup.model!;
  saveShorten(new Board(x.root), "supervisor", 200_000);
  write(join(x.root, ".team/run/context.json"), JSON.stringify({ supervisor: { used: 1, max: 1_000_000, model: own } }));
  sup.model = COMPACT.model;
  t.mock.method(x.compactor, "view", () => ({ compacting: true, held: null, model: own, last: null }));
  const card = (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members[0];
  assert.deepEqual([card.shorten!.at, card.model.endsWith(own)], [200_000, true]);
});

test("a card knows the window from the running turn's first call, and a turn that ends keeps the chat's context setting with it", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor") as Agent & { persistence?: { sessionId: string }; lastUsage?: object };
  process.env.COPILOT_HOME = join(x.root, "copilot");
  sup.persistence = { sessionId: "s1" };
  const log = join(x.root, "copilot/session-state/s1/events.jsonl");
  const shown = async () => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members[0].shorten!;
  write(log, `${JSON.stringify({ type: "session.start", data: { contextTier: "long_context" } })}\n`);
  assert.deepEqual([(await shown()).window, (await shown()).sizes.at(-1)], [null, 120_000]);
  appendFileSync(log, `${JSON.stringify({ type: "session.usage_record", data: { usage: { model: sup.model, inputTokens: 1, outputTokens: 0, maxPromptTokens: 872_000 } } })}\n`);
  assert.deepEqual([(await shown()).window, (await shown()).sizes.at(-1)], [872_000, 400_000]);

  sup.lastUsage = { contextWindowUsedTokens: 1, contextWindowMaxTokens: 922_000 };
  await rememberContext(x.paseo, sup.id, { root: x.root, role: "supervisor", seat: "supervisor" });
  assert.equal(JSON.parse(readFileSync(join(x.root, ".team/run/context.json"), "utf8")).supervisor.tier, "long_context");
  assert.equal((await shown()).window, 922_000, "what Paseo says of the member itself, under the same setting");
});
