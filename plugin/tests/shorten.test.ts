// "Shorten chat at": what applies, what the card offers, and what is kept. Compaction itself is in compaction.test.ts.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Board } from "../server/core/board.ts";
import { ownAutoCompact } from "../server/claude-settings.ts";
import { chooseShorten, claudeShortenOf, ownModel, saveShorten, shortenOf } from "../server/shorten.ts";
import { chatOf } from "../server/windows.ts";
import { ANY_LUNA, canCompact, CLAUDE_MIN_WINDOW, CLAUDE_SHORTEN, claudeShortenAt, claudeWindow, COMPACT, offersCompact, SHORTEN, shortenAt } from "../shared/team.ts";
import { setUp } from "./paseo.ts";

const UP_TO_200 = [60_000, 80_000, 120_000, 160_000, 200_000];

test("the sizes offered keep a fifth of the window free, and above 200k they need a Luna that takes them", () => {
  const sizes = (window: number | null, takes?: number) => shortenAt(undefined, window, takes).sizes;
  assert.deepEqual(sizes(200_000), [60_000, 80_000, 120_000, 160_000]);
  assert.deepEqual(sizes(272_000), UP_TO_200);
  for (const window of [872_000, 952_000]) assert.deepEqual(sizes(window), [...UP_TO_200, 300_000, 400_000]);
  assert.deepEqual(sizes(null), [60_000, 80_000, 120_000]);
  assert.deepEqual(sizes(952_000, 250_000), UP_TO_200);
  assert.deepEqual(sizes(400_000), [...UP_TO_200, 300_000], "400k is all of the window");
  assert.deepEqual(shortenAt(400_000, 952_000, 250_000), { at: 200_000, saved: 400_000, sizes: UP_TO_200 });
});

/** A chat's log, as Copilot writes it. */
function chatLog(x: { root: string }, session: string) {
  process.env.COPILOT_HOME = join(x.root, "copilot");
  const path = join(x.root, "copilot/session-state", session, "events.jsonl");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  const emit = (type: string, data: unknown) => appendFileSync(path, `${JSON.stringify({ type, data, timestamp: new Date().toISOString() })}\n`);
  return {
    start: (contextTier: string | null) => emit("session.start", { contextTier }),
    change: (newModel: string, contextTier: string | null) => emit("session.model_change", { newModel, contextTier }),
    call: (model: string, maxPromptTokens: number) => emit("session.usage_record", { usage: { model, inputTokens: 1, outputTokens: 0, maxPromptTokens } }),
  };
}

test("before a turn has ended, the window comes from the running turn's first call or from a chat on the same model and setting", async (t) => {
  const x = setUp(t);
  await x.create();
  const board = new Board(x.root), of = (session: string, model = "claude-big") => shortenOf(x.root, "api", model, session);
  const sizes = (entries: object) => { mkdirSync(join(x.root, ".team/run"), { recursive: true }); writeFileSync(join(x.root, ".team/run/context.json"), JSON.stringify(entries)); };
  const other = (model: string, tier?: string | null) => ({ web: { used: 1, max: 952_000, model, tier } });

  const fresh = chatLog(x, "w1");
  fresh.start("long_context");
  assert.deepEqual([of("w1").window, of("w1").sizes.at(-1)], [null, 120_000], "nothing says it yet");
  sizes(other("claude-other", "long_context"));
  assert.equal(of("w1").window, null, "another model");
  sizes(other("claude-big", null));
  assert.equal(of("w1").window, null, "the usual setting, this chat has the long one");
  sizes(other("claude-big"));
  assert.equal(of("w1").window, null, "recorded without a setting");
  sizes(other("claude-big", "long_context"));
  assert.deepEqual([of("w1").window, of("w1").sizes.at(-1)], [952_000, 400_000]);

  const running = chatLog(x, "w2");
  running.start(null);
  assert.equal(of("w2").window, null, "the other chat has the long setting");
  running.call("claude-big", 200_000);
  assert.deepEqual([of("w2").window, of("w2").sizes.at(-1)], [200_000, 160_000], "from the first call, read anew");

  // A change of the setting drops what was seen before it.
  running.change("claude-big", "long_context");
  assert.equal(of("w2").window, 952_000);
  running.call("claude-big", 936_000);
  assert.equal(of("w2").window, 936_000);
  sizes({ api: { used: 1, max: 200_000, model: "claude-big", tier: null } });
  assert.equal(of("w2").window, 936_000, "its own window of the setting before says nothing");
  chooseShorten(board, "api", 400_000, "claude-big", "w2");
  assert.equal(of("w2").at, 400_000);

  // A call since the last turn ended says more than what was saved then, under the same setting.
  sizes({ api: { used: 1, max: 952_000, model: "claude-big", tier: "long_context" } });
  running.call("claude-big", 200_000);
  assert.deepEqual([of("w2").window, of("w2").at, of("w2").saved], [200_000, 160_000, 400_000]);
});

test("a chat read anew finds a change of the setting that lies before the end it reads", async (t) => {
  const x = setUp(t);
  await x.create();
  // More than the 16 MiB that are read from the end, in lines that say nothing about windows.
  const filler = `${JSON.stringify({ type: "tool.execution_complete", data: { result: "x".repeat(1024 * 1024), contextTier: "long_context" } })}\n`.repeat(17);
  const read = (session: string, changes: (log: ReturnType<typeof chatLog>) => void) => {
    const log = chatLog(x, session);
    changes(log);
    appendFileSync(join(x.root, "copilot/session-state", session, "events.jsonl"), filler);
    log.call("claude-big", 936_000);
    return chatOf(session).tier;
  };
  assert.equal(read("b1", (log) => { log.start("long_context"); log.change("claude-big", null); }), null);
  assert.equal(read("b2", (log) => { log.start(null); log.change("claude-big", "long_context"); }), "long_context");
  assert.equal(read("b3", (log) => log.start("long_context")), "long_context");
  assert.equal(read("b4", () => {}), undefined);
});

test("300k and 400k are offered only where Luna is known to take them in that chat", async (t) => {
  const x = setUp(t);
  await x.create();
  const board = new Board(x.root), of = (session: string) => shortenOf(x.root, "api", "claude-big", session);

  const long = chatLog(x, "l1");
  long.start("long_context");
  long.call("claude-big", 936_000);
  assert.deepEqual([of("l1").sizes.at(-1), of("l1").luna], [400_000, undefined], "Luna has not run, the setting says it has the long window");
  long.call(COMPACT.model, 272_000);
  assert.deepEqual([of("l1").sizes.at(-1), of("l1").luna], [200_000, 272_000], "what its call says counts");
  long.call(COMPACT.model, 872_000);
  assert.equal(of("l1").sizes.at(-1), 400_000);

  // A model with a long window in a chat with the usual setting: Luna's is the short one there.
  {
    mkdirSync(join(x.root, ".team/run"), { recursive: true });
    writeFileSync(join(x.root, ".team/run/context.json"), JSON.stringify({ api: { used: 1, max: 952_000, model: "claude-big" } }));
    const none = shortenOf(x.root, "api", "claude-big");
    assert.deepEqual([none.sizes.at(-1), none.luna], [200_000, null], "no chat: nothing says what Luna takes");
  }
  const usual = chatLog(x, "l2");
  usual.start(null);
  usual.call("claude-big", 872_000);
  assert.deepEqual([of("l2").sizes.at(-1), of("l2").luna], [200_000, 272_000]);
  assert.throws(() => chooseShorten(board, "api", 300_000, "claude-big", "l2"), /300k is not one of the sizes/);
  usual.call(COMPACT.model, 872_000);
  assert.equal(of("l2").sizes.at(-1), 400_000);

  chooseShorten(board, "api", 300_000, "claude-big", "l1");
  assert.deepEqual([of("l1").at, of("l1").saved], [300_000, 300_000]);
  long.change("claude-big", null);
  long.call("claude-big", 200_000);
  assert.deepEqual([of("l1").at, of("l1").saved], [160_000, 300_000], "the window turned out smaller");
});

test("a saved size applies only where the model can hold it, and anything else gives the usual one", () => {
  assert.deepEqual(shortenAt(undefined, null), { at: 120_000, saved: null, sizes: [60_000, 80_000, 120_000] });
  assert.deepEqual(shortenAt(undefined, 1_000_000).sizes, [...SHORTEN]);
  assert.ok(SHORTEN.every((s) => s > COMPACT.cold));
  assert.ok(SHORTEN.filter((s) => s <= ANY_LUNA).every((s) => s < COMPACT.tooLarge));
  assert.equal(shortenAt(200_000, 1_000_000).at, 200_000);
  assert.equal(shortenAt(200_000, 200_000).at, 160_000, "a fifth of the window stays free");
  assert.deepEqual(shortenAt(200_000, 128_000), { at: 80_000, saved: 200_000, sizes: [60_000, 80_000] }, "moved to a smaller model");
  assert.deepEqual([shortenAt(120_000, 96_000).at, shortenAt(80_000, 96_000).at, shortenAt(80_000, 64_000).at], [60_000, 60_000, 60_000]);
  assert.deepEqual([shortenAt(undefined, 96_000).at, shortenAt("x", 96_000).at], [120_000, 120_000], "with nothing chosen, as it always was");
  assert.equal(shortenAt(200_000, null).at, 120_000, "window unknown");
  assert.equal(shortenAt(80_000, null).at, 80_000);
  assert.equal(shortenAt(100_000, null).at, 80_000);
  assert.equal(shortenAt(10, null).at, 60_000);
  for (const bad of ["80000", -1, 0, null, {}, NaN]) assert.deepEqual([shortenAt(bad, 1_000_000).at, shortenAt(bad, null).saved], [120_000, null], String(bad));
});

test("the choice is kept per member in team.local.json, and the usual size is kept as nothing", async (t) => {
  const x = setUp(t);
  await x.create();
  const board = () => new Board(x.root), file = join(x.root, ".team/team.local.json");
  const before = readFileSync(file, "utf8");
  saveShorten(board(), "api", 80_000);
  assert.deepEqual([shortenOf(x.root, "api", "m").at, shortenOf(x.root, "supervisor", "m").at], [80_000, 120_000]);
  saveShorten(board(), "api", 120_000);
  assert.equal(readFileSync(file, "utf8"), before, "as it was: nothing of the choice stays");

  saveShorten(board(), "api", 200_000);
  mkdirSync(join(x.root, ".team/run"), { recursive: true });
  writeFileSync(join(x.root, ".team/run/context.json"), JSON.stringify({ api: { used: 1, max: 1_000_000, model: "big" } }));
  assert.equal(shortenOf(x.root, "api", "big").at, 200_000);
  assert.equal(shortenOf(x.root, "api", "other").at, 120_000, "the window of the model before says nothing");
  writeFileSync(join(x.root, ".team/run/context.json"), "not json");
  assert.equal(shortenOf(x.root, "api", "big").at, 120_000);
});

test("a choice must fit the model, and the usual size can always be taken back", async (t) => {
  const x = setUp(t);
  await x.create();
  const board = new Board(x.root), at = () => shortenOf(x.root, "api", "small").at;
  mkdirSync(join(x.root, ".team/run"), { recursive: true });
  writeFileSync(join(x.root, ".team/run/context.json"), JSON.stringify({ api: { used: 1, max: 96_000, model: "small" } }));
  assert.throws(() => chooseShorten(board, "api", 80_000, "small"), /80k is not one of the sizes/);
  chooseShorten(board, "api", 60_000, "small");
  assert.equal(at(), 60_000);
  chooseShorten(board, "api", 120_000, "small");
  assert.equal(at(), 120_000);

  // While a member is switched for a compaction, its own model counts.
  const luna = { id: "a1", model: COMPACT.model } as Parameters<typeof ownModel>[2];
  assert.equal(ownModel({ view: () => ({ compacting: true, held: null, model: "big", thinking: null, last: null }) }, x.root, luna), "big");
  assert.equal(ownModel({ view: () => ({ compacting: false, held: null, model: null, thinking: null, last: null }) }, x.root, luna), COMPACT.model);
});

test("the Compact button: an idle Claude member from 80k, a Copilot member as before, no other", () => {
  const m = (model: string, contextUsed: number, status: "idle" | "resting" | "working" | "compacting" = "idle") => canCompact({ model, contextUsed, status, held: null, cacheExpired: false });
  assert.deepEqual([m("claude/c", 80_000), m("claude/c", 79_999), m("claude/c", 200_000, "working"), m("claude/c", 200_000, "compacting"), m("codex/x", 200_000)], [true, false, false, false, false]);
  assert.deepEqual([m("copilot/s", 119_999), m("copilot/s", 120_000), m("copilot/s", 120_000, "resting"), m("copilot/s", 120_000, "working")], [false, true, true, false]);
});

test("a card offers to shorten from the member's own limit", () => {
  const m = (contextUsed: number, at: number) => ({ contextUsed, cacheExpired: false, shorten: { at, saved: null, sizes: [] } });
  assert.deepEqual([offersCompact(m(90_000, 80_000)), offersCompact(m(150_000, 200_000)), offersCompact(m(200_000, 200_000))], [true, false, true]);
  assert.equal(offersCompact({ contextUsed: 120_000 }), true, "from an older server part");
});

test("a Claude member's sizes, and no window under the 100000 that Claude Code would ignore", () => {
  const sizes = (window: number | null) => claudeShortenAt(undefined, window).sizes;
  assert.deepEqual(sizes(1_000_000), [80_000, 120_000, 160_000, 200_000, 300_000, 400_000]);
  assert.deepEqual(sizes(200_000), [80_000, 120_000, 160_000]);
  assert.deepEqual(sizes(null), [80_000, 120_000, 160_000]);
  assert.deepEqual([claudeShortenAt(undefined, 1_000_000).at, claudeShortenAt(undefined, 1_000_000, "product").at, claudeShortenAt(undefined, 200_000, "product").at], [160_000, 200_000, 160_000]);
  assert.equal(claudeShortenAt(60_000, 1_000_000).at, 80_000, "a size chosen on Copilot");
  for (const s of CLAUDE_SHORTEN) assert.ok(claudeWindow(s) >= CLAUDE_MIN_WINDOW, String(s));
  assert.equal(claudeWindow(80_000), 113_000);
});

test("a size saved under a model's plain or Bedrock name counts for both, the smallest of them, and for no other model", async (t) => {
  const x = setUp(t);
  await x.create();
  const file = join(x.root, "claude/settings.json");
  const saved = (modelSettings: Record<string, number>, model: string) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ modelSettings: Object.fromEntries(Object.entries(modelSettings).map(([k, v]) => [k, { autoCompactWindow: v }])) }));
    return ownAutoCompact(x.root, model).window;
  };
  const plain = "claude-sonnet-4-5-20250929", us = `us.anthropic.${plain}-v1:0`, global = `global.anthropic.${plain}-v1:0`;
  for (const [key, model] of [[plain, us], [plain, global], [us, plain], [global, us], [plain, `${us}[1m]`], ["claude-opus-4-6", "us.anthropic.claude-opus-4-6-v1"]]) {
    assert.equal(saved({ [key]: 150_000 }, model), 150_000, `${key} for ${model}`);
  }
  assert.equal(saved({ [plain]: 400_000, [us]: 150_000 }, plain), 150_000);
  assert.equal(saved({ [plain]: 150_000, [us]: 400_000 }, us), 150_000);
  writeFileSync(file, JSON.stringify({ modelSettings: { [us]: { autoCompactWindow: "auto" }, [plain]: { autoCompactWindow: 150_000 } } }));
  assert.equal(ownAutoCompact(x.root, us).window, 150_000);
  // Claude Code may not match the names, so the card's usual size does not rely on it.
  const of = (model: string) => claudeShortenOf(x.root, "api", model).claude;
  writeFileSync(file, JSON.stringify({ modelSettings: { [plain]: { autoCompactWindow: 150_000 } } }));
  assert.deepEqual([of(us), of(plain)], [{ window: 150_000, yours: 117_000 }, { window: null, yours: 117_000 }]);
  writeFileSync(file, JSON.stringify({ autoCompactWindow: 130_000, modelSettings: { [plain]: { autoCompactWindow: 150_000 } } }));
  assert.equal(of(us).window, 130_000);
  for (const other of ["claude-sonnet-4-5-20250101", "claude-sonnet-4-20250929", "claude-opus-4-5-20250929", `us.anthropic.${plain}-v2:0`, `${plain}[1m]`]) {
    assert.equal(saved({ [other]: 150_000 }, us), undefined, other);
  }
});

test("the user's own Claude Code settings: a smaller size stays until one is picked, and the card says what decides", async (t) => {
  const x = setUp(t);
  await x.create();
  const board = new Board(x.root), of = () => claudeShortenOf(x.root, "api", "claude-big");
  const settings = (file: string, value: object) => { mkdirSync(join(x.root, file, ".."), { recursive: true }); writeFileSync(join(x.root, file), JSON.stringify(value)); };
  assert.deepEqual([of().at, of().claude], [160_000, { window: 193_000 }]);

  settings("claude/settings.json", { autoCompactWindow: 50_000 });
  assert.deepEqual(of().claude, { window: 193_000 }, "Claude Code ignores it");
  settings("claude/settings.json", { autoCompactWindow: 400_000, modelSettings: { "claude-big": { autoCompactWindow: 150_000 } } });
  assert.deepEqual([of().at, of().claude], [117_000, { window: null, yours: 117_000 }]);
  chooseShorten(board, "api", 160_000, "claude-big", undefined, "claude");
  assert.deepEqual([of().at, of().claude], [160_000, { window: 193_000 }], "a picked size is kept, also the usual one");
  settings(".claude/settings.local.json", { modelSettings: { "claude-big": { autoCompactWindow: "auto" } } });
  settings(".claude/settings.json", { autoCompactEnabled: false, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" } });
  assert.deepEqual(of().claude, { window: 193_000, env: true, off: true });
  settings("claude/settings.json", { autoCompactWindow: 900_000 });
  settings(".claude/settings.json", {});
  settings(".claude/settings.local.json", {});
  assert.deepEqual(of().claude, { window: 193_000, larger: true });

  chooseShorten(board, "api", "own", "claude-big", undefined, "claude");
  assert.deepEqual([of().at, of().claude], [160_000, { window: null, own: true }]);
  settings(".claude/settings.json", { autoCompactEnabled: false, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" } });
  assert.deepEqual(of().claude, { window: null, own: true, env: true, off: true }, "they decide also where nothing is sent");
  settings("claude/settings.json", { autoCompactWindow: 150_000 });
  assert.deepEqual(claudeShortenOf(x.root, "web", "claude-big").claude, { window: null, yours: 117_000, env: true, off: true });
  settings("claude/settings.json", { autoCompactWindow: 900_000 });
  settings(".claude/settings.json", {});
  assert.throws(() => chooseShorten(board, "api", "own", "gpt", undefined, "copilot"), /not one of the sizes/);
  assert.throws(() => chooseShorten(board, "api", 60_000, "claude-big", undefined, "claude"), /60k is not one of the sizes/);
});
