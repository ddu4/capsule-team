// What the staffing screens do on the server side, and what the client works out before it sends.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { answersFor, fieldsOf, patchOf, seatsMissing, settingsMissing, settingsPatch, split, splitFolders, startFrom, takesAllAway } from "../client/members.ts";
import { restartNotice, roleOf } from "../server/instructions.ts";
import { readSettings, saveSettings, tellNow } from "../server/settings.ts";
import { chooseJob } from "../server/skill-edit.ts";
import { SKILLS, skillFile } from "../server/skill-texts.ts";
import { teamTools } from "../server/tools.ts";
import { changeByUser, staffLog, staffState } from "../server/staff.ts";
import { createTeam, openTeam, paseoLocal, readRoster } from "../server/team.ts";
import { setRules } from "../server/team-rules.ts";
import { write } from "./core/helpers/teamkit.ts";
import { setUp } from "./paseo.ts";

const input = { workspaceId: "w1", name: "german", goal: "Get me ready for the exam.", supervisorModel: "copilot/s", seats: [] as any[] };
const roster = (x: ReturnType<typeof setUp>) => readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch);
const file = (x: ReturnType<typeof setUp>, name: string) => readFileSync(join(x.root, ".team", name), "utf8");

async function team(t: TestContext) {
  const x = setUp(t);
  await x.create();
  return { x, board: openTeam(x.root)! };
}

test("a team of only a supervisor, with nothing to do first: it is told to wait, and nothing is assigned", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { ...input, first: "  ", limits: { members: 4, models: ["copilot/m"] } });
  const [first] = x.sent;
  assert.match(first.text, /Goal from the user:\nGet me ready for the exam\./);
  assert.match(first.text, /has not asked for anything yet.*assign nothing and change nothing/s);
  assert.doesNotMatch(first.text, /Start now\./);
  const board = openTeam(x.root)!;
  assert.deepEqual([board.seats().length, board.open().length, x.agents.size], [0, 0, 1]);
  assert.match(file(x, "team.toml"), /members = 4\nmodels = \["copilot\/m"\]/);
  const r = (await roster(x))!;
  assert.deepEqual([r.asked, r.staffed], [{ text: "Get me ready for the exam.", at: null }, null]);
});

test("what to do first is the first request, apart from what the team is for", async (t) => {
  const x = setUp(t);
  await createTeam(x.paseo, { ...input, first: "Grade my two essays." });
  assert.match(x.sent[0].text, /The user's first request:\nGrade my two essays\.\n\nStart now\./);
  assert.equal(paseoLocal(openTeam(x.root)!)!.first_task, "Grade my two essays.");
  assert.deepEqual((await roster(x))!.asked, { text: "Get me ready for the exam.", at: null }, "the header shows the purpose");
});

test("members picked by hand above the limit raise it, and get their subject, kind and skills", async (t) => {
  const x = setUp(t);
  write(join(x.root, ".github/skills/mine/SKILL.md"), "---\nname: mine\ndescription: Mine\n---\nDo it.\n");
  const seats = [
    { name: "critic", owns: [], subject: "essay feedback", kind: "reviewer" as const, about: "Says what is wrong", model: "copilot/big", skills: ["mine"] },
    { name: "planner", owns: ["plan/**"], model: "copilot/m" },
  ];
  await createTeam(x.paseo, { ...input, seats, limits: { members: 1, models: ["copilot/m"] } });
  const board = openTeam(x.root)!;
  assert.match(file(x, "team.toml"), /members = 2/);
  assert.deepEqual(board.seats().map((s) => [s.name, s.subject, s.kind, s.model]), [["critic", "essay feedback", "reviewer", "copilot/big"], ["planner", undefined, undefined, "copilot/m"]]);
  const r = (await roster(x))!;
  assert.deepEqual(r.members.find((m) => m.name === "critic")!.skills, ["mine"]);
  assert.equal(x.agents.size, 1, "members start with their first assignment");
});

test("a kind that needs no folders can be sent as it is picked, and its card says what it answers for", async (t) => {
  const none = { name: "", kind: null, about: "", folders: "", subject: "", model: "copilot/m", skills: [] };
  for (const kind of ["reviewer", "researcher", "operator", "product"] as const) assert.equal(seatsMissing([{ ...none, ...startFrom(none, kind, []) }]), null);
  // A maker changes files, so the user says which.
  assert.match(seatsMissing([{ ...none, ...startFrom(none, "maker", []) }])!, /Say what maker answers for/);

  const picked = { ...none, ...startFrom(none, "reviewer", ["reviewer"]) };
  assert.equal(picked.name, "reviewer-2");
  // What the user wrote stays; what the last kind filled in goes with it.
  const own = { ...picked, subject: "Releases" };
  assert.equal({ ...own, ...startFrom(own, "operator", []) }.subject, "Releases");
  assert.equal({ ...picked, ...startFrom(picked, null, []) }.subject, "");

  const x = setUp(t);
  await createTeam(x.paseo, { ...input, seats: [{ name: picked.name, owns: [], subject: picked.subject, kind: "reviewer" as const, about: picked.about, model: picked.model }] });
  assert.equal(answersFor((await roster(x))!.members.find((m) => m.name === "reviewer-2")!), "Reviewing the team's work");
});

test("two members picked by hand cannot answer for the same", async (t) => {
  const x = setUp(t);
  const seats = [{ name: "a", owns: [], subject: "Essays", model: "copilot/m" }, { name: "b", owns: [], subject: "essays", model: "copilot/m" }];
  await assert.rejects(createTeam(x.paseo, { ...input, seats }), /a and b would both answer for essays/);
  assert.equal(existsSync(join(x.root, ".team")), false);
});

test("the screen's change, deactivate and activate are recorded as the user's, and no limit binds them", async (t) => {
  const { x, board } = await team(t);
  writeFileSync(join(x.root, ".team/team.toml"), file(x, "team.toml").replace(/members = \d+/, "members = 1"));
  const hand = { paseo: x.paseo, compactor: x.compactor };
  await changeByUser(hand, board, { action: "change", member: "api", about: "The server side", model: "copilot/unlisted" });
  await changeByUser(hand, board, { action: "deactivate", member: "api" });
  assert.equal((await roster(x))!.members.find((m) => m.name === "api")!.status, "inactive");
  await changeByUser(hand, board, { action: "activate", member: "api" });
  assert.deepEqual(staffLog(board).map((c) => [c.by, c.action]), [["user", "activate"], ["user", "deactivate"], ["user", "change"]]);
  assert.match(staffState(board).log!.at(-1)!.line, /^You activated api/);
  const r = (await roster(x))!;
  assert.match(r.staffed!.line, /^You activated api/);
});

test("settings save what changed and nothing else", async (t) => {
  const { x, board } = await team(t);
  const toml = join(x.root, ".team/team.toml"), rules = join(x.root, ".team/rules.md");
  writeFileSync(toml, `# keep me\n${file(x, "team.toml")}\n[extra]\nmine = 1\n`);
  writeFileSync(rules, "# Rules\n\nSome text of mine.\n\n- old rule\n- kept rule\n");
  const before = file(x, "team.toml"), was = readSettings(board);
  assert.deepEqual([was.purpose, was.rules, was.otherText, was.afterClose], ["Ship it", ["old rule", "kept rule"], true, "continue"]);
  saveSettings(board, { ...was, was: was.rules });
  assert.equal(file(x, "team.toml"), before, "saving what is there writes nothing");
  saveSettings(board, { purpose: "Ship it safely", was: was.rules, rules: ["kept rule", "new rule"], members: 7, models: ["copilot/m"], afterClose: "wait" });
  const now = readSettings(board);
  assert.deepEqual([now.purpose, now.rules, now.members, now.models, now.afterClose], ["Ship it safely", ["kept rule", "new rule"], 7, ["copilot/m"], "wait"]);
  assert.match(file(x, "team.toml"), /# keep me[\s\S]*\[extra\]\nmine = 1/);
  assert.match(file(x, "rules.md"), /Some text of mine\.[\s\S]*- kept rule[\s\S]*- new rule/);
  assert.doesNotMatch(file(x, "rules.md"), /old rule/);
  assert.throws(() => saveSettings(board, { ...now, purpose: " ", was: now.rules }), /Say what the team is for/);
});

test("rules changed meanwhile: nothing of the save is taken", async (t) => {
  const { x, board } = await team(t);
  setRules(board, [], ["a"]);
  setRules(board, ["a"], ["a", "b"]);
  const was = readSettings(board);
  setRules(board, ["a", "b"], ["b", "a"]);
  const rules = file(x, "rules.md"), toml = file(x, "team.toml");
  assert.throws(() => saveSettings(board, { was: was.rules, rules: ["a", "c"], members: 9 }), /Nothing was saved: the rules changed meanwhile.*open it again/);
  assert.deepEqual([file(x, "rules.md"), file(x, "team.toml")], [rules, toml]);
  saveSettings(board, { members: 9 });
  assert.equal(file(x, "rules.md"), rules, "other settings never touch the rules");
});

test("a repeated rule keeps its places and wording when another is edited", async (t) => {
  const { x, board } = await team(t);
  const rules = join(x.root, ".team/rules.md");
  writeFileSync(rules, "# Mine\n\n- Ask first.\n- Be\n  brief.\n\nBetween.\n\n- Ask first.\n- Use German.\n");
  const save = (now: string[]) => saveSettings(board, { was: readSettings(board).rules, rules: now });
  save(["Ask first.", "Be brief.", "Ask first.", "Use English."]);
  assert.equal(file(x, "rules.md"), "# Mine\n\n- Ask first.\n- Be\n  brief.\n\nBetween.\n\n- Ask first.\n- Use English.\n");
  save(["Ask first.", "Ask first.", "Be brief.", "Use English."]);
  assert.equal(file(x, "rules.md"), "# Mine\n\n- Ask first.\n\nBetween.\n\n- Ask first.\n- Be\n  brief.\n- Use English.\n");
  save(["Ask first.", "Ask first.", "No jokes.", "Be brief.", "Use English."]);
  assert.deepEqual(readSettings(board).rules, ["Ask first.", "Ask first.", "No jokes.", "Be brief.", "Use English."]);
  assert.match(file(x, "rules.md"), /Between\.\n/);
});

const SECTIONS = "## Language\n- English.\n\n## Style\n- Be brief.\n\n## Git\n- Sign commits.\n";

test("rules the user did not touch stay under their headings", async (t) => {
  const { x, board } = await team(t);
  const after = (before: string, now: string[]) => {
    writeFileSync(join(x.root, ".team/rules.md"), before);
    setRules(board, readSettings(board).rules, now);
    return file(x, "rules.md");
  };
  assert.equal(after(SECTIONS, ["Be brief.", "Sign commits.", "Run the tests."]),
    "## Language\n\n## Style\n- Be brief.\n\n## Git\n- Sign commits.\n\n# Rules the user told the supervisor\n\n- Run the tests.\n");
  assert.equal(after(SECTIONS, ["English.", "Be very brief.", "Sign commits."]), SECTIONS.replace("Be brief.", "Be very brief."));
  assert.equal(after(SECTIONS, ["English.", "Sign commits.", "Be brief."]), "## Language\n- English.\n\n## Style\n\n## Git\n- Sign commits.\n- Be brief.\n");
  assert.equal(after(SECTIONS, ["New.", "English.", "Be brief.", "Sign commits."]), SECTIONS.replace("- English.", "- New.\n- English."));
  // The form cannot tell this from an edit of the last rule, so it is one, under that rule's heading.
  assert.equal(after(SECTIONS, ["English.", "Be brief.", "Tell the user when blocked."]), SECTIONS.replace("Sign commits.", "Tell the user when blocked."));
  const twice = "## A\n- Ask.\n\n## B\n- Test.\n- Ask.\n";
  assert.equal(after(twice, ["Test.", "Ask."]), "## A\n\n## B\n- Test.\n- Ask.\n");
  assert.equal(after(twice, ["Ask.", "Ask.", "Test.", "Ask."]), "## A\n- Ask.\n- Ask.\n\n## B\n- Test.\n- Ask.\n");
});

test("random edits: the list is the form's, and what both share keeps its heading", async (t) => {
  const { x, board } = await team(t);
  let seed = 1;
  const upTo = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const word = () => `Rule ${upTo(7)}.`;
  const longest = (a: string[], b: string[]): number => {
    let row = new Array<number>(b.length + 1).fill(0);
    for (const l of a) {
      const next = [0];
      b.forEach((r, j) => next.push(l === r ? row[j] + 1 : Math.max(next[j], row[j + 1])));
      row = next;
    }
    return row[b.length];
  };
  const placed = (text: string) => {
    let heading = "";
    return text.split("\n").flatMap((l) => (l.startsWith("#") && (heading = l), l.startsWith("- ") ? [[heading, l.slice(2)]] : []));
  };
  for (let run = 0; run < 1000; run++) {
    const before = "Intro.\n\n" + Array.from({ length: 1 + upTo(4) }, (_, s) => `## S${s}\n` + Array.from({ length: upTo(4) }, () => `- ${word()}\n`).join("") + (upTo(3) ? "" : `\nNote ${s}.\n`)).join("\n");
    writeFileSync(join(x.root, ".team/rules.md"), before);
    const was = readSettings(board).rules, now = [...was];
    for (let n = 1 + upTo(4); n; n--) {
      const kind = upTo(4), at = upTo(now.length + 1);
      if (kind === 0) now.splice(at, 0, word());
      else if (kind === 1) now.splice(at, 1);
      else if (kind === 2) now.splice(at, 1, word());
      else now.splice(upTo(now.length + 1), 0, ...now.splice(at, 1));
    }
    setRules(board, was, now);
    const result = file(x, "rules.md"), said = `${before}${JSON.stringify(now)}\n${result}`;
    assert.deepEqual(readSettings(board).rules, now, said);
    const pairs = (text: string) => placed(text).map((p) => p.join("|"));
    assert.ok(longest(pairs(before), pairs(result)) >= longest(was, now), said);
    const prose = (text: string) => text.split("\n").filter((l) => l && !l.startsWith("- ") && !l.startsWith("# Rules the user"));
    assert.deepEqual(prose(result), prose(before), said);
  }
});

test("a purpose saved while an older note is being sent still arrives", async (t) => {
  const { x, board } = await team(t);
  saveSettings(board, { purpose: "Ship it safely" });
  x.fail.hold = async () => { x.fail.hold = undefined; saveSettings(board, { purpose: "Ship it with tests" }); };
  await x.compactor.wake(x.paseo, board.local()!.supervisor!, "Hello.");
  assert.match(x.sent.at(-1)!.text, /Ship it safely/);
  assert.match(await x.call(x.seat("supervisor"), "lookup", {}), /It is now: Ship it with tests/);
});

test("a saved purpose is with the supervisor before the user's next message", async (t) => {
  const { x, board } = await team(t);
  const hand = { paseo: x.paseo, compactor: x.compactor, watch: x.watch }, before = x.sent.length;
  saveSettings(board, { purpose: "Ship it safely" });
  await tellNow(hand, board);
  assert.deepEqual(x.sent.slice(before).map((s) => [s.to, s.how]), [["supervisor", "queue"]]);
  assert.match(x.sent.at(-1)!.text, /Start nothing for it[\s\S]*---[\s\S]*It is now: Ship it safely/);
  await tellNow(hand, board);
  assert.equal(x.sent.length, before + 1, "nothing left to tell");
});

test("a team without a purpose saves the continue switch from the form", async (t) => {
  const { x, board } = await team(t);
  writeFileSync(join(x.root, ".team/team.toml"), file(x, "team.toml").replace(/^goal = .*\n/m, ""));
  const { purpose, rules, members, models, afterClose } = readSettings(board);
  assert.equal(purpose, "");
  const opened = { purpose, rules, members, models: models.length ? models : ["copilot/m"], afterClose };
  const patch = settingsPatch(opened, { ...opened, afterClose: "wait" });
  assert.equal(settingsMissing(patch), null);
  saveSettings(board, patch);
  assert.equal(readSettings(board).afterClose, "wait");
  assert.match(settingsMissing({ purpose: "", was: rules })!, /what the team is for/);
});

test("activating before the deactivation notice went out leaves only what is true", async (t) => {
  const { x, board } = await team(t);
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "Login", ask: "Add login", depth: "quick" });
  const hand = { paseo: x.paseo, compactor: x.compactor };
  await changeByUser(hand, board, { action: "deactivate", member: "api" });
  await changeByUser(hand, board, { action: "activate", member: "api" });
  const said = await x.call(x.seat("api"), "lookup", {});
  assert.match(said, /You are active again\./);
  assert.doesNotMatch(said, /You are deactivating/);
});

test("saving one setting does not undo another that was saved meanwhile", async (t) => {
  const { board } = await team(t);
  const opened = () => { const { purpose, rules, members, models, afterClose } = readSettings(board); return { purpose, rules, members, models, afterClose }; };
  const stale = opened(), other = opened();
  saveSettings(board, settingsPatch(other, { ...other, members: 7, afterClose: "wait" }));
  saveSettings(board, settingsPatch(stale, { ...stale, purpose: "Ship it safely" }));
  const now = readSettings(board);
  assert.deepEqual([now.purpose, now.members, now.afterClose], ["Ship it safely", 7, "wait"]);
  assert.deepEqual(settingsPatch(stale, stale), {});
});

test("the screen's order of rules is the file's, and what was not edited stays as written", async (t) => {
  const { x, board } = await team(t);
  const rules = join(x.root, ".team/rules.md");
  writeFileSync(rules, "# Mine\n\nText of mine.\n\n- Use English.\n\n## Later\n- Use German.\n  Always.\n- Be brief.\n");
  const shown = () => readSettings(board).rules;
  const save = (now: string[]) => saveSettings(board, { was: shown(), rules: now });
  save(["Use German. Always.", "Use English.", "Be brief."]);
  assert.deepEqual(shown(), ["Use German. Always.", "Use English.", "Be brief."]);
  assert.equal(file(x, "rules.md"), "# Mine\n\nText of mine.\n\n\n## Later\n- Use German.\n  Always.\n- Use English.\n- Be brief.\n", "one of two swapped rules stays, the other goes after it");
  save(["Use German. Always.", "Use British English.", "Be brief."]);
  assert.deepEqual(shown(), ["Use German. Always.", "Use British English.", "Be brief."], "an edited rule stays where it was");
  save(["Be brief.", "Use German. Always.", "Use British English.", "No jokes."]);
  assert.deepEqual(shown(), ["Be brief.", "Use German. Always.", "Use British English.", "No jokes."]);
  save(["No jokes."]);
  assert.deepEqual(shown(), ["No jokes."]);
  assert.match(file(x, "rules.md"), /# Mine\n\nText of mine\./);
});

test("what the user asked first counts as their words", async (t) => {
  const x = setUp(t), first = "From now on, never rewrite my essays.";
  await createTeam(x.paseo, { ...input, first });
  await x.call(x.seat("supervisor"), "rule", { words: first });
  assert.deepEqual(readSettings(openTeam(x.root)!).rules, [first]);
});

test("a purpose with its own \"Start now.\" paragraph cuts nothing off", async (t) => {
  for (const first of ["", "Grade my essays."]) {
    const x = setUp(t);
    await createTeam(x.paseo, { ...input, goal: "Exam in June.\n\nStart now. Daily.\n\nKeep it short.", first });
    const { text } = x.sent[0];
    assert.match(text, /Keep it short\.[\s\S]*Tools, from Capsule[\s\S]*Skill staff-team/);
  }
});

test("a changed purpose reaches the supervisor once, as context", async (t) => {
  const { x, board } = await team(t);
  const sup = x.seat("supervisor");
  saveSettings(board, { purpose: "Ship it safely" });
  saveSettings(board, { purpose: "Ship it with tests" });
  const said = await x.call(sup, "lookup", {});
  assert.match(said, /\[notice: staff\] \[capsule → supervisor\] The user changed what the team is for\. It is now: Ship it with tests This is context, not a new request\./);
  assert.doesNotMatch(said, /Ship it safely/);
  assert.doesNotMatch(await x.call(sup, "lookup", {}), /changed what the team is for/);
});

test("a member that already answers for nothing can still be edited", () => {
  const old = fieldsOf({ owns: [], model: "copilot/m", about: "x" } as any);
  assert.equal(takesAllAway({ ...old, about: "y" }, patchOf(old, { ...old, about: "y" })), false);
  const owner = { ...old, folders: "src" };
  assert.equal(takesAllAway(old, patchOf(owner, old)), true);
});

test("the staff tool does not name a skill over the user's choice", async (t) => {
  const { x, board } = await team(t);
  const role = () => roleOf(board, { root: x.root, role: "supervisor", seat: "supervisor" })!;
  const staff = () => teamTools(x.approvals, x.compactor).supervisor.find((d) => d.name === "staff")!.description;
  assert.match(role(), /When a goal arrives, and when work fits no member: Skill staff-team/);
  write(join(x.root, ".team/skills/hiring/SKILL.md"), "---\nname: hiring\ndescription: Hiring\n---\nHire.\n");
  chooseJob(board, "staff-team", "hiring");
  assert.match(role(), /fits no member: Skill hiring/);
  chooseJob(board, "staff-team", "");
  assert.doesNotMatch(role(), /fits no member|Skill hiring|staff-team/);
  assert.doesNotMatch(staff(), /staff-team/);
});

test("a team outside git is told nothing about git", async (t) => {
  const x = setUp(t);
  rmSync(join(x.root, ".git"), { recursive: true });
  await createTeam(x.paseo, { ...input, goal: "Learn German.", seats: [{ name: "critic", owns: [], subject: "essays", model: "copilot/m" }] });
  await x.call(x.seat("supervisor"), "assign", { seat: "critic", summary: "Essay", ask: "Grade it", depth: "verified" });
  const texts = [...x.sent.map((s) => s.text), restartNotice("critic", ["A-001"]), ...Object.keys(SKILLS).map(skillFile)];
  for (const text of [...texts, ...Object.values(SKILLS).flatMap((s) => Object.values(s.files ?? {}))]) assert.doesNotMatch(text, /\bgit\b|commit/i);
});

test("the form sends only what the user changed, and says what a picked member lacks", () => {
  const before = fieldsOf({ owns: ["api/**"], model: "copilot/m", about: "x", skills: ["a", "b"] } as any);
  assert.equal(patchOf(before, { ...before, folders: " api/** ,", skills: ["b", "a"] }), null);
  assert.deepEqual(patchOf(before, { ...before, folders: "api/**\ndocs", about: "" }), { about: "", folders: ["api/**", "docs"] });
  assert.deepEqual(splitFolders("a, b\n c,,"), ["a", "b", "c"]);
  assert.deepEqual(split([{ id: "1" }, { id: "2" }, { id: "3" }], ["3"]), { first: [{ id: "3" }], rest: [{ id: "1" }, { id: "2" }] });
  const seat = { ...before, name: "aa", folders: "", subject: "" };
  assert.match(seatsMissing([seat])!, /what aa answers for/);
  assert.match(seatsMissing([{ ...seat, name: "Supervisor", subject: "s" }])!, /cannot be used/);
  assert.equal(seatsMissing([{ ...seat, subject: "s" }, { ...seat, name: "bb", folders: "src" }]), null);
});
