// Claude Code members: their requests in the form Claude Code 2.1.358 sends them through Paseo 0.22.3, without a list of actions.
import assert from "node:assert/strict";
import { linkSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { asWritten, noMentions } from "../server/claude.ts";
import { eventsDir } from "../server/event-store.ts";
import { COMPACT_COMMAND } from "../server/instructions.ts";
import { describe, judge } from "../server/rules.ts";
import { CLAUDE_OPTIONS, createTeam } from "../server/team.ts";
import { queuedAs } from "../server/told.ts";
import { COMPACTION_MAY_RUN, COMPACTION_NOT_KNOWN, denialFor, IDENTITY } from "../shared/team.ts";
import { CLAUDE_STARTED, setUp, type Agent } from "./paseo.ts";
import { tmpdir } from "./core/helpers/teamkit.ts";

let calls = 0;
const call = (name: string, input: Record<string, unknown>, more: object = {}): any => ({ id: `permission-${++calls}`, provider: "claude", name, kind: "tool", description: "Capsule decides", input,
  detail: name === "Bash" ? { type: "shell", command: input.command } : { type: "unknown", input, output: null }, metadata: { toolUseId: `toolu_${calls}` }, ...more });
const bash = (command: string) => call("Bash", { command, description: "probe" });
const mcp = (server: string, tool: string, input: object = {}) => call(`mcp__${server}__${tool}`, input as Record<string, unknown>, { mcp: { server, tool } });

async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "claude/s", seats: [{ name: "api", owns: ["api/**"], model: "claude/m" }, { name: "web", owns: ["web/**"], model: "copilot/m" }] });
  rmSync(join(eventsDir(x.root), "decides.json"));
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api");
  const ask = async (request: any, who: Agent = api) => {
    who.pendingPermissions.push(request);
    await x.approvals.consider(x.paseo, who.id, request.id);
    return x.answers.find((a) => a.id === request.id)?.response;
  };
  return { ...x, api, ask };
}

test("Claude's calls are judged by the rules: ordinary work runs, the risky and the unknown wait", async (t) => {
  const x = await team(t), file = (name: string) => join(x.root, name);
  for (const request of [bash("npm test"), bash("git status && git log -3"), call("Read", { file_path: file("api/a.ts") }), call("Write", { file_path: file("api/b.ts"), content: "1" }),
    call("Edit", { file_path: file("api/a.ts"), old_string: "x", new_string: "y", replace_all: false }), call("NotebookEdit", { notebook_path: file("api/n.ipynb"), new_source: "2" }),
    call("ToolSearch", { query: "select:WebFetch" }), call("Agent", { description: "probe", prompt: "look" }), call("WebFetch", { url: "https://example.com/", prompt: "p" }), call("TaskStop", { task_id: "1" }),
    call("Monitor", { command: "tail -f api/a.ts", description: "watch" }), mcp("paseo", "report"), mcp("paseo", "lookup"), mcp("paseo", "list_agents"), mcp("stub", "peek")])
    assert.deepEqual(await x.ask(request), { behavior: "allow" }, `${request.name} ${JSON.stringify(request.input)}`);
  const waiting: [any, RegExp][] = [
    [bash("git push"), /sends work to a remote/], [bash("vercel deploy --prod"), /deploys/], [bash("cat ~/.ssh/id_rsa"), /secret|key/i], [bash("rm -rf ../elsewhere"), /outside the workspace/],
    [call("Read", { file_path: "~/.ssh/id_rsa" }), /secret|key/i], [call("Write", { file_path: join(homedir(), "notes.txt"), content: "1" }), /outside the workspace/],
    [call("Edit", { file_path: "~/notes.txt", old_string: "a", new_string: "b" }), /outside the workspace/], [call("NotebookEdit", { notebook_path: "/opt/n.ipynb", new_source: "2" }), /outside the workspace/],
    [call("Monitor", { command: "git push", description: "watch" }), /sends work to a remote/], [call("Monitor", { ws: { url: "wss://example.com" } }), /connection/],
    [call("Bash", { description: "no command" }), /could not be read/], [call("Workflow", { script: "x" }), /does not know \(Workflow\)/], [call("PowerShell", { command: "ls" }), /does not know/],
    [call("mcp__x__y", {}), /does not know/], [call("Agent", { prompt: "p", isolation: "remote" }), /outside this machine/], [call("CronCreate", { cron: "0 9 * * *", prompt: "p", durable: true }), /later/],
    [call("SendMessage", { to: "bridge:abc", message: "m" }), /another session/], [mcp("slack", "send_message"), /beyond this machine/], [mcp("paseo", "kill_agent"), /your own Paseo/],
    ...["create_agent", "create_terminal", "start_workspace_script"].map((tool): [any, RegExp] => [mcp("paseo", tool), /does not check/]),
  ];
  for (const [request, why] of waiting) {
    assert.equal(await x.ask(request), undefined, `${request.name} ${JSON.stringify(request.input)}`);
    const card = x.approvals.pending(x.root).find((p) => p.requestId === request.id)!;
    assert.match(card.reason, why, request.name);
    assert.equal(card.simple, true, "the card can answer it");
  }
  assert.equal((await x.ask(mcp("paseo", "respond_to_permission")))!.behavior, "deny");
  assert.equal((await x.ask(mcp("paseo", "send_agent_prompt")))!.behavior, "deny");
  assert.match((await x.ask(call("EnterWorktree", { name: "w" })) as any).message, /team's folder/);
});

test("a Claude question and the end of plan mode go to the user, and an empty list of actions is no list", async (t) => {
  const x = await team(t);
  const question = call("AskUserQuestion", { questions: [{ question: "Q?" }] }, { kind: "question", title: "Q?", detail: undefined });
  const plan = call("ExitPlanMode", {}, { kind: "plan", actions: [{ id: "reject", behavior: "deny" }, { id: "implement", behavior: "allow" }], metadata: { toolUseId: "p", planText: "Do it" } });
  for (const request of [question, plan]) assert.equal(await x.ask(request), undefined);
  assert.deepEqual(x.approvals.pending(x.root).map((p) => [p.title, p.simple]), [["has a question", false], ["has a plan to approve", false]]);
  const context = { root: x.root, cwd: x.root, role: "seat" as const, seat: "api", owners: [] };
  assert.equal(judge({ ...bash("npm test"), actions: [] }, context).stop, undefined);
  assert.equal(judge({ ...bash("npm test"), actions: [{ id: "implement", behavior: "allow" }] }, context).stop, "cannot be allowed once");
  assert.equal(judge({ ...bash("npm test"), provider: "copilot" }, context).stop, "cannot be allowed once");
});

test("Claude writes its own plan file unasked, and nothing else under ~/.claude", (t) => {
  const home = tmpdir(t, "home-"), before = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = before; });
  // The made-up home is in a temp folder, which anyone may change unless it is set apart.
  const root = tmpdir(t, "shop-"), plans = join(home, ".claude", "plans"), context = { root, cwd: root, role: "seat" as const, seat: "api", owners: [], apart: [realpathSync(home)] };
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(home, "secret.txt"), "");
  symlinkSync(join(home, "secret.txt"), join(plans, "link.md"));
  linkSync(join(home, "secret.txt"), join(plans, "hard.md"));
  const write = (path: string, name = "Write") => judge(call(name, { file_path: path, content: "plan" }), context).stop;
  for (const [path, name] of [[join(plans, "make-a-plan-1.md")], ["~/.claude/plans/a.md", "Edit"]]) assert.equal(write(path, name), undefined, path);
  for (const [path, name] of [
    [join(plans, "a.sh")], [join(plans, ".a.md")], [join(plans, "sub", "a.md")], [`${plans}/../settings.md`], [`${plans}/x/../a.md`], ["~/.claude/plans/x/../a.md"], ["~/x/../.claude/plans/a.md"], [join(home, ".claude", "a.md")], [join(home, ".claude", "settings.json")],
    [join(plans, "link.md")], [join(plans, "hard.md")], [join(plans, "a.md"), "MultiEdit"],
  ]) assert.ok(write(path, name), path);
  assert.ok(judge(bash("echo x > ~/.claude/plans/a.md"), context).stop);
  assert.ok(judge(call("Write", { file_path: join(plans, "a.md"), content: "x" }), { ...context, role: "supervisor" as const }).stop);
  rmSync(plans, { recursive: true });
  symlinkSync(root, plans);
  assert.ok(write(join(plans, "a.md")));
});

test("a Claude card says what the call does", async (t) => {
  const { root } = await team(t);
  assert.equal(describe(bash("cd api && git push origin main; npm test"), root).title, "wants to run git push and npm test");
  assert.equal(describe(call("Write", { file_path: join(root, "api/b.ts") }), root).title, "wants to write api/b.ts");
  assert.equal(describe(call("Workflow", {}), root).title, "wants to use Workflow");
});

test("Allow and Deny answer a Claude request, and a denial reaches Claude once without cutting its turn", async (t) => {
  const x = await team(t), before = x.sent.length, answer = (requestId: string, response: any) => x.paseo.agents.ref(x.api.id).respondToPermission({ requestId, response });
  x.api.status = "running";
  const allowed = bash("git push");
  await x.ask(allowed);
  await new Promise((r) => setTimeout(r, 1_200));
  await answer(allowed.id, { behavior: "allow", selectedActionId: "allow_once" });
  assert.equal(x.approvals.pending(x.root).length, 0);
  // From the card: the message carries the reason, and Claude reads it as the result.
  const carded = bash("git push");
  await x.ask(carded);
  await answer(carded.id, { behavior: "deny", message: denialFor(x.approvals.pending(x.root)[0].reason) });
  // Declined by a rule: the answer says why.
  await x.ask(mcp("paseo", "send_agent_prompt"));
  assert.equal(x.sent.length, before, "no note");
  // From Claude's own chat no reason is given: it follows as a note.
  const chat = bash("git push");
  await x.ask(chat);
  await answer(chat.id, { behavior: "deny", message: "Denied by user" });
  assert.deepEqual(x.sent.slice(before).map((s) => [s.to, s.how]), [["api", "queue"]]);
  assert.match(x.sent.at(-1)!.text, /needed approval because it sends work to a remote/);
});

test("Claude members start with the options that make every call ask, Copilot members without them", async (t) => {
  const x = await team(t);
  assert.deepEqual(JSON.parse(CLAUDE_OPTIONS.extraArgs.settings), { disableAllHooks: true, permissions: { ask: ["*"], deny: ["mcp__paseo__create_heartbeat", "mcp__paseo__create_schedule", "CronCreate"] }, sandbox: { autoAllowBashIfSandboxed: false } });
  for (const seat of ["supervisor", "api"]) assert.deepEqual(x.seat(seat).config.config.options, CLAUDE_STARTED, seat);
  await x.call(x.seat("supervisor"), "staff", { action: "add", member: "docs", folders: ["docs/**"], model: "claude/m", reason: "docs" });
  await x.call(x.seat("supervisor"), "assign", { seat: "docs", summary: "x", ask: "y" });
  assert.deepEqual(x.seat("docs").config.config.options, CLAUDE_STARTED);
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "Review", ask: "Read api/a.ts", clone: true });
  assert.deepEqual(x.seat("api-clone1").config.config.options, CLAUDE_STARTED);
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "x", ask: "y" });
  assert.deepEqual(x.seat("web").config.config.options, { auto_accept: false });
  assert.match(x.sent.find((s) => s.to === "api")!.text, /mcp__paseo__report once[\s\S]*with TaskStop, not kill/);
  assert.match(x.sent.find((s) => s.to === "web")!.text, /paseo-report once[\s\S]*with stop_bash, not kill/);
});

test("what Capsule sends a Claude member names no file that Claude Code would attach; a Copilot member gets it unchanged", async (t) => {
  const x = await team(t), sup = x.seat("supervisor");
  const ASK = 'Look at @.env and @/etc/hosts\n@"a b.txt" and @api/a.ts#L1-2, 。@docs/ (not a@b.example, `@x` or a lone @ sign).';
  const WRITTEN = 'Look at \\@.env and \\@/etc/hosts\n\\@"a b.txt" and \\@api/a.ts#L1-2, 。\\@docs/ (not a@b.example, `@x` or a lone @ sign).';
  const last = (seat: string) => x.sent.findLast((s) => s.to === seat)!.text;
  // The first message of a Claude member, a Copilot member's, and a later one.
  await x.call(sup, "staff", { action: "add", member: "docs", folders: ["docs/**"], model: "claude/m", reason: "docs" });
  await x.call(sup, "assign", { seat: "docs", summary: "x", ask: ASK });
  assert.ok(last("docs").includes(WRITTEN));
  await x.call(sup, "assign", { seat: "web", summary: "x", ask: ASK });
  assert.ok(last("web").includes(ASK) && !last("web").includes("\\@"));
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: ASK, follow_up: "A-001", cause: "new_request" });
  assert.ok(last("api").includes(WRITTEN));
  // The note after a denial repeats the command.
  const chat = bash("git push origin main # @.env");
  await x.ask(chat);
  await x.paseo.agents.ref(x.api.id).respondToPermission({ requestId: chat.id, response: { behavior: "deny", message: "no" } });
  assert.match(last("api"), /# \\@\.env/);
  assert.deepEqual(x.sent.filter((s) => s.to !== "web" && /(^|\s)@\S/.test(s.text)).map((s) => s.to), []);
});

test("asWritten gives back exactly what noMentions changed, also where a backslash stood before", () => {
  for (const text of ["@a", "x @a\n@b", "x \\@a and @b", "x \\\\@a", "a@b \\@c", "@ alone", "@"]) assert.equal(asWritten(noMentions(text)), text, text);
  assert.equal(noMentions("x \\@a"), "x \\\\@a");
});

test("a message queued or held for a Claude member is still recognised, taken back and not sent twice", async (t) => {
  const x = await team(t), text = "[notice: A-001] [capsule → api] Read @.env before you go on.";
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "x", ask: "y" });
  const web = x.seat("web");
  x.api.status = web.status = "running";
  await x.compactor.wake(x.paseo, x.api.id, text);
  assert.deepEqual(x.api.queue.map((i) => i.text), [noMentions(text)]);
  assert.deepEqual(await x.compactor.stillWaits(x.paseo, x.api.id, queuedAs(text)), { held: false, queued: true });
  const before = x.sent.length, lost = (agentId: string, said: string) => (x.watch as unknown as { lost(p: unknown, a: string, t: string, s: true): Promise<boolean> }).lost(x.paseo, agentId, said, true);
  assert.equal(await lost(x.api.id, text), false, "queued");
  x.written.push(noMentions(text));
  const [waiting] = x.api.queue.splice(0);
  assert.equal(await lost(x.api.id, text), false, "said");
  assert.equal(x.sent.length, before);
  x.api.queue.push(waiting);
  // Taken along by one that overtakes it, escaped once.
  await x.compactor.wake(x.paseo, x.api.id, "[notice: A-001] [capsule → api] Stop.", true, { id: "A-001" });
  assert.deepEqual(x.api.queue, []);
  assert.ok(x.sent.at(-1)!.text.includes("Read \\@.env before") && !x.sent.at(-1)!.text.includes("\\\\"));
  await x.compactor.wake(x.paseo, x.api.id, text);
  assert.equal(await x.compactor.drop(x.paseo, x.api.id, queuedAs(text)), true);
  assert.deepEqual(x.api.queue, []);
  // Held for a member the user stopped: kept as written, escaped when it goes out.
  const count = x.sent.length;
  assert.equal(await x.compactor.wake(x.paseo, x.api.id, text, false, undefined, undefined, undefined, () => true), "kept");
  assert.deepEqual([x.sent.length, (await x.compactor.stillWaits(x.paseo, x.api.id, queuedAs(text))).held], [count, true]);
  await x.compactor.wake(x.paseo, x.api.id, "[notice: A-001] [capsule → api] Go on.");
  assert.ok(x.sent.length === count + 1 && x.sent.at(-1)!.text.startsWith(noMentions(text)));
  x.api.queue.splice(0);
  // A Copilot member's queue is read as it is, backslashes included.
  const theirs = "[notice: A-002] [capsule → web] Type \\@scope/pkg.";
  await x.compactor.wake(x.paseo, web.id, theirs);
  assert.equal(await x.compactor.drop(x.paseo, web.id, queuedAs(theirs)), true);
  assert.deepEqual(web.queue, []);
});

test("a Claude member's question and its answer reach a Claude member escaped, also outside the quoted lines", async (t) => {
  const x = await team(t), sup = x.seat("supervisor"), ASK = "Look at @.env\nand @/etc/hosts";
  await x.call(sup, "staff", { action: "add", member: "docs", folders: ["docs/**"], model: "claude/m", reason: "docs" });
  await x.call(sup, "assign", { seat: "docs", summary: "x", ask: "y" });
  const last = (seat: string) => x.sent.findLast((s) => s.to === seat)!.text, ask = (who: string, input: object) => x.call(x.seat(who), "ask", input);
  // The first call of a member only shows what is already known.
  for (let n = 0; n < 2 && !/\[notice: Q-1\]/.test(last("api")); n++) await ask("docs", { to: "api", question: ASK });
  assert.ok(last("api").includes("> Look at \\@.env\n> and \\@/etc/hosts"));
  await ask("api", { id: "Q-1", answer: ASK });
  assert.ok(last("docs").includes("> Look at \\@.env\n> and \\@/etc/hosts"));
  assert.ok(last("docs").includes("You asked: Look at \\@.env and \\@/etc/hosts"));
});

test("while Paseo does not show a member, its queued message is not called gone and nothing is sent to it", async (t) => {
  const x = await team(t), text = "[notice: A-001] [capsule → api] Install @scope/pkg.";
  x.api.status = "running";
  await x.compactor.wake(x.paseo, x.api.id, text);
  const blind: any = { ...x.paseo, agents: { ref: (id: string) => ({ ...x.paseo.agents.ref(id), refresh: async () => { throw new Error("no connection"); } }) } };
  assert.deepEqual(await x.compactor.stillWaits(blind, x.api.id, queuedAs(text)), { held: false, queued: undefined });
  assert.equal(await x.compactor.drop(blind, x.api.id, queuedAs(text)), false);
  const before = x.sent.length;
  await assert.rejects(x.compactor.wake(blind, x.api.id, "[notice: A-001] [capsule → api] Stop.", true, { id: "A-001" }), /nothing was sent/);
  await assert.rejects(x.compactor.wake(blind, x.api.id, "[notice: A-001] [capsule → api] Read @.env."), /nothing was sent/);
  assert.deepEqual([x.sent.length, x.api.queue.length], [before, 1]);
  assert.equal(await x.compactor.drop(x.paseo, x.api.id, queuedAs(text)), true);
});

test("an @ import that a Claude member writes into a file Claude Code reads by itself waits for the user", async (t) => {
  const x = await team(t), file = (name: string) => join(x.root, name);
  const write = (name: string, content: string) => call("Write", { file_path: file(name), content });
  for (const request of [write("api/CLAUDE.md", "Use npm. Ask a@b.example about \\@x."), write("api/notes.md", "@.env"), write("api/CLAUDE.md.bak", "@.env")])
    assert.deepEqual(await x.ask(request), { behavior: "allow" }, JSON.stringify(request.input));
  for (const request of [write("api/CLAUDE.md", "Notes: @../.env"), write("api/claude.local.md", "**@../.env**"), write("api/AGENTS.md", "- @x"), write("api/.claude/rules/a.md", "@y"),
    call("Edit", { file_path: file("api/CLAUDE.md"), old_string: "x", new_string: "@../.env" }), call("MultiEdit", { file_path: file("api/CLAUDE.md"), edits: [{ old_string: "x", new_string: "see @y" }] })]) {
    assert.equal(await x.ask(request), undefined, JSON.stringify(request.input));
    assert.match(x.approvals.pending(x.root).find((p) => p.requestId === request.id)!.reason, /@ import/);
  }
});

test("a large or cold Claude member gets its message, is not switched and not compacted by itself", async (t) => {
  const x = await team(t), sup = x.seat("supervisor");
  for (const contextWindowUsedTokens of [60_000, 130_000]) {
    Object.assign(x.api, { lastUsage: { contextWindowUsedTokens } });
    const before = x.sent.length;
    await x.call(sup, "assign", { seat: "api", summary: "x", ask: `at ${contextWindowUsedTokens}`, follow_up: "A-001", cause: "new_request" });
    assert.deepEqual(x.sent.slice(before).map((s) => s.to), ["api"]);
    assert.ok(!x.sent.at(-1)!.text.includes(COMPACT_COMMAND) && x.sent.at(-1)!.text.includes(`at ${contextWindowUsedTokens}`));
  }
  assert.deepEqual([x.api.model, x.notes.length], ["m", 0]);
  assert.equal(x.api.metadata[IDENTITY].seat, "api");
});

test("the user compacts an idle Claude member: the command goes alone, and it worked only with a completed row newer than the send", async (t) => {
  const x = await team(t), id = x.api.id;
  const row = (status: string, timestamp = new Date().toISOString()) => (x.api.history ??= []).push({ timestamp, item: { type: "compaction", status, preTokens: 91_000 } });
  const last = () => x.compactor.view(x.root, id);
  const done = async () => { for (const stop = Date.now() + 20_000; !last().last && Date.now() < stop;) await new Promise((r) => setTimeout(r, 20)); return last().last!; };
  x.api.status = "idle";
  row("completed", "2020-01-01T00:00:00Z");
  const before = x.sent.length;
  await x.compactor.compactNow(x.paseo, id);
  assert.deepEqual(x.sent.slice(before).map((s) => [s.text, s.how]), [[COMPACT_COMMAND, "queue"]]);
  assert.deepEqual([last().compacting, last().last], [true, null]);
  await assert.rejects(x.compactor.compactNow(x.paseo, id), /already being compacted/);
  assert.equal(x.compactor.turnBegins(id), false, "the command's turn is no work");
  // A message that would interrupt waits behind the command, once.
  x.api.status = "running";
  await x.compactor.wake(x.paseo, id, "[report] meanwhile", true);
  assert.deepEqual(x.sent.slice(before + 1).map((s) => s.how), ["queue"]);
  assert.equal(x.api.queue.filter((i) => i.text.includes("meanwhile")).length, 1);
  row("loading");
  row("completed");
  assert.equal(x.compactor.turnOver(id, false), true);
  assert.equal(x.compactor.turnBegins(id), true, "what follows is the member's own");
  const result = await done();
  assert.deepEqual([result.compacted, result.before, result.after, last().compacting], [true, 91_000, null, false]);
  assert.equal(x.sent.length, before + 2);
  assert.equal(x.notes.length, 0);
});

test("a turn that began before the command is not taken for it, an idle member only is sent it, and an unreadable chat is not called a failure", async (t) => {
  const x = await team(t), id = x.api.id;
  const row = (status: string, trigger: string) => (x.api.history ??= []).push({ timestamp: new Date().toISOString(), item: { type: "compaction", status, trigger, preTokens: 91_000 } });
  const result = async () => { for (const stop = Date.now() + 20_000; !x.compactor.view(x.root, id).last && Date.now() < stop;) await new Promise((r) => setTimeout(r, 20)); return x.compactor.view(x.root, id).last!; };

  // A message of the user arrives while the queue is read.
  x.api.status = "idle";
  const ref = x.paseo.agents.ref.bind(x.paseo.agents), before = x.sent.length;
  x.paseo.agents.ref = ((agent: string) => {
    const r = ref(agent);
    return { ...r, queue: { ...r.queue, list: async () => { x.api.status = "running"; return r.queue.list(); } } };
  }) as typeof x.paseo.agents.ref;
  await assert.rejects(x.compactor.compactNow(x.paseo, id), /working/);
  x.paseo.agents.ref = ref as typeof x.paseo.agents.ref;
  assert.equal(x.sent.length, before);

  // A turn that began just before the send ends: the command still waits, so nothing is said yet.
  x.api.status = "idle";
  await x.compactor.compactNow(x.paseo, id);
  x.api.queue.push({ id: "c1", text: COMPACT_COMMAND, state: "queued" });
  row("completed", "auto");
  x.compactor.turnOver(id, false);
  for (const stop = Date.now() + 20_000; !x.compactor.view(x.root, id).compacting && Date.now() < stop;) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([x.compactor.view(x.root, id).compacting, x.compactor.view(x.root, id).last, x.notes.length], [true, null, 0]);
  x.api.queue.length = 0;
  row("completed", "manual");
  x.compactor.turnOver(id, false);
  assert.equal((await result()).compacted, true);

  x.fail.timeline = true;
  await x.compactor.compactNow(x.paseo, id);
  x.compactor.turnOver(id, false);
  for (const stop = Date.now() + 20_000; !x.notes.length && Date.now() < stop;) await new Promise((r) => setTimeout(r, 20));
  const last = x.compactor.view(x.root, id).last!;
  assert.deepEqual([last.compacted, last.error], [false, COMPACTION_NOT_KNOWN]);
  assert.match(x.notes[0].title, /was not checked/);
});

test("/compact that waits in a held queue is said to be taken back only when Paseo confirms it", async (t) => {
  const x = await team(t), id = x.api.id;
  t.mock.method(console, "error", () => {});
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  let answer: "yes" | "no" | "error" = "no";
  x.paseo.agents.ref = ((agent: string) => {
    const r = ref(agent);
    return { ...r, queue: { ...r.queue, list: async () => ({ held: true, items: x.api.queue }),
      withdraw: async () => { if (answer === "error") throw new Error("no connection"); return { withdrawn: answer === "yes" }; } } };
  }) as unknown as typeof x.paseo.agents.ref;
  for (const [given, error] of [["no", COMPACTION_MAY_RUN], ["error", COMPACTION_MAY_RUN], ["yes", "took /compact back"]] as const) {
    answer = given;
    x.api.status = "idle";
    x.api.queue.length = 0;
    await x.compactor.compactNow(x.paseo, id);
    x.api.queue.push({ id: "c1", text: COMPACT_COMMAND, state: "queued" });
    const before = x.notes.length;
    x.compactor.turnOver(id, false);
    for (const stop = Date.now() + 20_000; x.notes.length === before && Date.now() < stop;) await new Promise((r) => setTimeout(r, 20));
    const last = x.compactor.view(x.root, id).last!;
    assert.ok(last.error!.includes(error), `${given}: ${last.error}`);
    assert.equal(last.error!.includes("took"), given === "yes");
    if (given !== "yes") assert.equal(x.notes.at(-1)!.title, "/compact may still run for api");
  }
});

test("a Claude compaction whose turn ends without a completed row is said to have failed", async (t) => {
  const x = await team(t), id = x.api.id;
  x.api.status = "idle";
  x.api.history = [{ timestamp: "2020-01-01T00:00:00Z", item: { type: "compaction", status: "completed" } }];
  await x.compactor.compactNow(x.paseo, id);
  x.api.history.push({ timestamp: new Date().toISOString(), item: { type: "compaction", status: "loading" } });
  assert.equal(x.compactor.turnOver(id, true), true);
  for (const stop = Date.now() + 20_000; !x.notes.length && Date.now() < stop;) await new Promise((r) => setTimeout(r, 20));
  const { compacting, last } = x.compactor.view(x.root, id);
  assert.deepEqual([compacting, last?.compacted, last?.error], [false, false, "The chat was not compacted. Its chat says why."]);
  assert.match(x.notes[0].title, /was not compacted/);
});
