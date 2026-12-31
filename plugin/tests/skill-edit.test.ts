// Writing and giving team skills: the supervisor's tool, the calls of the Team view, and what they keep.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { errorText, notSaved } from "../client/errors.ts";
import { teamProblems } from "../client/skills.ts";
import { Board } from "../server/core/board.ts";
import { jobOptions } from "../client/skills.ts";
import { changeLines, chooseJob, editSkill, listSkills, openSkill, planGive, restoreSkill, writeSkill } from "../server/skill-edit.ts";
import { skillFile } from "../server/skill-texts.ts";
import { memberSkills, skillLine, skillProblems, skillsEnv } from "../server/skills.ts";
import { createTeam, readRoster } from "../server/team.ts";
import { setUp } from "./paseo.ts";

const md = (name: string, description = "Use when the mail bounces.", body = "1. Look at the log.") => `---\nname: ${name}\ndescription: "${description}"\n---\n${body}\n`;
const BUILT = "decide-after-review";

async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: ["api", "web"].map((s) => ({ name: s, owns: [`${s}/**`], model: "copilot/m" })) });
  const board = () => new Board(x.root);
  const path = (name: string) => join(x.root, ".team/skills", name, "SKILL.md");
  const tool = (input: object, who = "supervisor") => x.call(x.seat(who), "team_skill", input);
  const held = (who: string) => listSkills(board()).skills.filter((s) => s.members.includes(who)).map((s) => s.name);
  const told = () => x.notes.filter((n) => n.title === "Team skill changed").map((n) => n.body);
  return { ...x, board, path, tool, held, told };
}

test("a job set to No skill and back to the built-in gives the supervisor that skill again, also with a list of its own", async (t) => {
  const k = await team(t);
  for (const own of [false, true]) {
    chooseJob(k.board(), "decide-after-review", "");
    assert.equal(k.held("supervisor").includes(BUILT), false);
    // Giving any skill writes the supervisor's own list.
    if (own) await k.tool({ name: "bounces", text: md("bounces"), give: ["supervisor"] });
    chooseJob(k.board(), "decide-after-review", BUILT);
    assert.ok(k.held("supervisor").includes(BUILT), own ? "with its own list" : "by the job");
  }
});

test("the supervisor writes a new skill, and the user gets one line", async (t) => {
  const k = await team(t);
  const answer = await k.tool({ name: "bounces", text: md("bounces"), give: ["api"] });
  assert.equal(readFileSync(k.path("bounces"), "utf8"), md("bounces"));
  assert.deepEqual(k.told(), ["The supervisor wrote the new skill bounces and gave it to api."]);
  assert.match(answer, /\.team\/skills\/bounces\/SKILL\.md/);
  assert.match(changeLines(k.board())[0], /wrote the new skill bounces/);
  assert.equal(await k.tool({ name: "bounces", text: md("bounces") }), "Nothing changed.");
  assert.equal(k.told().length, 1);
});

test("a changed built-in or user-edited skill can be brought back", async (t) => {
  const k = await team(t);
  await k.tool({ name: BUILT, text: md(BUILT) });
  assert.equal(readFileSync(k.path(BUILT), "utf8"), md(BUILT));
  await k.tool({ name: BUILT, restore: true });
  assert.equal(readFileSync(k.path(BUILT), "utf8"), skillFile(BUILT));

  const mine = md(BUILT, "Mine.", "my own steps");
  writeFileSync(k.path(BUILT), mine);
  await k.tool({ name: BUILT, text: md(BUILT) });
  await k.tool({ name: BUILT, restore: true });
  assert.equal(readFileSync(k.path(BUILT), "utf8"), mine);
  assert.equal(k.told().length, 4);
  // The built-in text is always one step away, and going there can be taken back.
  restoreSkill(k.board(), BUILT, "user", "built-in");
  assert.equal(readFileSync(k.path(BUILT), "utf8"), skillFile(BUILT));
  restoreSkill(k.board(), BUILT, "user");
  assert.equal(readFileSync(k.path(BUILT), "utf8"), mine);
  await assert.rejects(k.tool({ name: "bounces", restore: true }), /no earlier version/);
});

test("the user's last version of a skill is kept, however often the supervisor changes it", async (t) => {
  const k = await team(t);
  editSkill(k.board(), "bounces", md("bounces", "Mine.", "my own steps"), "user");
  for (let i = 0; i < 12; i++) await k.tool({ name: "bounces", text: md("bounces", `v${i}`) });
  assert.equal(readFileSync(join(k.root, ".team/run/skill-history/bounces.user.md"), "utf8"), md("bounces", "Mine.", "my own steps"));
});

test("a user's text saved before it was kept aside is kept when another writes over it", async (t) => {
  const k = await team(t), aside = join(k.root, ".team/run/skill-history/bounces.user.md");
  editSkill(k.board(), "bounces", md("bounces", "First."), "user");
  editSkill(k.board(), "bounces", md("bounces", "Mine."), "user");
  rmSync(aside);
  await k.tool({ name: "bounces", text: md("bounces", "v1") });
  assert.equal(readFileSync(aside, "utf8"), md("bounces", "Mine."));
});

test("a copy of the user's text that cannot be kept is listed in the changes", async (t) => {
  const k = await team(t);
  mkdirSync(join(k.root, ".team/run/skill-history/bounces.user.md"), { recursive: true });
  editSkill(k.board(), "bounces", md("bounces", "Mine."), "user");
  assert.match(changeLines(k.board()).join("\n"), /no separate copy of the user's text of bounces/);
});

/** A skill of the user's own, where Copilot finds it for this project. */
function install(root: string, name: string) {
  mkdirSync(join(root, ".github/skills", name), { recursive: true });
  writeFileSync(join(root, ".github/skills", name, "SKILL.md"), md(name, "Mine."));
}

test("an edit of an installed skill never becomes a team copy of the same name, which Copilot would hide", async (t) => {
  const k = await team(t);
  install(k.root, "release-notes");
  const stamps = join(k.root, ".team/run/skills.json");
  writeFileSync(stamps, JSON.stringify({ ...JSON.parse(readFileSync(stamps, "utf8")), about: { "release-notes": "Mine." } }));
  const listed = listSkills(k.board());
  assert.equal(listed.about["release-notes"], "Mine.");
  assert.equal(jobOptions(listed, "").find((o) => o.id === "release-notes")!.detail, "Installed by you · Mine.");
  planGive(k.board(), "release-notes", ["api"], true).save();
  chooseJob(k.board(), "explore", "release-notes");
  const opened = openSkill(k.board(), "release-notes");
  assert.deepEqual(opened.copy, { name: "release-notes-team", there: false });

  const saved = editSkill(k.board(), "release-notes", md("release-notes", "Mine.", "new steps"), "user", opened.version);
  assert.equal(saved.name, "release-notes-team");
  assert.equal(existsSync(k.path("release-notes")), false);
  assert.equal(readFileSync(k.path("release-notes-team"), "utf8"), md("release-notes-team", "Mine.", "new steps"));
  assert.ok(k.held("api").includes("release-notes-team") && !k.held("api").includes("release-notes"));
  assert.match(skillLine(k.board(), "explore"), /\.team\/skills\/release-notes-team\/SKILL\.md/);
  assert.ok(existsSync(join(memberSkills(k.board(), "seat", "api"), "release-notes-team", "SKILL.md")));
  assert.equal(openSkill(k.board(), "release-notes").copy!.there, true);
  assert.throws(() => editSkill(k.board(), "release-notes", md("release-notes"), "user", ""), /its own copy of release-notes, called release-notes-team/);
});

test("team_skill with the name of an installed skill writes the team's copy and gives that", async (t) => {
  const k = await team(t);
  install(k.root, "bounces");
  install(k.root, "research"); // the name of a job, too
  const answer = await k.tool({ name: "bounces", text: md("bounces"), give: ["api"] });
  assert.equal(existsSync(k.path("bounces")), false);
  assert.equal(readFileSync(k.path("bounces-team"), "utf8"), md("bounces-team"));
  assert.deepEqual(k.told(), ["The supervisor wrote the new skill bounces-team, the team's copy of bounces and gave it to api."]);
  assert.match(answer, /\.team\/skills\/bounces-team\/SKILL\.md/);

  await k.tool({ name: "research", text: md("research", "Ours.") });
  assert.equal(existsSync(k.path("research")), false);
  assert.equal(readFileSync(k.path("research-team"), "utf8"), md("research-team", "Ours."));
  assert.equal(skillLine(k.board(), "research"), "");
});

/** An installed skill with a reference, a binary file and a script. */
function installFolder(root: string, name: string) {
  install(root, name);
  const dir = join(root, ".github/skills", name);
  mkdirSync(join(dir, "references"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "references/checklist.md"), "1. Check.\n");
  writeFileSync(join(dir, "references/icon.bin"), Buffer.from([0, 255, 13, 10, 128]));
  writeFileSync(join(dir, "scripts/run.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  symlinkSync("checklist.md", join(dir, "references/same.md"));
  return dir;
}
const tree = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()
  .map((p) => [p, statSync(join(dir, p)).isDirectory() ? "" : readFileSync(join(dir, p)).toString("base64"), statSync(join(dir, p)).mode & 0o111 ? "x" : ""]);

test("the team's copy of an installed skill has all its files, and the original stays", async (t) => {
  const k = await team(t);
  const dir = installFolder(k.root, "notes");
  const before = tree(dir);
  planGive(k.board(), "notes", ["api"], true).save();
  editSkill(k.board(), "notes", md("notes", "Mine.", "new steps"), "user", "");
  assert.deepEqual(tree(dir), before);
  for (const copy of [join(k.root, ".team/skills/notes-team"), join(memberSkills(k.board(), "seat", "api"), "notes-team")]) {
    assert.deepEqual(tree(copy).filter(([p]) => p !== "SKILL.md"), before.filter(([p]) => p !== "SKILL.md"));
    assert.equal(readFileSync(join(copy, "SKILL.md"), "utf8"), md("notes-team", "Mine.", "new steps"));
  }
});

test("a folder that cannot be copied whole is refused, and nothing is written", async (t) => {
  const k = await team(t);
  writeFileSync(join(k.root, "outside.md"), "private\n");
  const toml = readFileSync(join(k.root, ".team/team.toml"), "utf8");
  const cases: [string, RegExp, (dir: string) => void][] = [
    ["out", /references\/out\.md is a link to somewhere outside/, (dir) => symlinkSync(join(k.root, "outside.md"), join(dir, "references/out.md"))],
    ["dead", /leads nowhere/, (dir) => symlinkSync("gone.md", join(dir, "references/dead.md"))],
    ["loop", /goes in a circle/, (dir) => symlinkSync("../references", join(dir, "references/again"))],
    ["secret", /scripts\/key\.sh looks like it contains a secret/, (dir) => writeFileSync(join(dir, "scripts/key.sh"), `TOKEN=ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}\n`)],
  ];
  for (const [name, why, spoil] of cases) {
    spoil(installFolder(k.root, name));
    await assert.rejects(k.tool({ name, text: md(name), give: ["api"] }), why);
    assert.equal(existsSync(k.path(`${name}-team`)), false);
  }
  assert.equal(readFileSync(join(k.root, ".team/team.toml"), "utf8"), toml);
  assert.deepEqual(readdirSync(join(k.root, ".team/run")).filter((n) => n.startsWith("skill-copy-")), []);
});

test("a copy that fails halfway leaves no folder and the same team.toml", async (t) => {
  const k = await team(t);
  installFolder(k.root, "notes");
  planGive(k.board(), "notes", ["api"], true).save();
  const board = k.board(), toml = readFileSync(join(k.root, ".team/team.toml"), "utf8");
  chmodSync(join(k.root, ".team"), 0o555); // team.toml cannot be replaced, after the copy is in place
  try { assert.throws(() => editSkill(board, "notes", md("notes"), "user", ""), /EACCES|EPERM/); }
  finally { chmodSync(join(k.root, ".team"), 0o755); }
  assert.equal(existsSync(join(k.root, ".team/skills/notes-team")), false);
  assert.equal(readFileSync(join(k.root, ".team/team.toml"), "utf8"), toml);
});

test("a skill installed only through the provider's settings gets a copy under another name, from the view and from team_skill", async (t) => {
  const k = await team(t);
  const provided = join(k.root, "provided");
  for (const name of ["mail", "post"]) {
    mkdirSync(join(provided, name), { recursive: true });
    writeFileSync(join(provided, name, "SKILL.md"), md(name, "Mine."));
  }
  mkdirSync(process.env.PASEO_HOME!, { recursive: true });
  writeFileSync(join(process.env.PASEO_HOME!, "config.json"), JSON.stringify({ agents: { providers: { copilot: { env: { COPILOT_SKILLS_DIRS: provided } } } } }));
  planGive(k.board(), "mail", ["api"], true).save();
  planGive(k.board(), "post", ["api"], true).save();
  assert.equal(editSkill(k.board(), "mail", md("mail", "Ours."), "user", "").name, "mail-team");
  await k.tool({ name: "post", text: md("post", "Ours.") });
  const request = { env: {} };
  const dirs = skillsEnv(k.board(), { role: "seat", seat: "api" }, request, provided).COPILOT_SKILLS_DIRS.split(",");
  const names = dirs.flatMap((d) => readdirSync(d));
  assert.deepEqual(names.filter((n) => /^(mail|post)/.test(n)).sort(), ["mail", "mail-team", "post", "post-team"]);
});

test("team_skill with give commits the copy and the give together, or neither", async (t) => {
  const k = await team(t);
  installFolder(k.root, "notes");
  const file = join(k.root, ".team/team.toml"), toml = readFileSync(file, "utf8");
  chmodSync(join(k.root, ".team"), 0o555);
  try { await assert.rejects(k.tool({ name: "notes", text: md("notes"), give: ["api"] }), /EACCES|EPERM/); }
  finally { chmodSync(join(k.root, ".team"), 0o755); }
  assert.equal(existsSync(join(k.root, ".team/skills/notes-team")), false);
  assert.equal(readFileSync(file, "utf8"), toml);
  assert.match(await k.tool({ name: "notes", text: md("notes"), give: ["api"] }), /gave it to api/);
  assert.ok(k.held("api").includes("notes-team") && !k.held("web").includes("notes-team"));
});

test("news that cannot be recorded does not refuse a saved change", async (t) => {
  const k = await team(t);
  install(k.root, "notes");
  planGive(k.board(), "notes", ["api"], true).save();
  mkdirSync(join(k.root, ".team/run"), { recursive: true });
  rmSync(join(k.root, ".team/run/skill-news.json"), { force: true });
  mkdirSync(join(k.root, ".team/run/skill-news.json"));
  assert.equal(editSkill(k.board(), "notes", md("notes"), "user", "").name, "notes-team");
  assert.ok(k.held("api").includes("notes-team"));
});

test("only the folders the team's members load from count, with what a member was started with", async (t) => {
  const k = await team(t);
  const put = (folder: string, name: string, description: string) => {
    mkdirSync(join(k.root, folder, name), { recursive: true });
    writeFileSync(join(k.root, folder, name, "SKILL.md"), md(name, description));
  };
  put("elsewhere", "mail", "Another provider's.");
  put("ours", "mail", "Ours.");
  put("started", "post", "Given at the start.");
  mkdirSync(process.env.PASEO_HOME!, { recursive: true });
  const env = (dir: string) => ({ env: { COPILOT_SKILLS_DIRS: join(k.root, dir) } });
  writeFileSync(join(process.env.PASEO_HOME!, "config.json"), JSON.stringify({ agents: { providers: { other: env("elsewhere"), copilot: env("ours") } } }));
  assert.equal(openSkill(k.board(), "mail").text, md("mail", "Ours."));
  skillsEnv(k.board(), { role: "seat", seat: "api" }, { env: { COPILOT_SKILLS_DIRS: join(k.root, "started") } });
  assert.equal(editSkill(k.board(), "post", md("post"), "user", "").name, "post-team");

  put("started", "mail", "A different one.");
  assert.throws(() => editSkill(k.board(), "mail", md("mail"), "user", ""), /different installed skills called mail/);
  assert.equal(existsSync(k.path("mail")), false);
  assert.equal(existsSync(k.path("mail-team")), false);
});

test("a name in an indented header or written over several lines is replaced", async (t) => {
  const k = await team(t);
  for (const [name, head] of [["mail", '  "name": mail\n  description: "Ours."'], ["post", '"name": >-\n  post\ndescription: "Ours."'], ["logs", 'description: "Ours."\nname: |-\n  logs']]) {
    install(k.root, name);
    editSkill(k.board(), name, `---\n${head}\n---\nx\n`, "user", "");
    const saved = readFileSync(k.path(`${name}-team`), "utf8");
    assert.match(saved, new RegExp(`^\\s*name: ${name}-team$`, "m"));
    assert.match(saved, /description: "Ours\."\n/);
    assert.doesNotMatch(saved, new RegExp(`^\\s+${name}$`, "m"));
  }
});

test("a quoted name key is changed, not added a second time", async (t) => {
  const k = await team(t);
  for (const [name, q] of [["mail", '"'], ["post", "'"]]) {
    install(k.root, name);
    const original = readFileSync(join(k.root, ".github/skills", name, "SKILL.md"), "utf8");
    editSkill(k.board(), name, `---\n${q}name${q}: ${name}\ndescription: "Ours."\n---\nx\n`, "user", "");
    assert.equal(readFileSync(k.path(`${name}-team`), "utf8"), `---\nname: ${name}-team\ndescription: "Ours."\n---\nx\n`);
    assert.equal(readFileSync(join(k.root, ".github/skills", name, "SKILL.md"), "utf8"), original);
  }
});

test("a refused save, give, restore and job choice show only the reason", async (t) => {
  const k = await team(t);
  const wrapped = (run: () => unknown) => {
    try { run(); } catch (e) { return new Error(`Request failed: ${(e as Error).message} requestType=plugin.rpc.invoke.request code=handler_error`); }
    throw new Error("was not refused");
  };
  for (const run of [
    () => editSkill(k.board(), "bad", "---\nname: bad\ndescription: a: b\n---\nx\n", "user", ""),
    () => planGive(k.board(), "unblock", ["nobody"], true),
    () => restoreSkill(k.board(), "unblock", "user"),
    () => chooseJob(k.board(), "no-such-job", "unblock"),
  ]) {
    const error = wrapped(run);
    for (const shown of [errorText(error), notSaved(error)]) assert.doesNotMatch(shown, /Request failed|requestType|code=|Not saved: Not /);
  }
});

test("skill problems are one short line on the team page, and other problems are shown in full", async (t) => {
  const k = await team(t);
  for (const name of ["one", "two", "three"]) writeSkill(k.board(), name, md(name), "user");
  for (const name of ["one", "two", "three"]) writeFileSync(k.path(name), "no header\n");
  const roster = (await readRoster(k.paseo, "w1", k.approvals, k.compactor, k.watch))!;
  assert.deepEqual([roster.problems, roster.skillProblems], [[], 3]);
  assert.deepEqual(teamProblems(roster), { files: "", skills: "3 problems with the team's skills" });
  assert.deepEqual(teamProblems({ problems: ["board.json: broken", "seat x has no folder"] }), { files: "Team files need attention: board.json: broken; seat x has no folder", skills: "" });
});

test("a text Copilot would drop is refused with the reason, and nothing is written", async (t) => {
  const k = await team(t);
  const toml = readFileSync(join(k.root, ".team/team.toml"), "utf8");
  for (const [text, why] of [
    ["---\nname: bad\ndescription: Use when: stuck\n---\nx\n", /Copilot would drop it/],
    ["no header\n", /Copilot would drop it/],
    [md("bad", "d".repeat(1025)), /longer than 1024/],
    [md("other"), /names it "other"/],
    ['---\ndescription: "d"\nallowed-tools: shell\n---\nx\n', /without approval/],
  ] as const) await assert.rejects(k.tool({ name: "bad", text, give: ["api"] }), why);
  await assert.rejects(k.tool({ name: "../escape", text: md("x") }), /small letters/);
  await assert.rejects(k.tool({ name: "bounces", give: ["api"] }), /no skill bounces/);
  await assert.rejects(k.tool({ name: "bounces", text: md("bounces"), give: ["nobody"] }), /no member nobody/);
  assert.equal(existsSync(k.path("bad")), false);
  assert.equal(existsSync(k.path("bounces")), false);
  assert.equal(readFileSync(join(k.root, ".team/team.toml"), "utf8"), toml);
  assert.equal(k.told().length, 0);
  await assert.rejects(k.tool({ name: "bad", text: md("bad") }, "api"));
  assert.equal(existsSync(k.path("bad")), false);
});

test("a skill is given to one member and to the supervisor, and the other lists stay", async (t) => {
  const k = await team(t);
  await k.tool({ name: "bounces", text: md("bounces") });
  const who = ["supervisor", "api", "web"];
  const before = who.map(k.held);
  await k.tool({ name: "bounces", give: ["api"] });
  await k.tool({ name: "bounces", give: ["supervisor"] });
  assert.deepEqual(who.map(k.held), before.map((had, i) => (who[i] === "web" ? had : [...had, "bounces"].sort())));
  assert.equal(k.told().length, 3);
});

test("giving a skill and choosing one for a job leave the rest of team.toml as it was", async (t) => {
  const k = await team(t);
  const file = join(k.root, ".team/team.toml");
  appendFileSync(file, '\n# our own note\n[extra]\nkept = "yes" # why\n');
  const before = readFileSync(file, "utf8");
  await k.tool({ name: "bounces", text: md("bounces"), give: ["api"] });
  chooseJob(k.board(), "unblock", "bounces");
  const after = readFileSync(file, "utf8");
  let at = -1;
  for (const l of before.split("\n").filter(Boolean)) assert.ok((at = after.indexOf(l, at + 1)) >= 0, l);
  assert.match(after, /^unblock = "bounces"$/m);
  chooseJob(k.board(), "unblock", "");
  assert.match(readFileSync(file, "utf8"), /^unblock = ""$/m);
});

test("a broken replacement skill is reported and the first one is named", async (t) => {
  const k = await team(t);
  appendFileSync(join(k.root, ".team/team.toml"), `\n[skills]\n${BUILT} = "mine"\n`);
  writeSkill(k.board(), "mine", md("mine"), "user");
  assert.match(skillLine(k.board(), BUILT), /^Skill mine:/);
  assert.equal(skillProblems(k.board()).some((p) => p.includes("mine")), false);
  writeFileSync(k.path("mine"), "---\nname: mine\ndescription: Use when: stuck\n---\n");
  assert.equal(skillLine(k.board(), BUILT), `Skill ${BUILT}: read .team/skills/${BUILT}/SKILL.md and follow it.`);
  assert.match(skillProblems(k.board()).join("\n"), /mine[^\n]*would not load[^\n]*decide-after-review is used/);
});

test("the Team view lists, adds and edits skills, and does not overwrite a change it has not seen", async (t) => {
  const k = await team(t);
  const one = (name: string) => listSkills(k.board()).skills.find((s) => s.name === name)!;
  assert.equal(one(BUILT).kind, "built-in");
  assert.deepEqual(one(BUILT).jobs, [BUILT]);
  writeSkill(k.board(), "bounces", md("bounces"), "user", "");
  assert.deepEqual([one("bounces").kind, one("bounces").members, one("bounces").description], ["own", [], "Use when the mail bounces."]);
  const read = openSkill(k.board(), BUILT);
  writeFileSync(k.path(BUILT), md(BUILT, "Edited by hand."));
  assert.throws(() => writeSkill(k.board(), BUILT, md(BUILT), "user", read.version), /changed since you read it/);
  assert.throws(() => restoreSkill(k.board(), BUILT, "user", "built-in", read.version), /changed since you read it/);
  writeSkill(k.board(), BUILT, md(BUILT), "user", openSkill(k.board(), BUILT).version);
  assert.equal(one(BUILT).kind, "changed");
  assert.equal(openSkill(k.board(), BUILT).history[0].text, md(BUILT, "Edited by hand."));
  writeFileSync(k.path(BUILT), "broken");
  assert.ok(one(BUILT).problem);
});

test("a skill taken away before the next assignment is not announced", async (t) => {
  const k = await team(t);
  const assign = (ask: string) => k.call(k.seat("supervisor"), "assign", { seat: "api", summary: ask, ask });
  await assign("Look");
  await k.tool({ name: "bounces", text: md("bounces"), give: ["api"] });
  planGive(k.board(), "bounces", ["api"], false).save();
  await assign("Fix");
  assert.doesNotMatch(k.sent.at(-1)!.text, /bounces/);
});

test("a skill Copilot would drop for its long description or another name is shown, told and replaced", async (t) => {
  const k = await team(t);
  appendFileSync(join(k.root, ".team/team.toml"), `\n[skills]\n${BUILT} = "mine"\n`);
  writeSkill(k.board(), "mine", md("mine"), "user");
  for (const [text, why] of [[md("mine", "x".repeat(1025)), /longer than 1024/], [md("other"), /names it "other", not mine/]] as const) {
    writeFileSync(k.path("mine"), text);
    assert.match(listSkills(k.board()).skills.find((s) => s.name === "mine")!.problem, why);
    assert.match(skillProblems(k.board()).join("\n"), why);
    assert.equal(skillLine(k.board(), BUILT), `Skill ${BUILT}: read .team/skills/${BUILT}/SKILL.md and follow it.`);
  }
});

test("a running member learns of a new skill with its next assignment, without a reload", async (t) => {
  const k = await team(t);
  const assign = (seat: string, ask: string) => k.call(k.seat("supervisor"), "assign", { seat, summary: ask, ask });
  await assign("api", "Look");
  await assign("web", "Draw");
  await k.tool({ name: "bounces", text: md("bounces"), give: ["api"] });
  await assign("api", "Fix");
  assert.match(k.sent.at(-1)!.text, /\.team\/skills\/bounces\/SKILL\.md/);
  await assign("web", "Page");
  assert.doesNotMatch(k.sent.at(-1)!.text, /bounces/);
});
