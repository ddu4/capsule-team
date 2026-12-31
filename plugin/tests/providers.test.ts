// The screens with more than one provider: what the pickers offer, and what a card says Capsule sees of a member.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalsText, catalogOf, claudeSignedOut, claudeVersion, cloneShorten, codexShortens, errorLines, modelLines, sightLines, type ProviderEntry } from "../client/providers.ts";
import { CLAUDE_OPTIONS, createTeam, openTeam, readRoster, sightOf } from "../server/team.ts";
import { readSettings, saveSettings } from "../server/settings.ts";
import { CLAUDE_STARTED, setUp } from "./paseo.ts";

const model = (id: string, description = "", more: object = {}) => ({ id, label: id, description, ...more });
const copilot: ProviderEntry = { provider: "copilot", status: "ready", label: "Copilot", models: [model("claude-opus-5.5", "Powerful · High cost"), model("claude-sonnet-5.6", "Versatile · Medium cost"), model("claude-haiku-5.5", "Fast · Low cost")] };
const claude: ProviderEntry = { provider: "claude", status: "ready", label: "Claude", models: [model("claude-opus-5-5", "Most capable", { isDefault: true }), model("claude-sonnet-5-6", "Everyday work")] };
const codex: ProviderEntry = { provider: "codex", status: "ready", label: "Codex", models: [model("gpt-x", "· high cost")] };
const off = (provider: string, status: string, error?: string): ProviderEntry => ({ provider, status, enabled: true, ...(error ? { error } : {}) });
const ids = (entries: ProviderEntry[]) => catalogOf(entries).options.map((o) => o.id);

test("Copilot alone is offered", () => {
  const c = catalogOf([copilot, off("claude", "unavailable"), { ...codex, enabled: false }]);
  assert.deepEqual(c.options.map((o) => [o.id, o.mark, o.group]), [["copilot/claude-haiku-5.5", "0.05×", undefined], ["copilot/claude-sonnet-5.6", "1×", undefined], ["copilot/claude-opus-5.5", "2×", undefined]]);
  assert.deepEqual([c.preferred, c.cheap, c.notes], ["copilot/claude-sonnet-5.6", "copilot/claude-haiku-5.5", []]);
  assert.equal(c.prices, "Relative cost, Sonnet = 1×. Models without a number were not measured.");
});

test("with Claude Code alone, Haiku is allowed beside Sonnet", () => {
  const haiku = { ...claude, models: [...claude.models!, model("claude-haiku-5-5", "Fast")] };
  assert.equal(catalogOf([haiku]).cheap, "claude/claude-haiku-5-5");
  assert.equal(catalogOf([copilot, haiku]).cheap, "copilot/claude-haiku-5.5");
});

test("Claude alone is enough, has no price marks, and Copilot that is not ready does not block", () => {
  for (const other of [off("copilot", "unavailable"), off("copilot", "error", "signed out"), off("copilot", "loading")]) {
    const c = catalogOf([other, claude]);
    assert.deepEqual(c.options.map((o) => [o.id, o.mark, o.group]), [["claude/claude-opus-5-5", undefined, undefined], ["claude/claude-sonnet-5-6", undefined, undefined]]);
    assert.deepEqual([c.preferred, c.cheap, c.prices], ["claude/claude-sonnet-5-6", null, null]);
    assert.deepEqual(c.notes, other.status === "error" ? ["Copilot is not ready, so its models are not listed: signed out"] : []);
  }
  assert.throws(() => catalogOf([off("copilot", "error", "signed out"), off("claude", "unavailable")]), /No provider is ready.*signed out/);
});

test("both providers are grouped and named, and an untested one says so", () => {
  const c = catalogOf([codex, claude, copilot]);
  assert.deepEqual([...new Set(c.options.map((o) => o.group))], ["Copilot", "Claude", "Codex · not tested with Capsule"]);
  assert.equal(c.preferred, "copilot/claude-sonnet-5.6");
  assert.equal(c.byId.get("codex/gpt-x")!.mark, undefined);
  assert.match(c.prices!, /Only Copilot's models have numbers/);
  assert.deepEqual(catalogOf([codex]).options.map((o) => o.group), ["Codex · not tested with Capsule"]);
  assert.match(modelLines("codex/gpt-x")[0].text, /rules do not check what a Codex member does\. In Auto-review nothing reaches Capsule/);
  assert.match(modelLines("pi/m")[0].text, /not tested with Pi: this member may act without Capsule seeing it/);
  assert.deepEqual(modelLines("copilot/claude-sonnet-5.6", { skills: 2 }), []);
  assert.deepEqual(modelLines("claude/claude-sonnet-5-6"), []);
});

const card = (m: Parameters<typeof sightLines>[0], version?: string) => sightLines(m, version).map((l) => `${l.warn ? "! " : ""}${l.text}`).join("\n");

test("a failed member's card says where to do what", () => {
  const failed = (model: string, role = "supervisor", signedOut?: boolean, status = "error") => errorLines({ model, role, status }, signedOut).map((l) => l.text).join("\n");
  assert.equal(failed("claude/m", "supervisor", true), "Claude Code is not signed in on this computer. Run `claude auth login` in a terminal there, then send the supervisor a message in its chat.");
  assert.equal(failed("claude/m", "seat", false), "Its chat says why. Once that is fixed, send this member a message there.");
  assert.doesNotMatch(failed("copilot/m", "seat", true), /Claude/);
  assert.equal(failed("claude/m", "supervisor", true, "idle"), "");
  // The output of `claude auth status`, as Paseo's diagnostic holds it.
  assert.equal(claudeSignedOut('  Version: 2.1.358\n  Auth: {\n  "loggedIn": false,\n  "authMethod": "none"\n}'), true);
  assert.equal(claudeSignedOut("  Auth: Not logged in. Run `claude auth login`"), true);
  assert.equal(claudeSignedOut('  Auth: {\n  "loggedIn": true\n}'), false);
  assert.equal(claudeSignedOut("Claude Code\n  Version: 2.1.358"), false);
});

test("a card says what Capsule sees of each kind of member", () => {
  assert.equal(card({ model: "copilot/m", skills: ["debug"] }), "");
  assert.equal(card({ model: "claude/m" }), "Your own Claude hooks do not run in this member, so that Capsule can check it.");
  assert.match(card({ model: "claude/m", sight: "no-rules" }), /^! This chat runs without Capsule's rules.*pushes and deploys.*move it to Copilot/);
  assert.doesNotMatch(card({ model: "claude/m", sight: "no-rules" }), /hooks/);
  assert.match(card({ model: "copilot/m", sight: "auto" }), /^! Auto Accept is on.*pushes too/);
  assert.match(card({ model: "codex/m", sight: "untested" }), /^! Capsule's rules do not check what a Codex member does\..*answer in its chat\. Move its chat/);
  assert.equal(codexShortens(258_400), "Codex shortens this chat by itself near 245k. Capsule offers no size for it.");
  assert.equal(codexShortens(475_000), "Codex shortens this chat by itself near 450k. Capsule offers no size for it.");
  assert.equal(codexShortens(null), "Codex shortens this chat by itself, near 245k for most models. Capsule offers no size for it.");
  const parent = { name: "api", model: "claude/m" };
  assert.deepEqual(cloneShorten("api-clone1", parent, 160_000, {}), { row: "160k. It follows api's choice.", note: "" });
  assert.deepEqual(cloneShorten("api-clone1", parent, 117_000, { yours: 117_000 }), { row: "About 117k, your own Claude Code setting. It follows api's choice.", note: "" });
  assert.equal(cloneShorten("api-clone1", { name: "api", model: "codex/m" }, 160_000, { own: true, off: true }).row, "Left to Claude Code.");
  assert.match(cloneShorten("api-clone1", parent, 160_000, { own: true, off: true }).note, /so this chat is not shortened by itself\.$/);
  assert.match(card({ model: "claude/m", skills: ["debug"] }), /does not load its team skills/);
  assert.match(card({ model: "claude/m" }, "2.1.357"), /! Capsule is tested with Claude Code 2\.1\.358, not with your older 2\.1\.357/);
  for (const version of ["2.1.358", "2.1.1000", "3.0.0"]) assert.doesNotMatch(card({ model: "claude/m" }, version), /Claude Code/);
  assert.equal(claudeVersion("Claude Code\n  Binary: claude\n  Version: 2.1.358 (Claude Code)"), "2.1.358");
  assert.equal(claudeVersion("Claude Code\n  Version: unknown"), null);
});

test("the text about approvals does not promise what an unseen member will not do", () => {
  const member = (name: string, sight?: "auto" | "no-rules" | "untested", status = "idle", model = "copilot/m") => ({ name, model, status, sight });
  const examples = /Risky requests, such as pushes, deploys, administrator commands, secrets and changes outside this workspace, wait for you\.$/;
  assert.match(approvalsText([member("api"), member("old", "no-rules", "inactive")]), examples);
  assert.match(approvalsText([member("api")], null, true), /It stops risky requests, such as .* outside this workspace\. Who answers then/);
  const text = approvalsText([member("api"), member("web", "no-rules"), member("db", "auto")]);
  assert.match(text, /wait for you, except where a member may act without Capsule seeing it: web, db\.$/);
  assert.doesNotMatch(text, /Only/);
  const claudeTeam = [member("api"), member("web", undefined, "idle", "claude/m")];
  assert.match(approvalsText(claudeTeam, "2.1.357"), /may act without Capsule seeing it: web\.$/);
  assert.match(approvalsText(claudeTeam, "2.1.358"), examples);
});

async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "claude/s", limits: { members: 4, models: ["claude/s", "claude/m"] },
    seats: [{ name: "api", owns: ["api/**"], model: "claude/m" }, { name: "web", owns: ["web/**"], model: "copilot/m" }, { name: "db", owns: ["db/**"], model: "codex/m" }] });
  for (const seat of ["api", "web"]) await x.call(x.seat("supervisor"), "assign", { seat, summary: "x", ask: "y" });
  const roster = async () => Object.fromEntries((await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members.map((m) => [m.name, m.sight]));
  return { ...x, roster };
}

test("the server tells which members it sees: by the options the live chat runs with", async (t) => {
  const x = await team(t);
  // A live Copilot chat that reports no mode is not taken as checked.
  assert.deepEqual(await x.roster(), { supervisor: undefined, api: undefined, web: "unknown", db: "untested" });
  (x.seat("web") as any).currentModeId = "https://agentclientprotocol.com/protocol/session-modes#agent";
  assert.equal((await x.roster()).web, undefined);
  const api = x.seat("api") as any;
  assert.deepEqual(api.options, CLAUDE_STARTED);
  // A chat started without Capsule's options.
  api.options = {};
  assert.equal((await x.roster()).api, "no-rules");
  api.options = CLAUDE_OPTIONS;
  api.features = [{ id: "auto_accept", value: true }];
  assert.equal((await x.roster()).api, "auto");
  const live = (options: unknown) => ({ options, features: [] }) as any;
  assert.equal(sightOf("claude", undefined), undefined);
  assert.equal(sightOf("claude", live({ extraArgs: { settings: "not JSON" } })), "no-rules");
  assert.equal(sightOf("claude", live({ extraArgs: { settings: JSON.stringify({ disableAllHooks: true, permissions: { ask: ["Bash"] } }) } })), "no-rules");
  // Without the sandbox setting, a sandbox that allows commands by itself asks nothing.
  const settings = JSON.parse(CLAUDE_OPTIONS.extraArgs.settings);
  for (const sandbox of [undefined, {}, { autoAllowBashIfSandboxed: true }]) {
    assert.equal(sightOf("claude", live({ extraArgs: { settings: JSON.stringify({ ...settings, sandbox }) } })), "no-rules");
  }
});

test("a team saved with Claude models opens and saves unchanged", async (t) => {
  const x = await team(t);
  const board = openTeam(x.root)!, read = readSettings(board);
  assert.deepEqual(read.models, ["claude/s", "claude/m"]);
  const file = join(x.root, ".team", "team.toml"), local = join(x.root, ".team", "team.local.json");
  const before = [readFileSync(file, "utf8"), readFileSync(local, "utf8")];
  saveSettings(board, { models: read.models });
  assert.deepEqual([readFileSync(file, "utf8"), readFileSync(local, "utf8")], before);
});
