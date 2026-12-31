// A member keeps its role when its provider shortens the chat, also a provider that is not Copilot.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import contribute from "../index.server.ts";
import { news } from "../server/told.ts";
import { identityOf, openTeam } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { setUp, type Agent } from "./paseo.ts";

/** The team of the stand-in, with the plugin's own hooks on it. */
async function team(t: TestContext) {
  t.mock.method(console, "error", () => {});
  const x = setUp(t);
  await x.create();
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "Change the login", ask: "Change api/a.ts" });
  const hooks = new Map<string, (input: any, context: any) => Promise<any>>();
  const stop = contribute({ handle: () => {}, addHook: (name: string, fn: any) => void hooks.set(name, fn), notifications: { send: async () => ({ status: "sent" }) } } as never) as () => Promise<void>;
  t.after(stop);
  /** Paseo opening the member's chat, with a provider that takes a system prompt or one that takes none. */
  const open = (who: Agent, appendSystemPrompt: boolean, more: object = {}) => hooks.get("agent.open.before")!({ request: {
    agentId: who.id, provider: who.provider, reason: "resume", cwd: who.cwd, env: {}, tools: [], metadata: who.metadata, capabilities: { interactive: true, appendSystemPrompt }, ...more } }, { paseo: x.paseo });
  let entries: object[] = [];
  x.fail.page = () => ({ entries });
  const turn = async (who: Agent, compacted?: "completed" | "loading", at = new Date(Date.now() + 1000).toISOString()) => {
    entries = compacted ? [{ timestamp: at, item: { type: "compaction", status: compacted } }] : [];
    await hooks.get("agent.turn.after")!({ agent: who, outcome: { kind: "completed" }, turnId: "t1" }, { paseo: x.paseo });
  };
  const board = () => openTeam(x.root)!;
  const due = (who: Agent) => news(board(), identityOf(who.metadata)!, who.id)?.text ?? "";
  const addRule = (text: string) => writeFileSync(join(x.root, ".team/rules.md"), `${text}\n`);
  return { x, open, turn, due, addRule, board };
}

test("a provider that takes a system prompt has each member's role there, and Copilot does not get it again", async (t) => {
  const k = await team(t), sup = k.x.seat("supervisor"), api = k.x.seat("api");
  const lead = await k.open(sup, true, { appendSystemPrompt: ["Be kind."] });
  assert.equal(lead.appendSystemPrompt[0], "Be kind.");
  assert.match(lead.appendSystemPrompt[1], /role on the team as it was when this chat was opened[\s\S]*You are the supervisor of the "[\s\S]*Goal from the user:/);
  assert.match((await k.open(api, true)).appendSystemPrompt[0], /You are the "api" member/);
  assert.equal((await k.open(api, false)).appendSystemPrompt, undefined);
  assert.equal((await k.open(api, false, { capabilities: undefined })).appendSystemPrompt, undefined);
});

test("after a shortening the role goes again only if the system prompt holds an older one", async (t) => {
  const k = await team(t), api = k.x.seat("api");
  await k.open(api, true);
  await k.turn(api, "completed");
  assert.equal(k.due(api), "", "the system prompt holds today's role");

  k.addRule("- Answer in French.");
  const first = k.due(api);
  assert.match(first, /\[new instructions\] \[capsule → api\][\s\S]*Answer in French/);
  news(k.board(), identityOf(api.metadata)!, api.id)!.sent();
  await k.turn(api);
  assert.equal(k.due(api), "", "nothing was shortened");
  await k.turn(api, "loading");
  assert.equal(k.due(api), "", "not shortened yet");
  await k.turn(api, "completed", "2026-01-01T00:00:00Z");
  assert.equal(k.due(api), "", "shortened before the role was sent");
  await k.turn(api, "completed");
  assert.match(k.due(api), /\[new instructions\] \[capsule → api\][\s\S]*Answer in French/);
});

test("a provider without a system prompt that shows a shortening gets the role with the next message", async (t) => {
  const k = await team(t), sup = k.x.seat("supervisor");
  await k.open(sup, false);
  assert.equal(k.due(sup), "");
  await k.turn(sup, "completed");
  assert.match(k.due(sup), /\[new instructions\] \[capsule → supervisor\][\s\S]*You are the supervisor of/);
});

test("a shortened chat whose system prompt holds an older role is opened anew, before somebody writes to it", async (t) => {
  const k = await team(t), api = k.x.seat("api");
  // Copilot takes no system prompt: a provider that does, and whose background work Paseo can list.
  api.provider = "claude";
  api.persistence = { sessionId: "n" };
  await k.open(api, true);
  k.addRule("- Answer in French.");
  news(k.board(), identityOf(api.metadata)!, api.id)!.sent();
  api.status = "idle";
  let reopened = "";
  k.x.fail.reload = async () => { reopened = (await k.open(api, true)).appendSystemPrompt[0]; };
  await k.x.watch.reopen(k.x.paseo, k.x.root);
  assert.equal(reopened, "", "not before the chat was shortened");
  await k.turn(api, "completed");
  await k.x.watch.reopen(k.x.paseo, k.x.root);
  assert.match(reopened, /Answer in French/);
  reopened = "";
  await k.x.watch.reopen(k.x.paseo, k.x.root);
  assert.equal(reopened, "", "once");
});

test("after Claude's own shortening, open work goes once with the next message, as the board has it then", async (t) => {
  const k = await team(t), api = k.x.seat("api"), sup = k.x.seat("supervisor");
  for (const a of [api, sup]) a.provider = "claude";
  await k.open(api, true);
  await k.open(sup, true);
  const deliver = (a: typeof api) => news(k.board(), identityOf(a.metadata)!, a.id)?.sent();
  deliver(api);
  deliver(sup);
  assert.equal(k.due(api), "");
  await k.turn(api, "completed");
  const first = k.due(api);
  assert.match(first, /^\[chat shortened\] \[capsule → api\][^]*# Open work\n\n- A-001 api \[open\]: Change the login(\n|$)/);
  await k.x.call(sup, "close", { assignment: "A-001", outcome: "cancelled", note: "not needed" });
  deliver(api);
  assert.equal(k.due(api), "", "once");

  await k.turn(api, "completed", new Date(Date.now() + 5000).toISOString());
  assert.match(k.due(api), /No assignment waits for your work: any you had is reported, waiting for an answer, cancelled or closed\./);
  assert.doesNotMatch(k.due(api), /- A-001|Change the login/);
  // A message that was queued before the shortening has nothing of this: the member's next team call brings it.
  assert.match(await k.x.call(api, "lookup", {}), /\[chat shortened\] \[capsule → api\]/);
  assert.equal(k.due(api), "", "once");
  await k.turn(sup, "completed");
  assert.match(k.due(sup), /\[chat shortened\] \[capsule → supervisor\][^]*# What you know[^]*# Open work/);
});

test("a clone in its own worktree is told that it works there, in its system prompt and after", async (t) => {
  const k = await team(t), api = k.x.seat("api");
  k.board().updateLocal((l) => {
    (l.copies ??= {})["api-clone1"] = { of: "api", assignment: "A-002", worktree: "/tmp/tree-of-the-clone", into: "develop", branch: "api-clone1-work" };
  });
  const clone = { ...api, id: "clone-agent", metadata: { [IDENTITY]: { ...api.metadata[IDENTITY], seat: "api-clone1" } } };
  const opened = await k.open(clone, true);
  assert.match(opened.appendSystemPrompt[0], /temporary clone of the "api" member[\s\S]*your own git worktree \/tmp\/tree-of-the-clone, on branch api-clone1-work/);
});
