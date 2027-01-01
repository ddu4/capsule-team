// Compaction before a wake, against a stand-in for Paseo and Copilot that writes the same event log as the real one.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { Compactor, entries, readEvents, type Host } from "../server/compaction.ts";
import { Board } from "../server/core/board.ts";
import { COMPACT_COMMAND, envelope } from "../server/instructions.ts";
import { reload, StillReloading, WAIT } from "../server/queue.ts";
import { oweSkills } from "../server/skills.ts";
import { remember } from "../server/supervisor.ts";
import { CLAUDE_OPTIONS } from "../server/team.ts";
import { queuedAs, told } from "../server/told.ts";
import { COMPACT, IDENTITY } from "../shared/team.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";

const OWN = "claude-sonnet-5.6";
const WAITS = { poll: 2, confirm: 40, turn: 400, retry: 30, flush: 1, stop: 30, hook: 2, look: 5 };
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
/** Waits for a state: a fixed time is too short when the machine is busy. */
const until = async (ok: () => boolean) => { for (const stop = Date.now() + 20_000; !ok() && Date.now() < stop;) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok()); };
/** The compaction, if one began, is over and what waited for it went out. */
const over = (x: { compactor: { active(id: string): boolean } }) => until(() => !x.compactor.active("a1"));

type Setup = { tokens: number; /** Nothing says which instructions it has. */ untold?: boolean; warm?: boolean; status?: string; model?: string; said?: string; waits?: Partial<typeof WAITS> };
function setUp(t: TestContext, { tokens, warm = false, status = "closed", model = OWN, said, untold, waits = {} }: Setup) {
  const root = tmpdir(t, "compact-");
  process.env.COPILOT_HOME = join(root, "copilot");
  write(join(root, ".team/team.toml"), '[team]\nname = "shop"\ngoal = "Ship it"\n\n[[seat]]\nname = "api"\nrole = "repo"\nprefix = "API"\nowns = ["api/**"]\n');
  write(join(root, ".team/board.md"), "# Team board: shop\n\n## Assignments\n| id | type | seat | summary | status | links |\n|---|---|---|---|---|---|\n| A-001 | task | api | Add login | open | |\n| A-002 | task | api | Old work | done: ok | |\n\n## Open work files\n");
  write(join(root, ".team/team.local.json"), JSON.stringify({ supervisor: "sup", seats: { api: "a1" }, paseo: { workspace_id: "w1", read_folders: [] } }));
  write(join(root, ".team/run/compacting.json"), "[]");
  const log = join(root, "copilot/session-state/s1/events.jsonl");
  write(log, "");
  const emit = (type: string, data: any, agentId?: string) => appendFileSync(log, `${JSON.stringify({ type, data, timestamp: new Date().toISOString(), ...(agentId ? { agentId } : {}) })}\n`);
  const use = (m: string, input: number, expires = 0) => emit("session.usage_record", { usage: { model: m, inputTokens: input, outputTokens: 0, cacheExpiresAt: new Date(Date.now() + expires).toISOString(), copilotUsage: { totalNanoAiu: 1e9 } } });
  const agent: any = { id: "a1", provider: "copilot", status, model, runtimeInfo: { model, sessionId: "s1", thinkingOptionId: "high" }, persistence: { sessionId: "s1" }, pendingPermissions: [], metadata: { [IDENTITY]: { root, role: "seat", seat: "api" } } };
  if (!untold) told(new Board(root), agent.metadata[IDENTITY], "a1")();
  const steps: string[] = [];
  const sent: string[] = [];
  const answers: any[] = [];
  const notes: any[] = [];
  /** What the test changes: called before each step takes effect; false makes it fail silently, as a refused switch does. */
  const on = { step: async (_step: string): Promise<boolean | void> => undefined };
  const paseo: any = { agents: { ref: () => ({
    refresh: async () => ({ agent: { ...agent } }),
    queue: { list: async () => ({ items: [], held: false }) },
    timeline: { refetch: async () => ({ entries: [] }) },
    respondToPermission: async (r: any) => { answers.push(r); },
    send: async (text: string) => {
      const step = text === COMPACT_COMMAND ? "compact" : "deliver";
      steps.push(step === "deliver" ? `deliver on ${agent.runtimeInfo.model}` : step);
      if (step === "deliver") sent.push(text);
      agent.status = "running";
      if (step !== "compact") emit("user.message", { content: text });
      void turn(step); // Paseo answers before the turn ends
    },
  }) } };
  const turn = async (step: string) => {
    if ((await on.step(step)) === false) return;
    if (step === "compact") {
      emit("session.compaction_start", {});
      emit("session.compaction_complete", { success: true, trigger: "manual", postCompactionTokens: 13_000, compactionTokensUsed: { model: agent.runtimeInfo.model, copilotUsage: { totalNanoAiu: 5e8 } } });
    } else {
      use(agent.runtimeInfo.model, 38_000);
    }
    agent.status = "idle";
  };
  const pick = (m: string, reasoningEffort: string | null = null) => { Object.assign(agent, { model: m }); agent.runtimeInfo.model = m; emit("session.model_change", { newModel: m, reasoningEffort }); };
  const client = { refreshAgent: async (_id: string) => {
    steps.push("reload");
    await on.step("reload");
    agent.status = "idle";
  }, applyAgentConfig: async (_id: string, c: any) => {
    if (!c.modelId) return pick(agent.model, c.thinkingOptionId);
    steps.push(`switch to ${c.modelId}${c.thinkingOptionId ? ` ${c.thinkingOptionId}` : ""}`);
    if ((await on.step(`switch to ${c.modelId}`)) !== false) pick(c.modelId, agent.status === "running" ? null : c.thinkingOptionId); // a model picked during a turn loses the effort
  } } as unknown as Host["client"];
  const notifications = { send: async (n: any) => { notes.push(n); return { status: "sent" }; } } as unknown as PluginNotifications;
  const make = () => { const c = new Compactor(notifications, Promise.resolve({ client, paseo }), { ...WAITS, ...waits }); t.after(() => c.stop()); return c; };
  emit("user.message", { content: said ?? envelope({ id: "A-001", revision: 1, type: "task", depth: "quick", seat: "api", ask: "Add a login route", acceptance: [] }) });
  use(model, tokens, warm ? 60_000 : -1);
  use("claude-haiku-5.5", 1_000, 60_000); // written before the line below marks it as a subagent's
  const lines = readFileSync(log, "utf8").trim().split("\n");
  write(log, `${[...lines.slice(0, -1), JSON.stringify({ ...JSON.parse(lines.at(-1)!), agentId: "sub" })].join("\n")}\n`);
  const effort = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).findLast((e) => e.type === "session.model_change").data.reasoningEffort;
  return { root, log, effort, emit, agent, steps, sent, answers, notes, on, paseo, client: client as any, pick, make, compactor: make(), last: () => entries(root).at(-1)! };
}
const FULL = [`switch to ${COMPACT.model}`, "compact", `switch to ${OWN} high`, `deliver on ${OWN}`];

test("a cold member is compacted by the cheap model, gets its own model and effort back, and one message with role and open work", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  assert.equal(await x.compactor.wake(x.paseo, "a1", "[report] first"), "compacting");
  assert.equal(await x.compactor.wake(x.paseo, "a1", "[report] second"), "compacting");
  assert.equal(x.compactor.view(x.root, "a1").compacting, true);
  await over(x);
  assert.deepEqual(x.steps, FULL);
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0], /^\[after compaction\][\s\S]*You are the "api" member[\s\S]*Add a login route[\s\S]*\[report\] first\n\n---\n\n\[report\] second$/);
  assert.doesNotMatch(x.sent[0], /Old work/);
  await x.compactor.turnEnded("a1", x.agent.metadata[IDENTITY]);
  const { reason, compacted, before, after, first, aiu } = x.last();
  assert.deepEqual([reason, compacted, before, after, first?.input, aiu], ["expired", true, 60_000, 13_000, 38_000, 0.5]);
  await x.compactor.wake(x.paseo, "a1", "next");
  assert.equal(x.sent.at(-1), "next");
});

test("after a compaction the supervisor gets its own knowledge and the check against the handover, and a team from before is asked there", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  Object.assign(x.agent.metadata[IDENTITY], { role: "supervisor", seat: "supervisor" });
  remember(new Board(x.root), { part: "work", text: "web calls what api serves" });
  assert.equal(await x.compactor.wake(x.paseo, "a1", "[report] first"), "compacting");
  await over(x);
  assert.match(x.sent[0], /^\[after compaction\][\s\S]*# What you know\n\nHow the work fits together:\n- SX-DEP-001 web calls what api serves\n\nCompare this with the HANDOVER[\s\S]*# New message\n\n\[report\] first/);
  assert.equal(x.sent[0].split("[notice: knowledge]").length, 2);
  await x.compactor.turnEnded("a1", x.agent.metadata[IDENTITY]);
  await x.compactor.wake(x.paseo, "a1", "next");
  assert.doesNotMatch(x.sent.at(-1)!, /notice: knowledge/);
});

test("a user message after a compaction does not lose the supervisor's knowledge: the next message carries it, once", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  Object.assign(x.agent.metadata[IDENTITY], { role: "supervisor", seat: "supervisor" });
  write(join(x.root, ".team/team.local.json"), JSON.stringify({ supervisor: "a1", seats: {}, paseo: { workspace_id: "w1", read_folders: [], asked_knowledge: true } }));
  told(new Board(x.root), x.agent.metadata[IDENTITY], "a1")();
  remember(new Board(x.root), { part: "work", text: "web calls what api serves" });
  await x.compactor.compactNow(x.paseo, "a1");
  await over(x);
  x.emit("user.message", { content: "one question first" });
  await x.compactor.wake(x.paseo, "a1", "[report] first");
  assert.match(x.sent.at(-1)!, /^\[report\] first\n\n---\n\n\[notice: knowledge\][\s\S]*# What you know[\s\S]*SX-DEP-001 web calls what api serves\n\nCompare this with the HANDOVER[\s\S]*You are the supervisor of/);
  await x.compactor.wake(x.paseo, "a1", "next");
  assert.equal(x.sent.at(-1), "next");
});

for (const overtaken of [true, false]) {
  test(`what a supervisor's message carried comes once with the next one after it is taken back${overtaken ? ", after a compaction the user's message overtook" : ""}`, async (t) => {
    const x = setUp(t, { tokens: 60_000, untold: true });
    Object.assign(x.agent.metadata[IDENTITY], { role: "supervisor", seat: "supervisor" });
    write(join(x.root, ".team/skills/my-code/SKILL.md"), '---\nname: my-code\ndescription: "d"\n---\nOurs.\n');
    write(join(x.root, ".team/team.toml"), `${readFileSync(join(x.root, ".team/team.toml"), "utf8")}\n[supervisor]\nskills = ["my-code"]\n`);
    remember(new Board(x.root), { part: "work", text: "web calls what api serves" });
    if (overtaken) {
      await x.compactor.compactNow(x.paseo, "a1");
      await over(x);
      x.emit("user.message", { content: "one question first" });
    }
    oweSkills(new Board(x.root), "supervisor", ["my-code"]);

    // The supervisor is in a turn: the message waits in Paseo's queue.
    let waiting: { id: string; text: string; state: string }[] = [];
    const ref = x.paseo.agents.ref();
    x.paseo.agents.ref = () => ({ ...ref,
      queue: { list: async () => ({ items: waiting, held: false }), withdraw: async () => { waiting = []; return { withdrawn: true }; } },
      send: async (text: string) => { waiting.push({ id: "q1", text, state: "queued" }); } });
    x.agent.status = "running";
    const due = () => [/# What you know|\[notice: knowledge\] \[capsule → supervisor\] You now keep/g, /Compare this with the HANDOVER/g, /\[new instructions\] \[capsule → supervisor\]/g, /Your team skills changed:\n- my-code/g]
      .map((part) => waiting[0].text.match(part)?.length ?? 0);
    const asked = () => waiting[0].text.split("You now keep your own knowledge").length - 1;
    // Once each: the knowledge (and, not yet asked, the request to write it down), the check, the role, the skill news.
    const all = () => { assert.deepEqual(due(), overtaken ? [2, 1, 1, 1] : [1, 0, 1, 1]); assert.equal(asked(), 1); };

    await x.compactor.wake(x.paseo, "a1", "[report] first");
    all();
    // Taken back as the gate does it, by the text it queued; no signals are due.
    assert.equal(await x.compactor.drop(x.paseo, "a1", queuedAs("[report] first")), true);
    assert.equal(waiting.length, 0);
    assert.equal(queuedAs("[report] first")("[report] first\n\n---\n\n[report] other"), false);
    await x.compactor.wake(x.paseo, "a1", "[report] second");
    all();
    waiting = [];
    await x.compactor.wake(x.paseo, "a1", "[report] third");
    assert.equal(waiting[0].text, "[report] third");
  });
}

test("a message that overtakes takes along what a compaction holds about its assignment, and it goes out once", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  const part = { id: "A-001", type: "task", depth: "quick", seat: "api", acceptance: [] } as const;
  const second = envelope({ ...part, revision: 2, ask: "Use cookies" }), third = envelope({ ...part, revision: 3, ask: "Use tokens" });
  let finishCompacting = () => {};
  const compacting = new Promise<void>((resolve) => { finishCompacting = resolve; });
  x.on.step = async (step) => { if (step === "compact") await compacting; };
  await x.compactor.wake(x.paseo, "a1", second);
  await x.compactor.wake(x.paseo, "a1", "[report] other");
  await x.compactor.wake(x.paseo, "a1", third, false, { id: "A-001" });
  finishCompacting();
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.equal(x.sent.length, 1);
  const [, after] = x.sent[0].split("# New message\n");
  assert.ok(after.indexOf("[report] other") < after.indexOf("Use tokens") && after.indexOf("Use tokens") < after.indexOf("Earlier about A-001") && after.indexOf("Earlier about A-001") < after.indexOf("Use cookies"));
  assert.equal(after.split("Use cookies").length, 2);
});

test("a follow-up that reads the queue while a compaction hands over its messages is not lost with the finished compaction", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  let release = () => {}, reading = false, follow = false;
  const gated = new Promise<void>((done) => { release = done; });
  x.paseo.agents.ref = ((ref) => () => ({ ...ref(), queue: { list: async () => {
    if (follow && !reading) { reading = true; await gated; }
    return { items: [], held: false };
  } } }))(x.paseo.agents.ref);
  await x.compactor.wake(x.paseo, "a1", "[report] first");
  follow = true;
  const second = x.compactor.wake(x.paseo, "a1", "[report] second", false, { id: "A-001", waits: false });
  await until(() => reading && x.sent.length === 1 && !x.compactor.active("a1"));
  release();
  await second;
  assert.equal(x.sent.filter((m) => m.includes("[report] second")).length, 1);
});

test("a message that arrives while the held ones are being handed over goes after them, and nothing twice", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  const part = { id: "A-001", type: "task", depth: "quick", seat: "api", acceptance: [] } as const;
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const send = x.paseo.agents.ref().send;
  let handing = false;
  x.paseo.agents.ref = ((ref) => () => ({ ...ref(), send: async (text: string) => { if (text.includes("Use cookies")) { handing = true; await arrived; } await send(text); } }))(x.paseo.agents.ref);
  await x.compactor.wake(x.paseo, "a1", envelope({ ...part, revision: 2, ask: "Use cookies" }));
  await until(() => handing);
  assert.equal(await x.compactor.unread(x.paseo, "a1"), true, "held by the compaction");
  await x.compactor.wake(x.paseo, "a1", envelope({ ...part, revision: 3, ask: "Use tokens" }), false, { id: "A-001" });
  arrive();
  await until(() => x.sent.length === 2 && !x.compactor.active("a1"));
  assert.equal(x.sent.length, 2);
  assert.doesNotMatch(x.sent[1], /Use cookies/);
});

test("a message that overtakes is not sent after the call gave up on Paseo's queue", async (t) => {
  const x = setUp(t, { tokens: 1_000, warm: true });
  const wait = WAIT.paseo;
  WAIT.paseo = 30;
  t.after(() => { WAIT.paseo = wait; });
  let answer = () => {};
  const late = new Promise<void>((resolve) => { answer = resolve; });
  const ref = x.paseo.agents.ref, withdrawn: string[] = [];
  const items = [{ id: "q", state: "queued" as const, text: "[type: task] [assignment: A-001 r1] go", enqueuedAt: "" }];
  x.paseo.agents.ref = () => ({ ...ref(), queue: { list: async () => { await late; return { items, held: false }; }, withdraw: async (id: string) => { withdrawn.push(id); return { withdrawn: true }; } } });
  await assert.rejects(x.compactor.wake(x.paseo, "a1", "Stop that", true, { id: "A-001" }), /did not show what waits|did not answer/);
  answer();
  await settle();
  assert.deepEqual([x.sent, withdrawn], [[], []]);
});

test("a signal held for a compaction counts as told only once it is delivered", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  x.agent.metadata[IDENTITY] = { root: x.root, role: "supervisor", seat: "supervisor" };
  write(join(x.root, ".team/team.local.json"), JSON.stringify({ supervisor: "a1", seats: {}, paseo: { workspace_id: "w1", read_folders: [] } }));
  const signal = { signal: "stuck", level: "wake", key: "stuck:api", mark: "1", about: ["api"], text: "api has had one command running for 20 minutes." };
  write(join(x.root, ".team/run/signals.json"), JSON.stringify({ waking: [signal] }));
  const told = () => Object.keys(JSON.parse(readFileSync(join(x.root, ".team/run/signals.json"), "utf8")).told ?? {});
  const ref = x.paseo.agents.ref();
  let down = true;
  x.paseo.agents.ref = () => ({ ...ref, send: async (text: string) => { if (down && text !== COMPACT_COMMAND) throw new Error("no connection"); return ref.send(text); } });
  t.mock.method(console, "error", () => {});
  assert.equal(await x.compactor.wake(x.paseo, "a1", `Capsule signal: ${signal.text}`), "compacting");
  await until(() => !!x.compactor.view(x.root, "a1").held);
  assert.deepEqual(told(), []);
  down = false;
  await until(() => !x.compactor.active("a1"));
  assert.deepEqual(told(), ["stuck:api"]);
});

test("after a compaction the supervisor gets the team page once, and a member does not", async (t) => {
  for (const role of ["supervisor", "seat"] as const) {
    const x = setUp(t, { tokens: 60_000 });
    let made = 0;
    x.compactor.page = async () => { made++; return "Team page\nStuck:\n- A-001 (api) is blocked"; };
    if (role === "supervisor") {
      x.agent.metadata[IDENTITY] = { root: x.root, role, seat: role };
      write(join(x.root, ".team/team.local.json"), JSON.stringify({ supervisor: "a1", seats: {}, paseo: { workspace_id: "w1", read_folders: [] } }));
    }
    await x.compactor.wake(x.paseo, "a1", "go on");
    await over(x);
    assert.match(x.sent[0], /^\[after compaction\]/);
    await x.compactor.turnEnded("a1", x.agent.metadata[IDENTITY]);
    await x.compactor.wake(x.paseo, "a1", "next");
    await over(x);
    assert.equal(x.sent.filter((s) => s.includes("# Team page")).length, role === "supervisor" ? 1 : 0, role);
    assert.equal(made, role === "supervisor" ? 1 : 0, role);
  }
});

test("open work is taken from each message by itself, not from all of them joined", async (t) => {
  const x = setUp(t, { tokens: 60_000, said: "[type: task] [assignment: A-001 r1] cut off" });
  x.emit("user.message", { content: "Reply: call report with assignment A-001, then end your turn" });
  await x.compactor.wake(x.paseo, "a1", "go");
  await over(x);
  assert.equal(x.sent[0].includes("cut off"), false);
  assert.match(x.sent[0], /# New message\n\ngo$/);
});

test("open work is carried over in the old message format too, and every revision of it", async (t) => {
  const old = "[assignment A-001] task from the supervisor\n\nAdd a login route\n\nWhen finished, blocked or unsure: stop any server you started, call report with assignment A-001, then end your turn.";
  const x = setUp(t, { tokens: 60_000, said: old });
  const part = { id: "A-001", type: "task", depth: "quick", seat: "api", acceptance: [] } as const;
  const second = envelope({ ...part, revision: 2, ask: "Also log out", acceptance: ["npm test passes"] }), other = envelope({ ...part, id: "A-0011", revision: 1, ask: "Not this" });
  for (const content of [second, other]) x.emit("user.message", { content });
  const third = envelope({ ...part, revision: 3, ask: "And a test" });
  await x.compactor.wake(x.paseo, "a1", third);
  assert.equal(x.compactor.holds("a1", "[assignment: A-001 r3]"), true);
  await over(x);
  assert.equal(x.sent[0].split("# Open work\n\n")[1], `${old}\n\n${second}\n\n# New message\n\n${third}`);
});

test("only an idle member that is large enough for its cache state is compacted", async (t) => {
  const cases: [Setup, boolean][] = [[{ tokens: 49_000 }, false], [{ tokens: 110_000, warm: true }, false], [{ tokens: 130_000, warm: true, status: "idle" }, true], [{ tokens: 150_000, status: "running" }, false]];
  for (const [setup, expected] of cases) {
    const x = setUp(t, setup);
    assert.equal((await x.compactor.wake(x.paseo, "a1", "go")) === "compacting", expected, JSON.stringify(setup));
    await over(x);
    assert.equal(x.sent.length, 1);
  }
  const small = setUp(t, { tokens: 110_000, model: COMPACT.model });
  assert.equal(await small.compactor.wake(small.paseo, "a1", "go"), "sent", "a cold wake on the cheap model is cheap itself");
  const luna = setUp(t, { tokens: 130_000, model: COMPACT.model });
  await luna.compactor.wake(luna.paseo, "a1", "go");
  await over(luna);
  assert.deepEqual(luna.steps, ["compact", `deliver on ${COMPACT.model}`]);
});

test("a member is woken at its own warm limit; an expired cache still shortens above 50k, and Luna never waits longer than its setting", async (t) => {
  const cases: [string, Setup, number | string, boolean][] = [
    ["lower, warm", { tokens: 90_000, warm: true }, 80_000, true],
    ["higher, warm", { tokens: 150_000, warm: true }, 160_000, false],
    ["higher, above it", { tokens: 170_000, warm: true }, 160_000, true],
    ["higher, expired", { tokens: 60_000 }, 200_000, true],
    ["another member's", { tokens: 110_000, warm: true }, "other", false],
    ["unreadable", { tokens: 130_000, warm: true }, "lots", true],
    ["Luna lower, expired", { tokens: 90_000, model: COMPACT.model }, 80_000, true],
    ["Luna higher, expired", { tokens: 130_000, model: COMPACT.model }, 200_000, true],
    ["Luna higher, warm", { tokens: 130_000, warm: true, model: COMPACT.model }, 200_000, false],
  ];
  for (const [name, setup, at, expected] of cases) {
    const x = setUp(t, setup), file = join(x.root, ".team/team.local.json");
    const local = JSON.parse(readFileSync(file, "utf8"));
    local.paseo.shorten_at = at === "other" ? { supervisor: 60_000 } : { api: at };
    writeFileSync(file, JSON.stringify(local));
    writeFileSync(join(x.root, ".team/run/context.json"), JSON.stringify({ api: { used: 1, max: 1_000_000, model: setup.model ?? OWN } }));
    assert.equal((await x.compactor.wake(x.paseo, "a1", "go")) === "compacting", expected, name);
    await over(x);
    assert.equal(x.sent.length, 1, name);
  }
});

test("a chat that a compaction leaves above 60k is not shortened again before every message, only once it has grown by 20k", async (t) => {
  const x = setUp(t, { tokens: 90_000, warm: true }), file = join(x.root, ".team/team.local.json");
  const local = JSON.parse(readFileSync(file, "utf8"));
  local.paseo.shorten_at = { api: 60_000 };
  writeFileSync(file, JSON.stringify(local));
  const use = (input: number) => x.emit("session.usage_record", { usage: { model: OWN, inputTokens: input, outputTokens: 0, cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), copilotUsage: { totalNanoAiu: 1e9 } } });
  const wake = async () => { const r = await x.compactor.wake(x.paseo, "a1", "go"); await over(x); await x.compactor.turnEnded("a1", x.agent.metadata[IDENTITY]); return r; };
  x.on.step = async (s) => { if (s === "deliver") { use(70_000); x.agent.status = "idle"; return false; } };
  assert.equal(await wake(), "compacting");
  for (const [input, expected] of [[70_000, "sent"], [89_000, "sent"], [90_000, "compacting"]] as const) {
    use(input);
    assert.equal(await wake(), expected, `${input}`);
  }
});

test("after a model change in the same chat, what the other model's compaction left does not put off the next one", async (t) => {
  const x = setUp(t, { tokens: 90_000, warm: true }), file = join(x.root, ".team/team.local.json");
  const local = JSON.parse(readFileSync(file, "utf8"));
  local.paseo.shorten_at = { api: 60_000 };
  writeFileSync(file, JSON.stringify(local));
  const use = (model: string, input: number) => x.emit("session.usage_record", { usage: { model, inputTokens: input, outputTokens: 0, cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), copilotUsage: { totalNanoAiu: 1e9 } } });
  const wake = async () => { const r = await x.compactor.wake(x.paseo, "a1", "go"); await over(x); await x.compactor.turnEnded("a1", x.agent.metadata[IDENTITY]); return r; };
  x.on.step = async (s) => { if (s === "deliver") { use(x.agent.runtimeInfo.model, 175_000); x.agent.status = "idle"; return false; } };
  assert.equal(await wake(), "compacting");
  Object.assign(x.agent, { model: "other-model" });
  x.agent.runtimeInfo.model = "other-model";
  use("other-model", 95_000);
  assert.equal(await wake(), "compacting");
});

test("a saved 300k or 400k shortens at that size, never past what Luna takes", async (t) => {
  const cases: [string, number, number, { tier: string | null; luna?: number }, "compacting" | "sent", boolean?][] = [
    ["below the size", 280_000, 300_000, { tier: "long_context" }, "sent"],
    ["above it, Luna not run", 320_000, 300_000, { tier: "long_context" }, "compacting"],
    ["above 400k", 420_000, 400_000, { tier: "long_context" }, "compacting"],
    ["above it, Luna seen long", 320_000, 300_000, { tier: null, luna: 872_000 }, "compacting"],
    // Luna takes less here: the next lower size applies, and a chat over it is still shortened.
    ["usual setting", 210_000, 300_000, { tier: null }, "compacting"],
    ["Luna seen short", 210_000, 400_000, { tier: "long_context", luna: 272_000 }, "compacting"],
  ];
  for (const [name, tokens, saved, chat, expected] of cases) {
    const x = setUp(t, { tokens: 0 }), file = join(x.root, ".team/team.local.json");
    x.emit("session.model_change", { newModel: OWN, contextTier: chat.tier });
    if (chat.luna) x.emit("session.usage_record", { usage: { model: COMPACT.model, inputTokens: 1, outputTokens: 0, maxPromptTokens: chat.luna, copilotUsage: { totalNanoAiu: 1e9 } } });
    x.emit("session.usage_record", { usage: { model: OWN, inputTokens: tokens, outputTokens: 0, maxPromptTokens: 936_000, cacheExpiresAt: new Date(Date.now() + 60_000).toISOString(), copilotUsage: { totalNanoAiu: 1e9 } } });
    const local = JSON.parse(readFileSync(file, "utf8"));
    local.paseo.shorten_at = { api: saved };
    writeFileSync(file, JSON.stringify(local));
    assert.equal(await x.compactor.wake(x.paseo, "a1", "go"), expected, name);
    await over(x);
    assert.equal(x.sent.length, 1, name);
    assert.ok(!x.last()?.error, name);
    assert.equal(x.notes.length, 0, name);
  }
});

test("a context the cheap model cannot take is delivered as it is, and the user is told", async (t) => {
  const x = setUp(t, { tokens: 300_000 });
  assert.equal(await x.compactor.wake(x.paseo, "a1", "go"), "sent");
  assert.deepEqual(x.steps, [`deliver on ${OWN}`]);
  assert.match(x.last().error!, /Too large/);
  assert.equal(x.notes.length, 1);
});

test("how large a context may be follows the window Luna has in that chat", async (t) => {
  // Luna's call lies further back than the tail that is read first.
  const at = async (window: number, tokens: number) => {
    const x = setUp(t, { tokens: 0 });
    x.emit("session.usage_record", { usage: { model: COMPACT.model, inputTokens: 1, outputTokens: 0, maxPromptTokens: window, copilotUsage: { totalNanoAiu: 1e9 } } });
    for (let i = 0; i < 12; i++) x.emit("user.message", { content: "x".repeat(100_000) });
    x.emit("session.usage_record", { usage: { model: OWN, inputTokens: tokens, outputTokens: 0, copilotUsage: { totalNanoAiu: 1e9 } } });
    return { x, answer: await x.compactor.wake(x.paseo, "a1", "go") };
  };
  assert.equal((await at(872_000, 300_000)).answer, "compacting");
  for (const [window, tokens] of [[872_000, 810_000], [272_000, 260_000]]) {
    const { x, answer } = await at(window, tokens);
    assert.equal(answer, "sent");
    assert.match(x.last().error!, new RegExp(`takes at most ${window / 1000}k`));
  }
});

test("a failed switch to the cheap model delivers uncompacted; a failed switch back holds everything until the model is right", async (t) => {
  const there = setUp(t, { tokens: 60_000 });
  there.on.step = async (s) => s !== `switch to ${COMPACT.model}`;
  await there.compactor.wake(there.paseo, "a1", "go");
  await over(there);
  assert.deepEqual([there.steps, there.sent, there.last().compacted], [[`switch to ${COMPACT.model}`, `deliver on ${OWN}`], ["go"], false]);

  const back = setUp(t, { tokens: 60_000 });
  back.on.step = async (s) => s !== `switch to ${OWN}`;
  await back.compactor.wake(back.paseo, "a1", "go");
  await until(() => back.notes.length > 0 && !!back.compactor.view(back.root, "a1").held);
  assert.equal(back.sent.length, 0);
  assert.match(back.compactor.view(back.root, "a1").held!, /not confirmed/);
  assert.equal(back.notes.length, 1);
  await back.compactor.wake(back.paseo, "a1", "more");
  back.pick("gpt-6.1-sol"); // the user picks a model in the chat
  await over(back);
  assert.equal(back.sent.length, 1);
  assert.match(back.sent[0], /after compaction[\s\S]*go\n\n---\n\nmore$/);
  assert.equal(back.agent.model, "gpt-6.1-sol");
});

test("a chat moved to another provider during a compaction gets no Copilot model, and what waited goes out", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  x.on.step = async (s) => { if (s === "compact") { Object.assign(x.agent, { provider: "claude", model: "claude-opus-5-6", options: CLAUDE_OPTIONS }); x.agent.runtimeInfo.model = x.agent.model; x.agent.status = "idle"; return false; } };
  await x.compactor.wake(x.paseo, "a1", "go");
  await over(x);
  assert.deepEqual([x.steps.filter((s) => s.startsWith("switch")), x.sent, x.last().compacted], [[`switch to ${COMPACT.model}`], ["go"], false]);
});

test("after such a move, what waited is sent once, and only after the chat may get it", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  x.on.step = async (s) => { if (s === "compact") { Object.assign(x.agent, { provider: "claude", model: "claude-opus-5-6" }); x.agent.runtimeInfo.model = x.agent.model; x.agent.status = "idle"; return false; } };
  const order: string[] = [];
  let asked = 0;
  x.compactor.repair = async () => { order.push(`asked, ${x.sent.length} sent`); if (++asked > 2) x.agent.options = CLAUDE_OPTIONS; };
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.sent.length > 0 && !x.compactor.occupied("a1"));
  assert.deepEqual([order, x.sent], [["asked, 0 sent", "asked, 0 sent", "asked, 0 sent"], ["go"]]);
  assert.match(x.notes[0].body, /runs without Capsule's rules.*move the chat back to Copilot/);
});

test("the user's own message or model ends the compaction and wins", async (t) => {
  const wrote = setUp(t, { tokens: 60_000 });
  wrote.on.step = async (s) => { if (s === "compact") { wrote.emit("user.message", { content: "wait, one question" }); await settle(20); return false; } };
  await wrote.compactor.wake(wrote.paseo, "a1", "go");
  await over(wrote);
  assert.deepEqual([wrote.last().compacted, wrote.agent.model, wrote.effort(), wrote.sent], [false, OWN, "high", ["go"]]);

  const picked = setUp(t, { tokens: 60_000 });
  picked.on.step = async (s) => { if (s === "compact") { picked.pick("claude-opus-5.6"); return false; } };
  await picked.compactor.wake(picked.paseo, "a1", "go");
  await over(picked);
  assert.deepEqual([picked.steps.filter((s) => s.startsWith("switch")), picked.agent.model, picked.sent], [[`switch to ${COMPACT.model}`], "claude-opus-5.6", ["go"]]);
});

const worked = (x: { root: string }, ago = 60_000) => write(join(x.root, ".team/run/watch.json"), JSON.stringify({ silent: {}, stuck: [], ranAt: { a1: Date.now() - ago } }));

test("an old interrupted compaction messages nobody at startup, stays queued, and goes on a deliberate continuation once", async (t) => {
  const x = setUp(t, { tokens: 1_000 });
  const file = join(x.root, ".team/run/compacting.json");
  write(file, JSON.stringify([{ id: "z", at: new Date().toISOString(), agentId: "a1", session: "s1", me: x.agent.metadata[IDENTITY], reason: "expired", tokens: 1, model: OWN, thinking: null, from: 0, step: "delivering", waiting: ["go"], held: null }]));
  worked(x, 2 * 24 * 3_600_000);
  x.compactor.recover(x.root);
  await settle();
  assert.deepEqual(x.sent, [], "nothing at startup");
  assert.match(readFileSync(file, "utf8"), /"go"/, "still queued");
  x.compactor.release(x.root);
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual(x.sent, ["go"]);
  x.compactor.release(x.root);
  await settle();
  assert.deepEqual(x.sent, ["go"], "once");
});

test("a restart in the middle puts the model back and delivers what was waiting, but not again", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  x.on.step = async (s) => { if (s === "compact") { x.compactor.stop(); x.agent.status = "idle"; return false; } };
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.steps.includes("compact"));
  assert.deepEqual([x.agent.model, x.sent], [COMPACT.model, []]);
  worked(x);
  const next = x.make();
  next.recover(x.root);
  await until(() => x.sent.length > 0 && !next.active("a1"));
  assert.deepEqual([x.agent.model, x.sent], [OWN, ["go"]]);

  const file = join(x.root, ".team/run/compacting.json");
  write(file, JSON.stringify([{ id: "z", at: new Date().toISOString(), agentId: "a1", session: "s1", me: x.agent.metadata[IDENTITY], reason: "expired", tokens: 1, model: OWN, thinking: null, from: 0, step: "delivering", waiting: ["go"], held: null }]));
  worked(x);
  x.make().recover(x.root);
  await until(() => readFileSync(file, "utf8") === "[]");
  assert.deepEqual([x.sent, readFileSync(file, "utf8")], [["go"], "[]"]);
});

test("a stop that was recorded survives a restart in the middle of the compaction", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  const file = join(x.root, ".team/run/compacting.json");
  let gone = false;
  x.on.step = async (s) => {
    if (s !== "compact") return;
    x.emit("session.compaction_start", {});
    x.compactor.turnOver?.("a1", true);
    x.agent.status = "idle";
    x.compactor.stop();
    gone = true;
    return false;
  };
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => gone);
  assert.deepEqual(x.sent, []);
  worked(x);
  const next = x.make();
  next.recover(x.root);
  await until(() => !next.active("a1") && /"stopped": ?true/.test(readFileSync(file, "utf8")));
  assert.deepEqual(x.sent, []);
  assert.match(readFileSync(file, "utf8"), /"go"/);
  await next.goOn?.("a1", x.root);
  await until(() => readFileSync(file, "utf8") === "[]");
  assert.equal(x.sent.filter((s) => /(^|\n)go($|\n)/.test(s)).length, 1);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test("a compaction brings today's instructions, so they are not sent a second time; after one that did not note what it brought they are", async (t) => {
  const x = setUp(t, { tokens: 60_000, untold: true });
  await x.compactor.wake(x.paseo, "a1", "go");
  await over(x);
  await x.compactor.wake(x.paseo, "a1", "next");
  assert.deepEqual([x.sent.length, x.sent.filter((s) => s.includes('You are the "api" member')).length, x.sent.at(-1)], [2, 1, "next"]);
  appendFileSync(join(x.root, ".team/run/compactions.jsonl"), `${JSON.stringify({ ...x.last(), id: "older", at: new Date(Date.now() + 1).toISOString() })}\n`);
  await settle(5);
  await x.compactor.wake(x.paseo, "a1", "again");
  await x.compactor.wake(x.paseo, "a1", "and again");
  assert.match(x.sent[2], /^again\n\n---\n\n\[new instructions\]/);
  assert.equal(x.sent[3], "and again");
});

test("damaged lines about compactions are skipped, and stay in the file", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  const file = join(x.root, ".team/run/compactions.jsonl");
  write(file, 'null\n{"id":"half');
  assert.equal(x.compactor.view(x.root, "a1").last, null);
  await x.compactor.wake(x.paseo, "a1", "go");
  await over(x);
  assert.equal(x.last().compacted, true);
  assert.match(readFileSync(file, "utf8"), /^null\n\{"id":"half\n\{"at"|^null\n\{"id":"half\n\{"id"/);
});

test("a message that waited when the plugin started, while team.toml could not be read, goes out once it can", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const x = setUp(t, { tokens: 1_000 }), toml = join(x.root, ".team/team.toml"), good = readFileSync(toml, "utf8");
  write(join(x.root, ".team/run/compacting.json"), JSON.stringify([{ id: "z", at: new Date().toISOString(), agentId: "a1", session: "s1", me: x.agent.metadata[IDENTITY], reason: "expired", tokens: 1, model: OWN, thinking: null, from: 0, step: "delivering", waiting: ["go"], held: null }]));
  worked(x);
  write(toml, "[team");
  x.compactor.recover(x.root);
  await settle();
  assert.deepEqual(x.sent, []);
  write(toml, good);
  await assert.rejects(x.compactor.compactNow(x.paseo, "a1"), /already being compacted/);
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual(x.sent, ["go"]);
});

test("instructions that change while a message is on its way go out with the next", async (t) => {
  const x = setUp(t, { tokens: 1_000 }), toml = join(x.root, ".team/team.toml"), own = (folder: string) => write(toml, readFileSync(toml, "utf8").replace(/owns = .*/, `owns = ["${folder}/**"]`));
  own("api2");
  const { send } = x.paseo.agents.ref();
  x.paseo.agents.ref = ((ref) => () => ({ ...ref(), send: async (text: string) => { await send(text); if (x.sent.length === 1) own("api3"); } }))(x.paseo.agents.ref);
  for (const text of ["one", "two", "three"]) await x.compactor.wake(x.paseo, "a1", text);
  assert.deepEqual(x.sent.map((s) => /You own (\S+)\./.exec(s)?.[1]), ["api2/**", "api3/**", undefined]);
});

test("the log is read in blocks: the same events and end as read at once, whatever a block border cuts", (t) => {
  const x = setUp(t, { tokens: 1_000 });
  x.emit("user.message", { content: "Grüße 👋 — 日本語".repeat(3) });
  x.emit("tool.execution_complete", { output: "ü".repeat(300) });
  x.emit("abort", {});
  appendFileSync(x.log, '{"type":"user.message","data":{"content":"unfinis');
  const bytes = readFileSync(x.log);
  const expected = (from: number) => {
    const whole = bytes.lastIndexOf(10) + 1;
    const events = bytes.subarray(from, whole).toString("utf8").split("\n").filter((l) => /^\{"type":"(session\.(usage_record|model_change)|user\.message|abort)"/.test(l)).map((l) => JSON.parse(l)).filter((e) => !e.agentId);
    return { events, end: whole };
  };
  const second = bytes.indexOf(10) + 1;
  for (const block of [1, 2, 3, 5, 7, 64, 100, 1000, undefined]) for (const from of [0, second]) assert.deepEqual(readEvents("s1", from, block), expected(from), `block ${block} from ${from}`);
  assert.deepEqual(readEvents("s1", bytes.length), { events: [], end: bytes.length });
  assert.deepEqual(readEvents("none"), { events: [], end: 0 });
});

test("a call that lies far back in the log still counts", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  x.emit("tool.execution_complete", { output: "x".repeat(3 * 1024 * 1024) });
  assert.equal(await x.compactor.wake(x.paseo, "a1", "go"), "compacting");
  await over(x);
  assert.deepEqual(x.steps, FULL);
});

test("a log that cannot be read lets the message through, without a compaction, and says so in the plugin's log", { skip: process.getuid?.() === 0 }, async (t) => {
  const x = setUp(t, { tokens: 60_000 }), logged = t.mock.method(console, "error", () => {});
  chmodSync(x.log, 0o200);
  assert.equal(await x.compactor.wake(x.paseo, "a1", "go"), "sent");
  assert.deepEqual([x.steps, x.sent], [[`deliver on ${OWN}`], ["go"]]);
  assert.match(String(logged.mock.calls[0].arguments[0]), /could not be measured/);
});

test("a log that becomes unreadable during a compaction, and stays so, holds no message back", { skip: process.getuid?.() === 0 }, async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  t.mock.method(console, "error", () => {});
  x.on.step = async (step) => { if (step === "compact") chmodSync(x.log, 0o200); };
  assert.equal(await x.compactor.wake(x.paseo, "a1", "go"), "compacting");
  await over(x);
  assert.deepEqual(x.steps, FULL);
  assert.deepEqual(x.sent, ["go"]);
  assert.equal(x.compactor.active("a1"), false);
});

test("the first message after a compaction goes out with the role and the open rows if the log cannot be read then", { skip: process.getuid?.() === 0 }, async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  t.mock.method(console, "error", () => {});
  await x.compactor.compactNow(x.paseo, "a1");
  await over(x);
  chmodSync(x.log, 0o200);
  assert.equal(await x.compactor.wake(x.paseo, "a1", "go"), "sent");
  assert.match(x.sent.at(-1)!, /^\[after compaction\][\s\S]*You are the "api" member[\s\S]*- A-001 api \[open\]: Add login[\s\S]*go$/);
});

/** The chat's session is closed by the first /compact (`every` one), as when Paseo's refresh fails: every model call throws until a reload works. `failing`: how many reloads fail. */
function closing(t: TestContext, { failing = 0, every = false, status = "error", error = "copilot session is closed", ...setup }: Partial<Setup> & { failing?: number; every?: boolean; status?: string; error?: string } = {}) {
  t.mock.method(console, "error", () => {});
  const x = setUp(t, { tokens: 60_000, waits: { turn: 240_000 }, ...setup });
  const chat = { closed: false, queue: [] as { id: string; text: string; state: string }[] };
  const ref = x.paseo.agents.ref();
  x.paseo.agents.ref = () => ({ ...ref, queue: {
    list: async () => ({ items: chat.queue, held: false }),
    withdraw: async (id: string) => { chat.queue = chat.queue.filter((i) => i.id !== id); return { withdrawn: true }; },
  } });
  x.on.step = async (step) => {
    if (step === "compact" && (every || x.steps.filter((s) => s === "compact").length === 1)) {
      chat.closed = true;
      chat.queue.push({ id: "c", text: COMPACT_COMMAND, state: "queued" });
      x.agent.status = status;
      return false;
    }
    if (step === "reload") {
      if (x.steps.filter((s) => s === "reload").length <= failing) throw new Error("Timed out closing previous session during refresh");
      chat.closed = false;
    } else if (chat.closed && step.startsWith("switch")) throw new Error(error);
  };
  const reloads = () => x.steps.filter((s) => s === "reload").length;
  return { ...x, chat, reloads };
}

for (const role of ["seat", "supervisor"]) {
  test(`a chat closed during compaction is reopened once, shortened after all, and the ${role}'s held message goes once`, async (t) => {
    const x = closing(t);
    Object.assign(x.agent.metadata[IDENTITY], role === "supervisor" ? { role, seat: role } : {});
    assert.equal(await x.compactor.wake(x.paseo, "a1", "[report] first"), "compacting");
    await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
    assert.equal(x.reloads(), 1);
    assert.equal(x.sent.length, 1);
    assert.match(x.sent[0], /\[report\] first/);
    assert.doesNotMatch(x.sent[0], /\/compact/);
    assert.deepEqual(x.chat.queue, []);
    assert.deepEqual([x.agent.model, x.effort()], [OWN, "high"]);
    assert.equal(x.steps.filter((s) => s === "compact").length, 2);
    assert.equal(x.steps.filter((s) => s === `switch to ${OWN} high`).length, 1);
    assert.deepEqual([x.last().compacted, x.last().error, x.notes.length], [true, null, 0]);
  });
}

test("a chat that closes again on the second try is said not to be shortened, and no third try follows", async (t) => {
  const x = closing(t, { every: true });
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  await settle(150);
  assert.deepEqual([x.steps.filter((s) => s === "compact").length, x.reloads(), x.sent.length, x.agent.model], [2, 2, 1, OWN]);
  assert.equal(x.last().compacted, false);
  assert.match(x.last().error!, /^Capsule reloaded its chat and tried once more: copilot session is closed/);
  assert.deepEqual(x.notes.map((n) => n.title), ["api was not shortened"]);
});

/** A reload that Paseo's client gives up on after 60 s; `answers`: the daemon's answer comes after this many ms. */
function slowReload(t: TestContext, answers?: number) {
  const x = closing(t), before = { ...WAIT };
  Object.assign(WAIT, { paseo: 30, reload: answers ? 20_000 : 60 });
  t.after(() => Object.assign(WAIT, before));
  let heard: (m: unknown) => void = () => {};
  Object.assign(x.client, {
    subscribeRawMessages: (handler: typeof heard) => { heard = handler; return () => {}; },
    refreshAgent: async (_id: string, requestId: string) => {
      x.steps.push("reload");
      if (answers) setTimeout(() => { x.chat.closed = false; x.agent.status = "idle"; heard({ type: "status", payload: { status: "agent_refreshed", requestId } }); }, answers);
      throw new Error("No response to refresh_agent_request after 60000ms");
    },
  });
  return x;
}

test("while one chat reloads slowly, another member gets its message, and the late answer counts", async (t) => {
  const x = slowReload(t, 400), other: string[] = [], ref = x.paseo.agents.ref;
  x.paseo.agents.ref = (id: string) => (id === "a2" ? { ...ref(), refresh: async () => ({ agent: { id: "a2", provider: "copilot", status: "idle", metadata: {}, pendingPermissions: [] } }), send: async (text: string) => { other.push(text); } } : ref());
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.reloads() === 1);
  await x.compactor.wake(x.paseo, "a2", "meanwhile");
  assert.deepEqual([other, x.sent], [["meanwhile"], []]);
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.reloads(), x.sent.length, x.agent.model, x.last().compacted], [1, 1, OWN, true]);
  assert.equal(x.steps.filter((s) => s === `switch to ${OWN} high`).length, 1);
});

test("a reload that never answers is not sent again; the user is told and the message goes out once the chat opens", async (t) => {
  const x = slowReload(t);
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => !!x.compactor.view(x.root, "a1").held);
  await settle(150);
  assert.equal(x.reloads(), 1);
  assert.match(x.compactor.view(x.root, "a1").held!, /has not answered in .* Capsule sends no second one/);
  x.chat.closed = false;
  x.agent.status = "idle";
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.sent.length, x.reloads(), x.agent.model], [1, 1, OWN]);
});

test("a reload is waited for past the 60 s of Paseo's client, up to 5 minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const after = async (ms: number) => { t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  let heard: (m: unknown) => void = () => {}, requestId = "", state = "waiting";
  const client = {
    subscribeRawMessages: (handler: typeof heard) => { heard = handler; return () => {}; },
    refreshAgent: (_id: string, request?: string) => { requestId = request!; return new Promise((_, no) => setTimeout(() => no(new Error("No response to refresh_agent_request after 60000ms")), 60_000)); },
  };
  const run = () => { state = "waiting"; void reload(client, "a1").then(() => { state = "done"; }, (e) => { state = e.name === "Error" && e instanceof StillReloading ? "still reloading" : e.message; }); };
  run();
  await after(60_000);
  await after(69_000);
  assert.equal(state, "waiting");
  heard({ type: "status", payload: { status: "agent_refreshed", requestId } });
  await after(1);
  assert.equal(state, "done");
  run();
  await after(60_000);
  await after(240_000);
  assert.equal(state, "still reloading");
  const first = requestId;
  run();
  await after(1);
  assert.deepEqual([state, requestId], ["still reloading", first], "no second one while the first is open");
  heard({ type: "status", payload: { status: "agent_refreshed", requestId } });
  await after(1);
  run();
  await after(1);
  assert.notEqual(requestId, first);
});

test("what the user did during a slow reload stays: no second try, and their model", async (t) => {
  const x = slowReload(t, 300);
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.reloads() === 1);
  x.pick("claude-opus-5.6");
  x.emit("user.message", { content: "stop that" });
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.steps.filter((s) => s === "compact").length, x.agent.model, x.notes.length], [1, "claude-opus-5.6", 0]);
});

test("a second try that the log shows as done is not called a failure, though someone wrote right after", async (t) => {
  const x = closing(t), before = x.on.step!;
  x.on.step = async (step) => {
    const done = await before(step);
    if (step === "compact" && x.steps.filter((s) => s === "compact").length === 2) x.emit("user.message", { content: "hi" });
    return done;
  };
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.last().compacted, x.last().error, x.notes.length], [true, null, 0]);
});

/** /compact starts, and somebody else's "Reload agent" resumes the chat before an end of it is logged. As Copilot does, the stand-in writes the reload's lines only when the chat is next used. */
function reloading(t: TestContext, { wrote = false, ...resumed }: { wrote?: boolean; sessionWasActive?: boolean; alreadyInUse?: boolean } = {}) {
  t.mock.method(console, "error", () => {});
  const x = setUp(t, { tokens: 60_000, waits: { turn: 240_000 } });
  let unwritten = false;
  x.on.step = async (step) => {
    if (unwritten) {
      unwritten = false;
      const data = { sessionWasActive: false, alreadyInUse: false, ...resumed };
      x.emit("session.resume", data);
      if (!data.sessionWasActive && !data.alreadyInUse) x.emit("session.compaction_complete", { success: false, error: "Compaction Cancelled" });
    }
    if (step !== "compact") return;
    x.emit("session.compaction_start", {});
    if (wrote) x.emit("user.message", { content: "mine" });
    return false;
  };
  const reload = (hook = true) => {
    unwritten = true;
    x.agent.status = "idle";
    if (hook) x.compactor.reopened("a1");
  };
  return { ...x, reload, started: () => until(() => x.steps.includes("compact")) };
}

for (const wrote of [false, true]) {
  test(`a chat that somebody reloads during compaction${wrote ? ", after writing in it," : ""} gets its model back and the held message once, soon`, async (t) => {
    const x = reloading(t, { wrote });
    await x.compactor.wake(x.paseo, "a1", "go");
    await x.started();
    await settle(150);
    assert.deepEqual(x.sent, []);
    x.reload();
    await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
    assert.deepEqual([x.sent.length, x.agent.model, x.effort()], [1, OWN, "high"]);
    assert.match(x.sent[0], /go$/);
    assert.ok(!x.steps.includes("reload"));
  });
}

for (const hooks of ["the reload's hook first", "the canceled turn first"]) {
  test(`a reload of a compacting chat is no stop by the user, with ${hooks}`, async (t) => {
    const x = reloading(t);
    await x.compactor.wake(x.paseo, "a1", "go");
    await x.started();
    const calls = [() => x.compactor.reopened("a1"), () => x.compactor.turnOver("a1", true)];
    for (const call of hooks === "the canceled turn first" ? calls.reverse() : calls) call();
    x.reload(false);
    await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
    await settle(100);
    assert.deepEqual([x.sent.length, x.agent.model, x.effort()], [1, OWN, "high"]);
  });
}

test("a stop by the user some time after a reload still holds what waits", async (t) => {
  const x = reloading(t);
  await x.compactor.wake(x.paseo, "a1", "go");
  await x.started();
  x.compactor.reopened("a1");
  await settle(60);
  x.compactor.turnOver("a1", true);
  x.agent.status = "idle";
  await settle(200);
  assert.deepEqual(x.sent, []);
  x.compactor.stop();
});

for (const resumed of [{ sessionWasActive: true }, { alreadyInUse: true }]) {
  test(`a resume with ${Object.keys(resumed)[0]} does not end the compaction`, async (t) => {
    const x = reloading(t, resumed);
    await x.compactor.wake(x.paseo, "a1", "go");
    await x.started();
    x.reload();
    await settle(150);
    assert.deepEqual(x.sent, []);
    x.compactor.stop();
  });
}

test("a reload that fails is tried once more", async (t) => {
  const x = closing(t, { failing: 1 });
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.reloads(), x.sent.length, x.agent.model], [2, 1, OWN]);
});

test("after two failed reloads the user is told how, once, the work is held, and it goes out after their reload", async (t) => {
  const x = closing(t, { failing: 2 });
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => !!x.compactor.view(x.root, "a1").held);
  await settle(150);
  assert.match(x.compactor.view(x.root, "a1").held!, /"Reload agent" in the agent tab's menu, or paseo agent reload a1\./);
  assert.deepEqual([x.reloads(), x.sent, x.notes.map((n) => n.title)], [2, [], ["api needs its chat reloaded"]]);
  assert.deepEqual(x.chat.queue, []);
  x.chat.closed = false;
  x.agent.status = "idle";
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.sent.length, x.reloads(), x.agent.model], [1, 2, OWN]);
});

test("a member on the compaction model has no model to put back and is still reopened before anything is sent", async (t) => {
  const x = closing(t, { model: COMPACT.model, tokens: 150_000 });
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.reloads(), x.sent.length], [1, 1]);
});

test("a message already in Paseo's queue does not keep a closed chat from being seen", async (t) => {
  const x = closing(t, { model: COMPACT.model, tokens: 150_000 });
  x.chat.queue.push({ id: "u", text: "from the user", state: "queued" });
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => x.sent.length > 0 && !x.compactor.active("a1"));
  assert.deepEqual([x.reloads(), x.sent.length, x.chat.queue.map((i) => i.id)], [1, 1, ["u"]]);
});

test("after a reopen a send that may have arrived is not repeated", async (t) => {
  const x = closing(t);
  const ref = x.paseo.agents.ref;
  let tries = 0;
  x.paseo.agents.ref = () => { const r = ref(); return { ...r, send: async (text: string) => {
    if (text === COMPACT_COMMAND) return r.send(text);
    if (text.startsWith("[notice: ")) return void x.sent.push(text);
    tries++;
    throw new Error("socket hang up");
  } }; };
  await x.compactor.wake(x.paseo, "a1", "go");
  await until(() => !x.compactor.active("a1"));
  await settle(100);
  assert.equal(tries, 1);
  assert.match(x.notes[0].title, /may not have got a message/);
});

for (const [status, error] of [["running", undefined], ["initializing", undefined], ["error", "model not available"]] as const) {
  test(`no reload while the chat is ${status}${error ? " with another error" : ""}`, async (t) => {
    const x = closing(t, { status, error, waits: { turn: 100 } });
    await x.compactor.wake(x.paseo, "a1", "go");
    await until(() => !!x.compactor.view(x.root, "a1").held);
    assert.deepEqual([x.reloads(), x.sent], [0, []]);
  });
}

test("a message whose send failed with the chat closing is not sent again, and its text is kept", async (t) => {
  const x = setUp(t, { tokens: 60_000 });
  t.mock.method(console, "error", () => {});
  const ref = x.paseo.agents.ref();
  let tries = 0;
  x.paseo.agents.ref = () => ({ ...ref, send: async (text: string) => {
    if (text === COMPACT_COMMAND) return ref.send(text);
    if (text.startsWith("[notice: ")) return void x.sent.push(text);
    tries++;
    throw new Error("Timed out closing previous session during refresh");
  } });
  await x.compactor.wake(x.paseo, "a1", "[report] first");
  await until(() => !x.compactor.active("a1"));
  await settle(100);
  assert.equal(tries, 1);
  const file = /\.team\/out\/compaction-\w+-unsent\.md/.exec(x.notes[0].body)![0];
  assert.match(readFileSync(join(x.root, file), "utf8"), /\[report\] first/);
  assert.match(x.sent.find((m) => m.startsWith("[notice: compaction]"))!, /not known whether a message reached api/);
});
