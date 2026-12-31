// What the Team view decides about skills and about the fold of "Worth knowing".
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { skillLine } from "../server/skills.ts";
import { afterAdd, afterRestore, afterSave, canUseBuiltIn, changedMeanwhile, foldOpen, foldToSave, jobGroups, jobName, jobOptions, jobWhen, named, nameFault, newEdit, skillsSummary, startEdit, viewSettings, warnings, worthKnowing } from "../client/skills.ts";
import { Board } from "../server/core/board.ts";
import { chooseJob, listSkills, openSkill, writeSkill } from "../server/skill-edit.ts";
import { createTeam } from "../server/team.ts";
import { setUp } from "./paseo.ts";

const md = (name: string, body = "1. Look at the log.") => `---\nname: ${name}\ndescription: "Use when the mail bounces."\n---\n${body}\n`;

async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: [{ name: "api", owns: ["api/**"], model: "copilot/m" }] });
  const board = () => new Board(x.root);
  const path = (name: string) => join(x.root, ".team/skills", name, "SKILL.md");
  const listed = () => listSkills(board());
  const skill = (name: string) => listed().skills.find((s) => s.name === name)!;
  return { ...x, board, path, listed, skill };
}

test("Worth knowing is closed at first, counts its lines, and stays as it was left", () => {
  const first = viewSettings.schema.parse({});
  const stored = { status: "ready", values: first, revision: "1" };
  assert.equal(foldOpen(stored), false);
  assert.equal(foldOpen({ status: "loading" }), false);
  assert.equal(foldToSave(stored), null);
  assert.equal(foldOpen(stored, true), true);
  assert.deepEqual(foldToSave(stored, true), { values: { worthKnowing: true, knows: false }, revision: "1" });
  // Each fold is saved by itself. `knows` is no longer drawn, and saving keeps it.
  const both = { ...stored, values: { worthKnowing: true, knows: false } };
  assert.equal(foldOpen(both, undefined, "knows"), false);
  assert.deepEqual(foldToSave(both, true, "knows"), { values: { worthKnowing: true, knows: true }, revision: "1" });
  assert.equal(foldToSave({ ...stored, saving: true }, true), null);
  assert.equal(foldToSave({ status: "loading" }, true), null);
  assert.equal(foldOpen({ status: "ready", values: viewSettings.schema.parse({ worthKnowing: true }), revision: "2" }), true);
  assert.equal(worthKnowing({ groups: [{ title: "a", lines: ["1", "2"] }, { title: "b", lines: ["3"] }], left: 4 }), "Worth knowing · 3");
});

test("a team without skills in team.toml lists the jobs, empty but the one Capsule ships a skill for", async (t) => {
  const k = await team(t);
  assert.doesNotMatch(readFileSync(join(k.root, ".team/team.toml"), "utf8"), /^skills/m);
  const data = k.listed();
  assert.deepEqual(skillsSummary(data.skills), { title: "Skills · 9", note: "" });
  assert.ok(data.skills.every((s) => !warnings(s).length));
  assert.deepEqual(data.jobs.map((j) => j.job), ["review", "decide-after-review", "split-work", "unblock", "report-to-user", "research", "explore", "safe-change", "staff-team", "clone-member", "agree-on-goal", "check-finished"]);
  assert.deepEqual(data.jobs.filter((j) => j.skill).map((j) => j.job), ["decide-after-review", "unblock", "staff-team", "clone-member", "agree-on-goal", "check-finished"]);
  assert.ok(data.jobs.every((j) => jobName(j.job) !== j.job && jobWhen(j.job)));
  // The rest are the skills installed on the machine that runs the test.
  assert.equal(jobOptions(data, "")[0].label, "No skill");
  assert.ok(jobOptions(data, "").some((o) => o.id === "decide-after-review"));

  assert.deepEqual(jobGroups(data.jobs).map((g) => [g.user, g.jobs.map((j) => jobName(j.job))]), [
    ["Supervisor", ["Decide after two reviews", "Split work", "Act on a signal", "Report to the user", "Change the team", "Clone a member", "Agree on a big goal", "Check a finished goal"]],
    ["Reviewer", ["Review"]],
    ["Any member", ["Research", "Explore", "Make a risky change"]],
  ]);
  // Another choice replaces the built-in, and one press brings it back.
  const BUILT = "decide-after-review", label = (job: string) => jobOptions(k.listed(), "", job).find((o) => o.id === BUILT)!.label;
  assert.deepEqual([label(BUILT), label("review")], ["Built-in", BUILT]);
  writeSkill(k.board(), "mine", md("mine"), "user");
  // The built-in comes right after "No skill", whatever its id sorts after.
  writeSkill(k.board(), "aaa", md("aaa"), "user");
  for (const job of [BUILT, "unblock"]) assert.deepEqual(jobOptions(k.listed(), "", job).slice(0, 2).map((o) => o.label), ["No skill", "Built-in"]);
  chooseJob(k.board(), BUILT, "mine");
  const chosen = () => k.listed().jobs.find((j) => j.job === BUILT)!.skill;
  assert.equal(skillLine(k.board(), BUILT), "Skill mine: read .team/skills/mine/SKILL.md and follow it.");
  assert.ok(canUseBuiltIn(BUILT, chosen()) && !canUseBuiltIn("review", "mine"));
  chooseJob(k.board(), BUILT, BUILT);
  assert.ok(!canUseBuiltIn(BUILT, chosen()));
  assert.equal(skillLine(k.board(), BUILT), `Skill ${BUILT}: read .team/skills/${BUILT}/SKILL.md and follow it.`);
  // A job whose built-in has another name: "No skill" is kept, and the built-in comes back by its own name.
  const signals = () => k.listed().jobs.find((j) => j.job === "unblock")!.skill;
  assert.equal(jobOptions(k.listed(), "", "unblock").find((o) => o.id === "act-on-signals")!.label, "Built-in");
  chooseJob(k.board(), "unblock", "");
  assert.deepEqual([signals(), skillLine(k.board(), "unblock"), canUseBuiltIn("unblock", signals())], ["", "", true]);
  chooseJob(k.board(), "unblock", "act-on-signals");
  assert.equal(signals(), "act-on-signals");
  assert.doesNotMatch(readFileSync(join(k.root, ".team/team.toml"), "utf8"), /^unblock/m);
  // A team skill of the job's name wins over the built-in, and the built-in can still be chosen.
  writeSkill(k.board(), "unblock", md("unblock"), "user");
  assert.equal(signals(), "unblock");
  chooseJob(k.board(), "unblock", "act-on-signals");
  assert.equal(signals(), "act-on-signals");
});

test("a skill that does not work and a changed one with a newer built-in version are shown as such", async (t) => {
  const k = await team(t);
  writeSkill(k.board(), "bounces", md("bounces"), "user");
  writeFileSync(k.path("bounces"), "---\nname: bounces\ndescription: a: b\n---\nx\n");
  // Changed by someone here, and built from an older built-in text than today's.
  appendFileSync(k.path("decide-after-review"), "one more step\n");
  const stamps = join(k.root, ".team/run/skills.json"), state = JSON.parse(readFileSync(stamps, "utf8"));
  writeFileSync(stamps, JSON.stringify({ ...state, wrote: { ...state.wrote, "decide-after-review": "an older one" } }));
  assert.match(warnings(k.skill("bounces")).join(" "), /^Does not work: /);
  assert.equal(k.skill("decide-after-review").newer, true);
  assert.deepEqual(warnings(k.skill("decide-after-review")), ["Capsule has a newer built-in version. Yours was kept."]);
  assert.deepEqual(skillsSummary(k.listed().skills), { title: "Skills · 10", note: "1 does not work, 1 has a newer version" });
});

test("a broken replacement is shown with what the members are told instead", async (t) => {
  const k = await team(t);
  writeSkill(k.board(), "bounces", md("bounces"), "user");
  chooseJob(k.board(), "research", "bounces");
  writeFileSync(k.path("bounces"), "no header\n");
  const s = k.skill("bounces");
  assert.deepEqual(s.jobs, ["research"]);
  assert.match(warnings(s).join(" "), /Does not work:.*"Research": Until it is fixed, no skill is named for this job\./);
  chooseJob(k.board(), "decide-after-review", "bounces");
  assert.match(warnings(k.skill("bounces")).join(" "), /"Decide after two reviews": The members are told to use decide-after-review instead\./);
});

test("saving over a file changed meanwhile says so and keeps the user's text", async (t) => {
  const k = await team(t);
  writeSkill(k.board(), "unblock", md("unblock", "first steps"), "user");
  const open = () => openSkill(k.board(), "unblock");
  const before = open();
  const mine = { ...startEdit(before), text: md("unblock", "my steps") };
  writeFileSync(k.path("unblock"), md("unblock", "someone else's steps"));
  assert.throws(() => writeSkill(k.board(), "unblock", mine.text, "user", mine.base), /changed since you read it/);
  assert.equal(changedMeanwhile(mine, open()), true);
  assert.equal(mine.text, md("unblock", "my steps"));
  assert.match(readFileSync(k.path("unblock"), "utf8"), /someone else/);
  // Without typed text there is nothing to protect: the view follows the file.
  assert.equal(changedMeanwhile(startEdit(before), open()), false);
  // "Save mine over it" starts from what is there now.
  writeSkill(k.board(), "unblock", mine.text, "user", open().version);
  assert.equal(changedMeanwhile(mine, open()), false);
});

test("what is typed while a save runs stays", () => {
  const edit = { base: "1", from: "a", text: "abc" };
  assert.equal(afterSave(edit, "abc", "2"), undefined);
  assert.deepEqual(afterSave(edit, "ab", "2"), { base: "2", from: "ab", text: "abc" });
});

test("a restore keeps text typed while it ran, and so does adding a skill", () => {
  const typed = { base: "1", from: "a", text: "abc" };
  assert.equal(afterRestore(undefined), undefined);
  assert.equal(afterRestore({ base: "1", from: "a", text: "a" }), undefined);
  assert.equal(afterRestore(typed), typed);
  const sent = { name: "mail", text: "a" };
  assert.deepEqual(afterAdd({ base: "", from: "a", text: "a", name: "mail" }, sent, "2"), { rest: undefined });
  assert.deepEqual(afterAdd({ base: "", from: "a", text: "abc", name: "mail" }, sent, "2"), { rest: { base: "2", from: "a", text: "abc", name: "mail" } });
  // Renamed while the save ran: the whole draft stays a new skill, under the new name.
  const renamed = { base: "", from: "a", text: "abc", name: "post" };
  assert.deepEqual(afterAdd(renamed, sent, "2"), { draft: renamed });
});

test("a new skill needs a name of its own, and its header follows the name until the text is touched", () => {
  const e = named(newEdit(), "bounces");
  assert.match(e.text, /^---\nname: bounces\n/);
  assert.equal(named({ ...e, text: `${e.text}more` }, "other").text, `${e.text}more`);
  assert.equal(nameFault("bounces", ["unblock"]), null);
  assert.match(nameFault("unblock", ["unblock"])!, /already a skill/);
  assert.match(nameFault("My Skill", [])!, /small letters/);
});
