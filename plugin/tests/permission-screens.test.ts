// The Permissions screens: what they say in each state, that only a confirmed pick is saved, and a choice made at creation.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { askedCard, bringsHint, fieldNote, modeOptions, noModes, permissionRow, pickOption, warningOf, type ProviderMode } from "../client/permissions.ts";
import { sightLines } from "../client/providers.ts";
import { entryOf } from "../server/permissions.ts";
import { eventsDir } from "../server/paseo-config.ts";
import { reach } from "../server/receivers.ts";
import { changeByUser } from "../server/staff.ts";
import { keepSafe } from "../server/switched.ts";
import { createTeam, openTeam, readRoster } from "../server/team.ts";
import { setUp } from "./paseo.ts";

const AGENT = "https://agentclientprotocol.com/protocol/session-modes#agent";
const COPILOT: ProviderMode[] = [{ id: AGENT, label: "Agent", never: false }, { id: "allow-all", label: "Allow All", never: true }];
const CLAUDE: ProviderMode[] = [{ id: "plan", label: "Plan Mode", never: false }, { id: "auto", label: "Auto mode", never: true }];
const member = (more: Record<string, unknown> = {}) => ({ name: "api", role: "member", model: "claude/m", status: "idle", brings_work: false, ...more }) as any;
const texts = (row: ReturnType<typeof permissionRow>) => [row.value, ...row.lines.map((l) => l.text)].join(" ");

test("choosing a mode in the field only asks; only Capsule's rules are saved without the warning", () => {
  assert.deepEqual(pickOption("mode:auto", null, CLAUDE), { ask: { mode: "auto", label: "Auto mode" } });
  assert.deepEqual(pickOption("mode:plan", { mode: "auto", label: "Auto mode" }, CLAUDE), { ask: { mode: "plan", label: "Plan Mode" } });
  assert.deepEqual(pickOption("mode:auto", { mode: "auto", label: "Auto mode" }, CLAUDE), {});
  assert.deepEqual(pickOption("rules", null, CLAUDE), {});
  assert.deepEqual(pickOption("rules", { mode: "auto", label: "Auto mode" }, CLAUDE), { save: null });
  const options = modeOptions("copilot", "Copilot", COPILOT);
  assert.deepEqual([options[0]!.id, options[0]!.label], ["rules", "Capsule’s rules"]);
  assert.match(options.find((o) => o.label === "Agent")!.detail!, /rules off here too/);
  assert.match(options.find((o) => o.label === "Allow All")!.detail!, /Never asks/);
});

test("the warning says what runs unchecked, and more for the supervisor", () => {
  const warn = (who: string, provider = "claude") => warningOf({ member: who, provider, providerName: provider === "claude" ? "Claude" : "Copilot", label: "Plan Mode", never: false });
  assert.match(warn("api").body, /Pushes, deletes, secrets.*run unchecked.*Claude decides what asks you, not Capsule\. Events for api go to the supervisor\./);
  assert.doesNotMatch(warn("api").body, /change the team/);
  assert.match(warn("supervisor").body, /It also reads events, which are text from outside, and can change the team\./);
  assert.equal(warn("supervisor").title, "Turn Capsule’s rules off for the supervisor?");
  assert.equal(warn("api").use, "Use Plan Mode");
  assert.match(warn("api", "copilot").body, /Approvals you saved in Copilot apply\./);
  assert.match(warningOf({ member: "api", provider: "claude", providerName: "Claude", label: "Auto mode", never: true }).body, /it never asks/);
});

test("Pi and a provider whose modes Capsule does not offer say that there is nothing to pick", () => {
  const row = permissionRow(member({ model: "pi/x" }), "Pi", []);
  assert.deepEqual([row.value, row.buttons], ["Nothing to pick", []]);
  assert.match(noModes("pi", "Pi"), /Capsule cannot check what it does/);
  assert.match(noModes("codex", "Codex"), /offers no modes of Codex/);
});

test("the card of each state: in effect, not in effect yet, failed, unchecked, and no claim that the rules hold while they may be off", () => {
  const chosen = { mode: "auto", label: "Auto mode" };
  const row = (more: Record<string, unknown>) => permissionRow(member(more), "Claude", CLAUDE);
  const inEffect = row({ sight: "mode", mode: "Auto mode", permissions: { chosen } });
  const unnamed = row({ sight: "mode", mode: null, permissions: { chosen } });
  assert.equal(unnamed.value, "You chose Auto mode");
  assert.match(texts(unnamed), /cannot tell which mode the chat is in now/);
  assert.doesNotMatch(texts(unnamed), /never asks/);
  assert.deepEqual([inEffect.value, inEffect.badge, inEffect.buttons.map((b) => b.mode)], ["Auto mode, Claude’s own mode", "Capsule’s rules off", [null]]);
  assert.match(texts(inEffect), /Capsule’s rules are off\. It never asks/);
  const planning = row({ sight: "mode", mode: "Plan Mode", permissions: { chosen } });
  assert.deepEqual([planning.value, planning.badge], ["You chose Auto mode", "Capsule’s rules off"]);
  assert.match(texts(planning), /The chat is in Plan Mode now\./);
  assert.doesNotMatch(texts(planning), /never asks/);
  const waiting = row({ permissions: { chosen, pending: true } });
  assert.equal(waiting.badge, "Not in effect yet");
  assert.match(texts(waiting), /Not in effect yet\. Capsule’s rules still hold.*reloads the chat when it is idle/);
  assert.match(texts(row({ sight: "no-rules", permissions: { chosen, pending: true } })), /Not in effect yet\. This chat is unchecked\./);
  assert.match(texts(row({ sight: "mode", mode: "Plan Mode", permissions: { chosen, pending: true } })), /still runs in Plan Mode: Capsule’s rules are off/);
  assert.match(texts(row({ sight: "no-rules", permissions: { chosen, pending: true, failed: true } })), /Switching failed/);

  const back = row({ sight: "no-rules", mode: "Auto mode", permissions: { pending: true } });
  assert.equal(back.badge, "Rules still off");
  assert.match(texts(back), /This chat is unchecked: it runs in Auto mode/);
  assert.deepEqual(back.buttons.map((b) => b.label), ["Keep Auto mode"]);
  const failed = row({ sight: "no-rules", permissions: { pending: true, failed: true } });
  assert.match(texts(failed), /Putting them back failed\. This chat is unchecked/);
  assert.deepEqual(failed.buttons.map((b) => b.mode), [null]);

  const unknown = permissionRow(member({ model: "copilot/m", sight: "unknown" }), "Copilot", COPILOT);
  assert.match(texts(unknown), /cannot tell whether its rules hold/);
  assert.deepEqual(row({}), { value: "Capsule’s rules", lines: [], buttons: [] });
  for (const sight of ["no-rules", "auto", "unknown", "switched", "untested", "mode"]) {
    for (const permissions of [undefined, { chosen }, { chosen, pending: true }, { pending: true }, { ask: { mode: "auto", label: "Auto mode" } }]) {
      assert.doesNotMatch(texts(row({ sight, permissions })), /rules hold in|rules still hold|rules are on/i, `${sight} ${JSON.stringify(permissions)}`);
    }
  }
  // The lines under the card do not repeat or contradict the row.
  assert.deepEqual(sightLines({ model: "claude/m", sight: "mode", permissions: { chosen } }), []);
});

test("\"Was that you?\" has both answers, and keeping names the mode already chosen", () => {
  const ask = { mode: "auto", label: "Auto mode" };
  const card = askedCard(member({ permissions: { ask } }), "Claude", CLAUDE, "api");
  assert.deepEqual([card.title, card.keep, card.use], ["api’s chat was switched to Auto mode in Paseo. Was that you?", "Keep Capsule’s rules", "Use Auto mode"]);
  assert.match(card.holds, /rules hold/);
  assert.match(card.body, /never asks.*Events for api go to the supervisor/);
  const off = askedCard(member({ sight: "no-rules", permissions: { ask } }), "Claude", CLAUDE, "api");
  assert.match(off.holds, /not checked/);
  assert.doesNotMatch(off.holds, /rules hold/);
  const chosen = askedCard(member({ permissions: { ask, chosen: { mode: "plan", label: "Plan Mode" } } }), "Claude", CLAUDE, "api");
  assert.equal(chosen.keep, "Keep Plan Mode");
  assert.match(askedCard(member({ name: "supervisor", role: "supervisor", permissions: { ask } }), "Claude", CLAUDE, "the supervisor").body, /reads events/);
});

const input = { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: [{ name: "api", owns: ["api/**"], model: "claude/m" }] };

function fresh(t: TestContext) {
  const x = setUp(t);
  Object.assign(x.providers[0]!, { modes: COPILOT });
  Object.assign(x.providers[1]!, { modes: CLAUDE });
  return x;
}

test("modes chosen at creation are stored on this computer and start the chats in them; nothing chosen changes nothing", async (t) => {
  const x = fresh(t);
  await createTeam(x.paseo, { ...input, permissions: { supervisor: "allow-all", api: "auto" } });
  assert.deepEqual([entryOf(x.root, "supervisor").choice?.mode, entryOf(x.root, "api").choice?.mode], ["allow-all", "auto"]);
  assert.equal(existsSync(join(eventsDir(x.root), "permissions.json")), true);
  const sup = x.seat("supervisor") as any;
  assert.equal(sup.config.config.modeId, "allow-all");
  await x.call(sup, "assign", { seat: "api", summary: "x", ask: "y" });
  const api = (x.seat("api") as any).config.config;
  // Only when its chat is shortened, and none of Capsule's rules.
  assert.deepEqual([api.modeId, api.options], ["auto", { extraArgs: { settings: '{"autoCompactWindow":193000}' } }]);

  const plain = fresh(t);
  await createTeam(plain.paseo, input);
  assert.equal(existsSync(join(eventsDir(plain.root), "permissions.json")), false);
});

test("a mode the provider does not list, or not yet, stops the creation before anything is made", async (t) => {
  for (const [permissions, message] of [[{ api: "nope" }, /claude has no such mode/], [{ web: "auto" }, /no member named web/]] as const) {
    const x = fresh(t);
    await assert.rejects(createTeam(x.paseo, { ...input, permissions }), message);
    assert.equal(existsSync(join(x.root, ".team")), false);
  }
  const x = fresh(t);
  Object.assign(x.providers[1]!, { modes: [] });
  await assert.rejects(createTeam(x.paseo, { ...input, permissions: { api: "auto" } }), /not listed claude's modes yet\. Try again in a moment\./);
  assert.equal(existsSync(join(x.root, ".team")), false);
});

test("a Copilot chat that reports no mode gets events until it has completed a turn without one", async (t) => {
  const x = fresh(t);
  await x.create();
  const board = () => openTeam(x.root)!;
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "x", ask: "y" });
  await changeByUser({ paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported }, board(), { action: "change", member: "web", brings_work: true });
  const web = x.seat("web") as any;
  const to = async () => { const r = await reach(x.paseo, board(), "web", { halted: () => false, chatDue: () => false }); return "no" in r ? r.no : "events"; };
  assert.equal(await to(), "events");
  const { noteRan } = await import("../server/switched.ts");
  noteRan(board(), web.id, "an earlier session");
  assert.equal(await to(), "events");
  noteRan(board(), web.id, web.id);
  assert.match(await to(), /reports no mode/);
  web.currentModeId = AGENT;
  assert.equal(await to(), "events");
});

test("a clone's card, which has no Permissions row, still says that its chat reports no mode", () => {
  const m = { model: "copilot/m", sight: "unknown" as const };
  assert.deepEqual(sightLines(m), []);
  assert.match(sightLines({ ...m, copy: { of: "api" } })[0]!.text, /cannot tell whether its rules hold/);
});

test("the Edit form tells what the chat shows, and the work switch says that a mode member gets no events", () => {
  const chosen = { mode: "auto", label: "Auto mode" };
  assert.match(fieldNote(member({ permissions: { chosen, pending: true } }), "Claude", CLAUDE)![0]!.text, /Not in effect yet\. Capsule’s rules still hold/);
  assert.match(fieldNote(member({ sight: "no-rules" }), "Claude", CLAUDE)![0]!.text, /not in force/);
  assert.equal(fieldNote(member(), "Claude", CLAUDE), undefined);
  assert.match(bringsHint(member({ permissions: { chosen } })), /still gets no trigger events/);
  assert.match(bringsHint(member()), /Also needed to get a trigger's events/);
});

test("a second choice that ends is told too", async (t) => {
  const x = fresh(t);
  await x.create();
  const board = () => openTeam(x.root)!;
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api") as any;
  const keeper = { paseo: x.paseo, compactor: x.compactor, approvals: x.approvals, setMode: async (_id: string, _p: string, mode: string) => { api.currentModeId = mode; } };
  const { choosePermissions } = await import("../server/switched.ts");
  Object.assign(api, { currentModeId: AGENT, availableModes: COPILOT });
  for (let i = 0; i < 2; i++) {
    await choosePermissions(keeper, board(), "api", "allow-all");
    api.availableModes = [COPILOT[0]];
    await keepSafe(keeper, board(), "api", api.id);
    api.availableModes = COPILOT;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(x.notes.filter((n) => n.title === "The mode you picked for api has ended").length, 2);
  assert.equal((await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!.members.find((m) => m.name === "api")!.sight, undefined);
});
