// What the roster says a member is doing, and who comes first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { AGAIN, doing, HOLD, pressGate, questionLine, readAgain, rosterEvery } from "../client/status.ts";
import type { Member, Roster } from "../shared/team.ts";

const member = (more: Partial<Member> = {}) => ({ name: "games", role: "seat", agentId: "g", status: "idle", held: null, trouble: [], ...more }) as Member;
const task = (status: string, seat = "games") => ({ id: "A-001", type: "task", seat, summary: "s", status, links: "", revision: 1 });
const ask = { agentId: "g" } as Roster["requests"][number];
const says = (m: Member, open: Roster["open"] = [], requests: Roster["requests"] = []) => { const d = doing(m, { open, requests }); return `${d.rank} ${d.text}`; };

test("a state line's status word is apart from what follows it", () => {
  assert.deepEqual(stateParts("Done · checked live: it answers · answered: yes"), ["Done", " · checked live: it answers · answered: yes"]);
  assert.deepEqual(stateParts("Dropped: a duplicate"), ["Dropped", ": a duplicate"]);
  assert.deepEqual(stateParts("Dropped by you"), ["Dropped by you", ""]);
});

test("the roster is asked for less often only while nobody works and nothing waits for the user", () => {
  const team = (...statuses: string[]) => ({ members: statuses.map((status) => member({ status } as Partial<Member>)) });
  assert.equal(rosterEvery(team("idle", "resting", "not started"), 0), 10_000);
  for (const status of ["starting", "working", "compacting"]) assert.equal(rosterEvery(team("idle", status), 0), 5_000, status);
  assert.equal(rosterEvery(team("idle"), 1), 5_000);
  assert.equal(rosterEvery(undefined), 5_000);
});

test("after an action the roster is read again until it shows what holds, then left to its usual pace", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queries = new QueryClient();
  t.after(() => queries.clear());
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
  // Paseo takes 600 ms to say that the answered request is closed.
  let now = 0, reads = 0;
  const roster = new QueryObserver(queries, { queryKey: ["capsule-roster", "h", "w1"], queryFn: async () => { reads++; return now < 600 ? ["card"] : []; } });
  t.after(roster.subscribe(() => {}));
  await settle();
  void readAgain(queries);
  await settle();
  assert.deepEqual(roster.getCurrentResult().data, ["card"], "the first read is too early");
  const pass = async (until: number) => { while (now < until) { now += 100; t.mock.timers.tick(100); await settle(); } };
  await pass(1_000);
  assert.deepEqual(roster.getCurrentResult().data, []);
  await pass(AGAIN.at(-1)!);
  const done = reads;
  await pass(20_000);
  assert.equal(reads, done);
  // An answer that failed: the card is still listed after the reads, the error is kept, and the card takes another answer.
  now = 0;
  const answer = new MutationObserver(queries, { mutationFn: async () => { throw new Error("Paseo refused"); }, onSettled: () => readAgain(queries) });
  await assert.rejects(answer.mutate(), /refused/);
  await settle();
  assert.deepEqual(roster.getCurrentResult().data, ["card"]);
  const { isSuccess, isPending, error } = answer.getCurrentResult();
  assert.deepEqual([isSuccess, isPending, error?.message], [false, false, "Paseo refused"]);
});

test("a second press answers nothing, also on the card that takes the place of the answered one", () => {
  let now = 0;
  const gate = pressGate(() => now), answered: string[] = [];
  const press = (card: string) => gate.press(() => answered.push(card));
  gate.show(["a", "b"]);
  press("a");
  press("a");
  now += 300;
  // "a" is gone: "b" stands where it stood.
  gate.show(["b"]);
  now += HOLD - 1;
  press("b");
  assert.deepEqual(answered, ["a"]);
  now += 1;
  gate.show(["b"]);
  press("b");
  assert.deepEqual(answered, ["a", "b"]);
});

test("what needs somebody is said before what the agent happens to do", () => {
  assert.equal(says(member({ status: "working" }), [task("open")], [ask]), "0 waits for you");
  assert.equal(says(member({ status: "working" }), [task("needs input")]), "1 working");
  assert.equal(says(member({ status: "resting" }), [task("needs input")]), "0 needs input, waits for the supervisor");
  assert.equal(says(member({ status: "resting" }), [task("reported")]), "1 reported, the supervisor checks it");
  assert.equal(says(member({ trouble: [{ kind: "silent", text: "No report on A-001." }] }), [task("open")]), "0 silent");
  assert.equal(says(member({ held: "No model.", status: "compacting" })), "0 on hold");
  assert.equal(says(member({ status: "compacting" }), [task("open")]), "1 compacting, messages wait");
  assert.equal(says(member({ status: "resting" })), "2 idle");
});

test("a closed chat is not told to pick a model, which releases nothing", () => {
  const note = (held: string) => doing(member({ held }), { open: [], requests: [] }).note!;
  assert.match(note("No model."), /pick a model/);
  assert.doesNotMatch(note('Its chat is closed. Reload it: "Reload agent" in the agent tab\'s menu, or paseo agent reload g.'), /pick a model/);
  assert.doesNotMatch(note("copilot session is closed"), /pick a model/);
});

test("the supervisor waits for the seats that still have to report", () => {
  const boss = member({ name: "supervisor", role: "supervisor", agentId: "s" });
  assert.equal(says(boss, [task("open"), task("open", "web"), task("needs input", "api")]), "1 waits for games and web");
  assert.equal(says(boss), "2 idle");
});

test("a member named in the supervisor's question waits for the user, silent or not, but not while it works or is held", () => {
  const question = { lines: ["?"], members: ["games"] };
  const reads = (more: Partial<Member>, open: Roster["open"] = []) => doing(member(more), { open, requests: [], question }).text;
  const silent = [{ kind: "silent" as const, text: "No report on A-001." }];
  assert.equal(reads({ trouble: silent }, [task("open")]), "waits for your answer");
  assert.equal(reads({ trouble: silent }, [task("needs input")]), "needs input, waits for your answer");
  assert.equal(reads({ status: "working" }), "working");
  assert.equal(reads({ held: "no room" }), "on hold");
  assert.equal(reads({ trouble: [{ kind: "stuck", text: "" }] }), "stuck");
  assert.equal(says(member({ trouble: silent }), [task("open")]), "0 silent", "without a question");
});

test("a copy is named by its label, to the supervisor's status and elsewhere", () => {
  const boss = member({ name: "supervisor", role: "supervisor", agentId: "s" });
  const copy = member({ name: "api-clone1", agentId: "c", copy: { of: "api", assignment: "A-001" } });
  const d = doing(boss, { open: [task("open", "api-clone1")], requests: [], members: [boss, copy] });
  assert.equal(d.text, "waits for api, clone 1");
  const asked = { id: "Q-1", from: "api-clone1", to: "web", question: "?", state: "waiting" } as NonNullable<Roster["open"][number]["questions"]>[number];
  assert.equal(questionLine([asked]).who, "api, clone 1 asked web");
  // With the roster: the member as it is called, and a member's own name as it is.
  const short = member({ name: "api2-clone1", copy: { of: "api-2", assignment: "A-002" } });
  assert.equal(questionLine([{ ...asked, from: "api2-clone1" }], [short]).who, "api-2, clone 1 asked web");
  assert.equal(questionLine([{ ...asked, from: "api-clone2" }], [member({ name: "api-clone2" })]).who, "api-clone2 asked web");
});

test("a member that asked another waits for it, and says so", () => {
  const q = (state: string, to = "pricing", from = "games", id = "Q-1") => ({ id, from, to, question: "?", state }) as NonNullable<Roster["open"][number]["questions"]>[number];
  const cart = member({ status: "resting" });
  const asked = (...list: ReturnType<typeof q>[]) => says(cart, [{ ...task("open"), questions: list }]);
  assert.equal(asked(q("waiting")), "1 waits for pricing");
  assert.equal(asked(q("waiting"), q("waiting", "stock", "games", "Q-2"), q("supervisor", "web", "games", "Q-3")), "1 waits for pricing, stock and the supervisor");
  assert.equal(asked(q("supervisor")), "1 waits for the supervisor");
  assert.equal(asked(q("answered"), q("withdrawn")), "1 idle");
  assert.equal(asked(q("waiting", "games", "pricing")), "1 idle", "the one asked does not wait");
  assert.equal(says(member({ status: "working" }), [{ ...task("open"), questions: [q("waiting")] }]), "1 working");
});

// The colors. One mapping serves the Team view and the message cards (client/states.ts): blue working, amber waiting, red blocked, failed or needs the user, green done, grey idle or routine.
import { assignmentState, NOTE_STATE, REPORT_STATE, STATE_TONE, STATUS, stateParts, toneOf, contrast, infoBlue, INFO_BLUE } from "../client/states.ts";
import { readMessage } from "../client/messages.ts";

test("every state has one theme color, and the five colors are the ones asked for", () => {
  const colors = Object.fromEntries(Object.entries(STATE_TONE).map(([s, t]) => [s, t]));
  assert.deepEqual(colors, { working: "info", waiting: "warning", needs: "danger", blocked: "danger", failed: "danger", done: "success", idle: "muted", routine: "muted" });
  assert.ok(Object.values(STATE_TONE).every((t) => ["info", "warning", "danger", "success", "muted"].includes(t)), "theme tokens only");
  assert.notEqual(STATE_TONE.working, STATE_TONE.done);
});

test("working is a blue that can be read on its background, in every notation a theme may use, or else the text color", () => {
  const on = (background: string) => infoBlue(background, "text");
  for (const white of ["#ffffff", "#FFF", "#ffffffff", "rgb(255, 255, 255)", "rgb(100% 100% 100% / 1)", "rgba(255,255,255,1)", "hsl(0, 0%, 100%)", "#f4f4f5"]) assert.equal(on(white), INFO_BLUE.light, white);
  for (const dark of ["#18181b", "#27272a", "rgba(0,0,0,1)", "hsl(220 14% 10%)"]) assert.equal(on(dark), INFO_BLUE.dark, dark);
  for (const background of ["#ffffff", "#e4e4e7", "#d4d4d8", "#383c48", "hsl(200, 60%, 80%)", "hsl(30, 80%, 20%)"]) assert.ok(contrast(on(background), background)! >= 4.5, background);
  for (const unclear of ["#888888", "#5b6175", "rgba(255, 255, 255, 0.5)", "#ffffff80", "white", "var(--x)", ""]) assert.equal(on(unclear), "text", unclear);
});

test("what a member shows in the Team view, every status", () => {
  const tone = (m: Member, open: Roster["open"] = [], requests: Roster["requests"] = []) => { const d = doing(m, { open, requests }); return `${d.state}/${d.tone}`; };
  assert.equal(tone(member({ status: "working" })), "working/info");
  assert.equal(tone(member({ status: "starting" })), "working/info");
  assert.equal(tone(member({}), [task("open")], [ask]), "needs/danger");
  assert.equal(tone(member({ held: "No model." })), "needs/danger");
  assert.equal(tone(member({ status: "error" })), "failed/danger");
  assert.equal(tone(member({ trouble: [{ kind: "silent", text: "t" }] })), "waiting/warning");
  assert.equal(tone(member({ trouble: [{ kind: "stuck", text: "t" }] })), "waiting/warning");
  assert.equal(tone(member({}), [task("needs input")]), "waiting/warning");
  assert.equal(tone(member({}), [task("blocked")]), "blocked/danger");
  assert.equal(tone(member({}), [task("error")]), "failed/danger");
  assert.equal(tone(member({}), [task("reported")]), "done/success");
  assert.equal(tone(member({ status: "compacting" })), "routine/muted");
  for (const status of ["idle", "resting", "archived", "not started"] as const) assert.equal(tone(member({ status })), "idle/muted", status);
  assert.equal(tone(member({ name: "supervisor", role: "supervisor" }), [task("open")]), "idle/muted");
});

test("what the board says of an assignment and a report, and what a message card shows", () => {
  const board: [string, string][] = [["open", "routine"], ["done: checked", "done"], ["reported", "done"], ["needs input: which one?", "waiting"], ["blocked: no access", "blocked"], ["error: crashed", "failed"], ["cancelled: not needed", "idle"]];
  for (const [status, state] of board) assert.equal(assignmentState(status), state, status);
  assert.deepEqual(REPORT_STATE, { done: "done", needs_input: "waiting", blocked: "blocked", error: "failed" });
  assert.deepEqual(Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, toneOf(v.state)])), { needs_input: "warning", blocked: "danger", error: "danger", done: "danger" });
  assert.ok(Object.values(STATUS).every((s) => s.icon && s.label), "each card has an icon and a word");
  assert.deepEqual(Object.fromEntries(Object.entries(NOTE_STATE).map(([k, v]) => [k, toneOf(v)])), { muted: "muted", warning: "warning", danger: "danger" });
  const note = readMessage("Your request was denied, so this did not run:\n    rm x\n\nDenied by the supervisor: no\n\nContinue without it if you can. If you cannot, report needs_input. Do not try the same thing another way.");
  assert.equal(note?.[0].kind === "note" && toneOf(NOTE_STATE[note[0].tone]), "danger");
});
