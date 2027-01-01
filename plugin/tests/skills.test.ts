// Team skills and the user's rules: what is installed, who gets which, and that each moment names its skill.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Board } from "../server/core/board.ts";
import { roleOf } from "../server/instructions.ts";
import { reflogEnv } from "../server/git.ts";
import { chooseJob } from "../server/skill-edit.ts";
import { headerFault, installSkills, skillBudget, skillLine, skillProblems, skillsEnv, skillsOf } from "../server/skills.ts";
import { skillFile, SKILLS } from "../server/skill-texts.ts";
import { createTeam, openTeam } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { write } from "./core/helpers/teamkit.ts";
import { adopt, setUp, settle, TEAMS } from "./paseo.ts";

const line = (name: string) => `Skill ${name}: read .team/skills/${name}/SKILL.md and follow it.`;
const names = (dir: string) => readdirSync(dir).sort();
const skill = (root: string, name: string) => join(root, ".team/skills", name, "SKILL.md");
const BUILT_IN = "decide-after-review";
const BUILT_IN_SKILLS = [BUILT_IN, "act-on-signals", "staff-team", "operate-live", "clone-member", "agree-on-goal", "check-finished", "plan-with-user", "talk-with-customers"];
/** What the supervisor of an ordinary team is given: all but those of a kind of member. */
const SUPERVISORS = BUILT_IN_SKILLS.filter((n) => !["operate-live", "plan-with-user", "talk-with-customers"].includes(n));
const own = (name: string) => `---\nname: ${name}\ndescription: d\n---\nOurs.\n`;
const give = (root: string, ...skills: string[]) => { for (const name of skills) write(skill(root, name), own(name)); };
/** Waited before a file is edited by hand: on Linux a file's time lags the clock by up to a millisecond, and an edit right after a message would be dated before it. */
const later = () => new Promise((r) => setTimeout(r, 20));

let n = 0;
const git = (root: string, member: string | null, ...args: string[]) =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, GIT_REFLOG_ACTION: undefined, ...(member ? reflogEnv(member) : {}) } });
const commit = (root: string, member: string, path: string) => { write(join(root, path), `${n++}`); git(root, member, "add", path); git(root, member, "commit", "-q", "-m", `change ${path} ${n}`); };

async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s", seats: ["api", "web"].map((s) => ({ name: s, owns: [`${s}/**`], model: "copilot/m" })) });
  git(x.root, null, "add", "api"); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  const last = (who: string) => x.sent.filter((s) => s.to === who).at(-1)!.text;
  const report = (who: string, id: string, more: { must_fix?: string } & Record<string, unknown> = {}) => x.call(x.seat(who), "report", { assignment: id, status: "done", result: "ok", nothing_learned: "routine", ...more,
    ...(more.must_fix && more.must_fix !== "none" ? { must_fix: [{ point: more.must_fix, shown: "seen" }] } : {}) });
  return { ...x, sup, board, last, report };
}

const print = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

test("closing the last open assignment points the supervisor to check-finished, which the team can change or turn off", async (t) => {
  const k = await team(t);
  const close = (id: string) => k.call(k.sup, "close", { assignment: id, outcome: "done", note: "ok" });
  for (const id of ["A-001", "A-002"]) await k.call(k.sup, "assign", { seat: "api", summary: id, ask: "a" });
  await k.report("api", "A-001");
  assert.doesNotMatch(await close("A-001"), /check-finished/);
  await k.report("api", "A-002");
  assert.match(await close("A-002"), /If this finishes a big goal, check it first\. Skill check-finished: read \.team\/skills\/check-finished\/SKILL\.md and follow it\./);
  // The user's own words stay through an update, and are what the line points to.
  write(skill(k.root, "check-finished"), own("check-finished"));
  installSkills(k.board());
  assert.equal(readFileSync(skill(k.root, "check-finished"), "utf8"), own("check-finished"));
  chooseJob(k.board(), "check-finished", "");
  await k.call(k.sup, "assign", { seat: "api", summary: "C", ask: "c" });
  await k.report("api", "A-003");
  assert.doesNotMatch(await close("A-003"), /check-finished/);
});

test("a new team has only the supervisor's skills, and Capsule renews or removes only what nobody changed", async (t) => {
  const k = await team(t);
  assert.deepEqual(Object.keys(SKILLS), BUILT_IN_SKILLS);
  assert.deepEqual(names(join(k.root, ".team/skills")), BUILT_IN_SKILLS.toSorted());
  const read = (name: string) => readFileSync(skill(k.root, name), "utf8");
  assert.equal(read(BUILT_IN), skillFile(BUILT_IN));

  rmSync(skill(k.root, BUILT_IN));
  installSkills(k.board());
  assert.equal(read(BUILT_IN), skillFile(BUILT_IN));
  // Other texts that Capsule wrote: the recorded fingerprint matches the file.
  const state = join(k.root, ".team/run/skills.json"), record = JSON.parse(readFileSync(state, "utf8"));
  for (const name of [BUILT_IN, "research", "unblock", "explore"]) { write(skill(k.root, name), "older text"); record.wrote[name] = print("older text"); }
  write(skill(k.root, "unblock"), "mine");
  write(join(k.root, ".team/skills/explore/notes.md"), "x");
  write(state, JSON.stringify(record));
  installSkills(k.board());
  assert.equal(read(BUILT_IN), skillFile(BUILT_IN));
  assert.equal(existsSync(join(k.root, ".team/skills/research")), false);
  assert.equal(read("unblock"), "mine");
  assert.equal(read("explore"), "older text");
  write(state, "not json");
  installSkills(k.board());
  assert.equal(read("unblock"), "mine");
});

test("while the jobs are empty, no message, role or member's folder speaks of a skill", async (t) => {
  const k = await team(t);
  const silent = (text: string) => assert.doesNotMatch(text.replace(/Skill (decide-after-review|act-on-signals|staff-team|clone-member|agree-on-goal|check-finished): [^\n]*/g, ""), /skill/i);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a" });
  await k.report("api", "A-001", { status: "blocked" });
  await k.call(k.sup, "assign", { seat: "api", summary: "Code", ask: "c", review: "web" });
  commit(k.root, "api", "api/login.ts");
  await k.report("api", "A-002");
  await k.report("web", "A-003", { must_fix: "The login takes any password" });
  commit(k.root, "api", "api/login.ts");
  await k.report("api", "A-002");
  await k.report("web", "A-004", { must_fix: "The login still takes any password" });
  assert.match(k.last("supervisor"), /or cancel\. Skill decide-after-review: /);
  silent(await k.call(k.sup, "close", { assignment: "A-002", outcome: "done", note: "ok", settle: ["F1: backlog, after the launch", "F2: backlog, with F1"] }));
  await k.call(k.sup, "assign", { seat: "api", type: "review", summary: "Own", ask: "r", skills: ["research"] });
  for (const sent of k.sent) silent(sent.text);
  for (const seat of ["supervisor", "api"]) silent(roleOf(k.board(), { root: k.root, role: seat === "api" ? "seat" : "supervisor", seat })!);
  skillsEnv(k.board(), { role: "seat", seat: "api" }, { env: {} });
  assert.deepEqual(names(join(k.root, ".team/run/skills/api")), []);
});


test("a member's environment gets its skills folder and keeps the folders that were set", async (t) => {
  const k = await team(t);
  const me = { role: "seat", seat: "api" } as const, folder = join(k.root, ".team/run/skills/api");
  const env = (request: { env: Record<string, string>; purpose?: string }, provider?: string) => skillsEnv(k.board(), me, request, provider).COPILOT_SKILLS_DIRS.split(",");
  assert.deepEqual(env({ env: { COPILOT_SKILLS_DIRS: "/a,/b" } }, "/p"), ["/p", "/a", "/b", folder]);
  const had = process.env.COPILOT_SKILLS_DIRS;
  t.after(() => { if (had === undefined) delete process.env.COPILOT_SKILLS_DIRS; else process.env.COPILOT_SKILLS_DIRS = had; });
  process.env.COPILOT_SKILLS_DIRS = "/own";
  assert.deepEqual(env({ env: {} }), ["/own", folder]);
  // Loading only the history of a member writes nothing.
  rmSync(folder, { recursive: true });
  env({ env: {}, purpose: "history" });
  assert.equal(existsSync(folder), false);
});

test("a Copilot member gets more room for skill descriptions; a value of the user's stays, and Claude and Codex members get none", async (t) => {
  await team(t);
  const had = process.env.SKILL_CHAR_BUDGET;
  t.after(() => { if (had === undefined) delete process.env.SKILL_CHAR_BUDGET; else process.env.SKILL_CHAR_BUDGET = had; });
  delete process.env.SKILL_CHAR_BUDGET;
  assert.deepEqual(skillBudget({ provider: "copilot", env: {} }), { SKILL_CHAR_BUDGET: "30000" });
  for (const provider of ["claude", "codex"]) assert.deepEqual(skillBudget({ provider, env: {} }), {}, provider);
  assert.deepEqual(skillBudget({ provider: "copilot", env: { SKILL_CHAR_BUDGET: "9000" } }), {});
  write(join(process.env.PASEO_HOME!, "config.json"), JSON.stringify({ agents: { providers: { copilot: { env: { SKILL_CHAR_BUDGET: "20000" } } } } }));
  assert.deepEqual(skillBudget({ provider: "copilot", env: {} }), {});
  write(join(process.env.PASEO_HOME!, "config.json"), "{}");
  process.env.SKILL_CHAR_BUDGET = "12000";
  assert.deepEqual(skillBudget({ provider: "copilot", env: {} }), {});
});

test("skills = [...] says who has which; a missing or broken file stops nobody and is told once", async (t) => {
  const k = await team(t);
  const toml = join(k.root, ".team/team.toml");
  write(toml, `${readFileSync(toml, "utf8").replace('name = "api"', 'name = "api"\nskills = ["explore", "gone"]')}\n[supervisor]\nskills = ["unblock"]\n`);
  write(skill(k.root, "unblock"), "---\nname: unblock\ndescription: Use when: stuck\n---\nx\n");
  give(k.root, "explore");
  write(join(k.root, ".team/skills/mine/notes.md"), "x");
  const problems = skillProblems(k.board());
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(problems.join("\n"), /mine would not load[^]*unblock would not load: its header is not valid YAML[^]*needs quotes[^]*api the skill gone/);
  skillsEnv(k.board(), { role: "seat", seat: "api" }, { env: {} });
  assert.deepEqual(names(join(k.root, ".team/run/skills/api")), ["explore"]);
  skillsEnv(k.board(), { role: "supervisor", seat: "supervisor" }, { env: {} });
  assert.deepEqual(names(join(k.root, ".team/run/skills/supervisor")), ["unblock"]);

  const told = await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a" });
  assert.match(told, /Skill problems \(tell the user\):\n- /);
  assert.match(told, /The skill unblock would not load/);
  assert.doesNotMatch(await k.call(k.sup, "assign", { seat: "web", summary: "B", ask: "b" }), /Skill problems/);
  assert.match(readFileSync(skill(k.root, "unblock"), "utf8"), /Use when: stuck/, "a changed file stays");
});

test("each moment names its skill and file", async (t) => {
  const k = await team(t);
  const has = (text: string, name: string) => assert.ok(text.includes(line(name)), `no ${name} in:\n${text}`);
  give(k.root, "split-work", "report-to-user", "unblock", "research", "explore", "safe-change", "review");
  // Splitting work and reporting to the user: the supervisor's instructions.
  const role = roleOf(k.board(), { root: k.root, role: "supervisor", seat: "supervisor" })!;
  has(role, "split-work");
  has(role, "report-to-user");

  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a", skills: ["safe-change", "research", "explore"] });
  for (const name of ["safe-change", "research", "explore"]) has(k.last("api"), name);
  await k.report("api", "A-001", { status: "blocked" });
  has(k.last("supervisor"), "unblock");

  await k.call(k.sup, "assign", { seat: "api", summary: "Code", ask: "c", review: "web" });
  commit(k.root, "api", "api/login.ts");
  await k.report("api", "A-002");
  has(k.last("web"), "review");
  await k.report("web", "A-003", { must_fix: "The login takes any password" });
  commit(k.root, "api", "api/login.ts");
  await k.report("api", "A-002");
  await k.report("web", "A-004", { must_fix: "The login still takes any password" });
  has(k.last("supervisor"), "decide-after-review");
  const closed = await k.call(k.sup, "close", { assignment: "A-002", outcome: "done", note: "ok", settle: ["F1: backlog, after the launch", "F2: backlog, with F1"] });
  assert.match(closed, /2 on the backlog\. Leave each, or remember its id with done_by or drop\./);
  assert.match(closed, /- SX-OPQ-\d+ A-002-F1 /);
  has(closed, "split-work");

  // A team file can name one skill for each kind of review.
  give(k.root, "review-code", "review-document");
  await k.call(k.sup, "assign", { seat: "api", summary: "Text", ask: "t", review: "web" });
  commit(k.root, "api", "api/guide.md");
  await k.report("api", "A-005");
  has(k.last("web"), "review-document");
  assert.ok(!k.last("web").includes("review-code"));

  // Without a commit Capsule cannot tell what there is to review.
  await k.call(k.sup, "assign", { seat: "api", summary: "Plan", ask: "p", review: "web" });
  await k.report("api", "A-007");
  has(k.last("web"), "review-code");
  has(k.last("web"), "review-document");
});

test("a seat that stopped without a report, and a stalled review, name unblock", async (t) => {
  const k = await team(t);
  give(k.root, "unblock");
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a" });
  const api = k.seat("api"), end = async () => { k.watch.turnStarted(api.id, api.metadata[IDENTITY]); k.watch.turnEnded(api.id, api.metadata[IDENTITY], false); await settle(); };
  await end();
  await end();
  assert.match(k.last("supervisor"), /stopped again without one/);
  assert.ok(k.last("supervisor").includes(line("unblock")));

  await k.call(k.sup, "assign", { seat: "web", summary: "B", ask: "b", review: "api" });
  commit(k.root, "web", "web/b.ts");
  await k.report("web", "A-002");
  const file = join(k.root, ".team/run/gates.json"), state = JSON.parse(readFileSync(file, "utf8"));
  state.gates["A-002"].at = Date.now() - 31 * 60_000;
  write(file, JSON.stringify(state));
  k.watch.add(k.root);
  k.watch.turnStarted(api.id, api.metadata[IDENTITY]);
  await k.watch.look();
  assert.match(k.last("supervisor"), /A-002 has waited/);
  assert.ok(k.last("supervisor").includes(line("unblock")));
});

test("a header Copilot could not read is a problem; a valid one over several lines is not", () => {
  const skill = (header: string) => headerFault(`---\n${header}\n---\nx\n`);
  for (const bad of ["description: [unterminated", 'description: "open', "description: a: b", "description:", "description: [a]", "name: x", "description: d\ndescription: e"]) assert.ok(skill(bad), bad);
  for (const good of ["description: d", "name: x\ndescription: >\n  Use when: stuck\n  or slow.", 'description: "Use when: stuck"', "description:\n  over\n  two lines", "description: d\ntools: [a, b]"]) assert.equal(skill(good), undefined, good);
});

test("[skills] replaces a job's skill; if Capsule cannot find it, the first one is named as well", async (t) => {
  const k = await team(t);
  appendFileSync(join(k.root, ".team/team.toml"), '\n[skills]\nsplit-work = "my-split"\nunblock = "my-unblock"\ndecide-after-review = "my-decide"\n');
  assert.equal(skillLine(k.board(), "decide-after-review"), "Skill my-decide: use your skill my-decide, or if you do not have it read .team/skills/decide-after-review/SKILL.md, and follow it.");
  assert.equal(skillLine(k.board(), "split-work"), "Skill my-split: use your skill my-split, if you have it, and follow it.");
  assert.match(skillLine(k.board(), "unblock"), /or if you do not have it read \.team\/skills\/act-on-signals\/SKILL\.md/);
  assert.match(skillProblems(k.board()).join("\n"), /my-unblock for unblock, and Capsule finds no such skill/);
  write(join(k.root, ".github/skills/my-unblock/SKILL.md"), "---\nname: my-unblock\ndescription: d\n---\n");
  assert.equal(skillLine(k.board(), "unblock"), `Skill my-unblock: read ${join(k.root, ".github/skills/my-unblock/SKILL.md")} and follow it.`);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a" });
  await k.report("api", "A-001", { status: "blocked" });
  assert.match(k.last("supervisor"), /Skill my-unblock: read /);
});

test("the skill chosen for changing the team stays, and is what the supervisor is told to read", async (t) => {
  const k = await team(t);
  const role = () => roleOf(k.board(), { root: k.root, role: "supervisor", seat: "supervisor" })!;
  assert.ok(role().includes(`work fits no member: ${line("staff-team")}`));
  give(k.root, "mine");
  chooseJob(k.board(), "staff-team", "mine");
  installSkills(k.board());
  assert.ok(role().includes(`work fits no member: ${line("mine")}`));
  assert.equal(readFileSync(skill(k.root, "mine"), "utf8"), own("mine"));
});

test("a rule needs the user's own words and then stands in front of every member, word for word", async (t) => {
  const k = await team(t);
  k.written.push("Never email customers.\nAsk me first about prices. Thanks");
  const rule = (words: string, more: object = {}) => k.call(k.sup, "rule", { words, ...more });
  await assert.rejects(rule("Never call customers."), /Not saved/);
  await assert.rejects(rule("email customers"), /Not saved/, "a part of a sentence can turn its meaning");
  await rule("Never email customers.");
  await rule("Ask me first about prices.");
  const roles = () => ["supervisor", "api", "web"].map((seat) => roleOf(new Board(k.root), { root: k.root, role: seat === "supervisor" ? "supervisor" : "seat", seat })!);
  // A new Board reads the files again, as after a restart; compaction and new instructions send this role.
  for (const role of roles()) assert.match(role, /\n- Never email customers\.\n- Ask me first about prices\.\n/);
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a" });
  assert.match(k.last("api"), /Never email customers\./);
  // No call removes a rule: an old goal or an acknowledgement could not stand for the user's wish.
  await rule("Ship it", { drop: 1 });
  assert.match(roles()[0], /\n- Never email customers\.\n- Ask me first about prices\.\n- Ship it\n/);
});

test("a rule the user says again wins again; saving an old sentence again does not", async (t) => {
  const k = await team(t);
  const ask = "Always ask before changing prices.", free = "No approval is needed to change prices.";
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  const role = () => roleOf(new Board(k.root), { root: k.root, role: "seat", seat: "api" })!;
  const order = (a: string, b: string) => assert.ok(role().includes(`\n- ${a}\n- ${b}\n`), role());
  await k.say(ask);
  await rule(ask);
  await k.say(free);
  await rule(free);
  await rule(ask);
  order(ask, free);
  await k.say(ask);
  await rule(ask);
  order(free, ask);
  await rule(free);
  order(free, ask);
  // A rule added by hand has no message: only what the user has just said goes above it.
  await later();
  appendFileSync(join(k.root, ".team/rules.md"), "- Prices are in euros.\n");
  await k.say("Thanks.");
  await rule(ask);
  order(ask, "Prices are in euros.");
  await k.say(ask);
  await rule(ask);
  order("Prices are in euros.", ask);
});

test("saving a rule keeps every line the user wrote in rules.md, and members get them all", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md");
  const hand = ["# Our rules", "We write for beginners. Avoid jargon.", "* Never touch the archive.", "1. Ask before you delete a photo.", "## Money", "Never quote a price.", "- Send the drafts to the printer", "only after I have said yes."];
  write(path, `${hand.slice(0, 2).join("\n\n")}\n\n${hand.slice(2).join("\n")}\n`);
  const rule = (words: string) => k.call(k.sup, "rule", { words }), a = "Answer in German.", b = "Use British spelling.";
  for (const words of [a, b, a]) { await k.say(words); await rule(words); }
  const file = readFileSync(path, "utf8"), role = roleOf(new Board(k.root), { root: k.root, role: "seat", seat: "api" })!;
  for (const line of hand) for (const text of [file, role]) assert.ok(text.split("\n").includes(line), `${line}\n---\n${text}`);
  assert.ok(file.endsWith(`- ${b}\n- ${a}\n`), file);
  // A rule with indented further lines moves whole.
  write(path, "- Send the drafts to the printer\n  only after I have said yes.\n- Use British spelling.\n");
  await k.say("Send the drafts to the printer\nonly after I have said yes.");
  await rule("Send the drafts to the printer\nonly after I have said yes.");
  assert.equal(readFileSync(path, "utf8"), "- Use British spelling.\n- Send the drafts to the printer\n  only after I have said yes.\n");
});

test("a save leaves the rest of rules.md byte for byte", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md");
  const rule = async (words: string) => { await k.say(words); await k.call(k.sup, "rule", { words }); };
  const hand = "\uFEFF- Answer in German.\r\n\r\nOur notes:  \r\nsecond line  \r\n\r\n";
  write(path, hand);
  await rule("Use British spelling.");
  // The user's notes may turn around what follows them, so the rule goes under Capsule's heading.
  const saved = `${hand}# Rules the user told the supervisor\r\n\r\n- Use British spelling.\r\n`;
  assert.equal(readFileSync(path, "utf8"), saved);
  await rule("Answer in German.");
  // The user's notes stand in the way of the move.
  assert.equal(readFileSync(path, "utf8"), saved);
});

test("a rule said again stays above a line of another kind written by hand, and the answer says why", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md"), words = "Answer in German.";
  const rule = () => k.call(k.sup, "rule", { words });
  await k.say(words);
  await later();
  write(path, "- Answer in German.\n* Answer in English.\n");
  await k.say("Thanks.");
  assert.match(await rule(), /order was left/);
  assert.equal(readFileSync(path, "utf8"), "- Answer in German.\n* Answer in English.\n");
  await k.say(words);
  await k.say("Thanks.");
  assert.match(await rule(), /was not moved/);
  assert.equal(readFileSync(path, "utf8"), "- Answer in German.\n* Answer in English.\n");
});

test("a repeated rule moves only past blank lines and plain rules, and else the answer says it stayed", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md"), words = "Email customers weekly.";
  const rule = async () => { await k.say(words); return k.call(k.sup, "rule", { words }); };
  for (const hand of [
    `- ${words}\n\n## Do not\n\n- Quote prices.\n`,
    `## Do\n- ${words}\n- Ship on Mondays.\n## Do not\n- Quote prices.\n## Maybe\n- Call them.\n`,
    `- ${words}\n\nDo not\n------\n- Quote prices.\n`,
    `- ${words}\n\nDo not:\n- Quote prices.\n`,
    `- ${words}\n\n**Do not:**\n\n* Quote prices.\n`,
    `- ${words}\n- Quote prices.\n\nNever:\n`,
    `- ${words}\r\n\r\n## Do not\r\n- Quote prices.`,
    `## Do\n- ${words}\n<h2>Do not</h2>\n- Quote prices.\n`,
    `- ${words}\n\n<H3 align="left">\nDo not\n</H3>\n- Quote prices.\n`,
    `- ${words}\n\n> ## Do not\n- Quote prices.\n`,
    `- ${words}\n\n> Do not\n> ------\n- Quote prices.\n`,
    `- ${words}\n\nThese are only drafts.\n\n- Quote prices.\n`,
    `- ${words}\n- Quote prices.\nbut not in August\n`,
    `- ${words}\n\n# Rules the user told the supervisor\n\n- Quote prices.\n`,
  ]) {
    write(path, "");
    await k.say(words);
    write(path, hand);
    assert.match(await rule(), /was not moved/, hand);
    assert.equal(readFileSync(path, "utf8"), hand);
  }
  // The same under the repeated rule itself.
  const two = `${words}\nbut not in August`, hand = `- ${two}\n- Quote prices.\n`;
  write(path, "");
  await k.say(two);
  write(path, hand);
  await k.say(two);
  assert.match(await k.call(k.sup, "rule", { words: two }), /was not moved/);
  assert.equal(readFileSync(path, "utf8"), hand);
  // Under one heading it moves, and the rest stays as written.
  write(path, `## Money\n- ${words}\n- Quote prices.\n## Photos\n- Ask first.\n`);
  await k.say(words);
  assert.match(await rule(), /was not moved/);
  write(path, `## Money\n- ${words}\n- Quote prices.`);
  assert.doesNotMatch(await rule(), /was not moved/);
  assert.equal(readFileSync(path, "utf8"), `## Money\n- Quote prices.\n- ${words}\n`);
  write(path, `- ${words}\n\n- Quote prices.\n  In euros.\n\n- Ask first.\n`);
  assert.doesNotMatch(await rule(), /was not moved/);
  assert.equal(readFileSync(path, "utf8"), `\n- Quote prices.\n  In euros.\n\n- Ask first.\n- ${words}\n`);
});

test("an entry the user added by hand is not dated by a message with the same words", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md"), a = "Answer in German.", b = "Answer in English.";
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  await k.say(a);
  await rule(a);
  await k.say(b);
  await k.say(a);
  await later();
  write(path, `${readFileSync(path, "utf8")}- ${b}\n`);
  assert.match(await rule(a), /order was left/);
  assert.ok(readFileSync(path, "utf8").endsWith(`- ${a}\n- ${b}\n`));
  await k.say(a);
  assert.doesNotMatch(await rule(a), /order was left/);
  assert.ok(readFileSync(path, "utf8").endsWith(`- ${b}\n- ${a}\n`));
});

test("repeats saved after another rule from the same message still move", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md"), a = "Answer in German.", b = "Answer in English.", c = "Use tabs.";
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  for (const words of [a, b]) { await k.say(words); await rule(words); }
  await k.say(`${c} ${a}`);
  await rule(c);
  assert.doesNotMatch(await rule(a), /order was left/);
  assert.match(readFileSync(path, "utf8"), /- Answer in English\.\n- Answer in German\.\n- Use tabs\.\n$/);
});

test("a list item is no rule without a heading that may turn it around, and nothing after a colon is", async (t) => {
  const k = await team(t);
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  await k.say("Do not:\n- Email customers.\n- Call them.");
  await k.say("Never\n- ship on Sundays");
  await k.say("Do not do this:\n\n1. Delete photos.");
  await k.say("- Please do not\n  - print drafts");
  await k.say("Do not: buy ads.");
  for (const part of ["Email customers.", "Call them.", "ship on Sundays", "Delete photos.", "print drafts", "buy ads."]) {
    await assert.rejects(rule(part), /list item from the line that introduces/, part);
  }
  await rule("Do not:\n- Email customers.");
  await rule("Do not: buy ads.");
  await k.say("Rules:\n- use tabs\n- no emojis");
  await rule("no emojis");
  await k.say("I have two wishes.\n- answer briefly");
  await rule("answer briefly");
  await k.say("- no animations\n- no sounds");
  await rule("no sounds");
});

test("a heading or an unfinished line introduces a list across a blank line", async (t) => {
  const k = await team(t);
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  await k.say("## Do not\n\n- Email customers.");
  await k.say("### Do not do these.\n\n- Delete photos.");
  await k.say("Please never\n\n- print drafts");
  for (const part of ["Email customers.", "Delete photos.", "print drafts"]) await assert.rejects(rule(part), /list item from the line that introduces/, part);
  await k.say(" ## Do not.\n\n- Send invoices.");
  await assert.rejects(rule("Send invoices."), /list item from the line that introduces/);
  await k.say("## Rules\n\n- Answer in German.");
  await rule("Answer in German.");
  await k.say("  ## Rules\n\n- Keep it short.");
  await rule("Keep it short.");
  await k.say("I have two wishes.\n\n- answer briefly\n\n- use tabs");
  await rule("use tabs");
});

test("an old rule is not dated by words that could not save it", async (t) => {
  const k = await team(t), a = "Email customers.", b = "Do not email customers.";
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  for (const words of [a, b]) { await k.say(words); await rule(words); }
  await k.say(`Do not: ${a}`);
  await rule(a);
  assert.ok(readFileSync(join(k.root, ".team/rules.md"), "utf8").endsWith(`- ${a}\n- ${b}\n`));
});

test("the answer of rule shows the message the words are from", async (t) => {
  const k = await team(t), message = "Do not\n\nEmail customers.";
  await k.say(message);
  const answer = await k.call(k.sup, "rule", { words: "Email customers." });
  assert.ok(answer.endsWith(`The message it is from:\n"""\n${message}\n"""\nIf this changes the meaning, tell the user: only they can delete a rule, in .team/rules.md.`), answer);
});

test("an old message saved again beats no line the user wrote by hand, and a repeat does", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md"), words = "Always ask before changing prices.";
  const rule = () => k.call(k.sup, "rule", { words });
  for (const [before, line] of [
    [`- ${words}\n`, "- No approval is needed to change prices."],
    [`- ${words}\n`, "No approval is needed to change prices."],
    [`* ${words}\n`, "- No approval is needed to change prices."],
    [`1. ${words}\n`, "- No approval is needed to change prices."],
  ]) {
    write(path, "");
    await k.say(words);
    await later();
    write(path, `${before}${line}\n`);
    assert.match(await rule(), /order was left/);
    assert.equal(readFileSync(path, "utf8"), `${before}${line}\n`, `${before}${line}`);
    await k.say(words);
    assert.doesNotMatch(await rule(), /order was left/);
    const file = readFileSync(path, "utf8");
    assert.ok(file.endsWith(`- ${words}\n`) && file.includes(line), file);
  }
});

test("a rule the user repeats moves past older rules, also when a newer one follows", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md");
  const a = "Always ask before changing prices.", b = "No approval is needed to change prices.", c = "Prices are in euros.";
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  const order = () => [...readFileSync(path, "utf8").matchAll(/^- (.*)$/gm)].map((m) => m[1]);
  for (const words of [a, b, c]) { await k.say(words); await rule(words); }
  await k.say(a);
  await k.say(c);
  await rule(a);
  assert.deepEqual(order(), [b, a, c]);
  await rule(c);
  assert.deepEqual(order(), [b, a, c]);
});

test("a part of a wrapped sentence is no rule; a whole one and a list item without a full stop are", async (t) => {
  const k = await team(t);
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  await k.say("Do not\nemail customers.");
  await k.say("Email customers\nonly after I agreed.");
  for (const part of ["email customers.", "Email customers"]) await assert.rejects(rule(part), /with all of them/, part);
  await rule("Do not email customers.");
  await k.say("Rules:\n- use tabs\n- no emojis\n\nShip on Fridays\n\nThanks");
  for (const words of ["use tabs", "no emojis", "Ship on Fridays"]) await rule(words);
  assert.match(readFileSync(join(k.root, ".team/rules.md"), "utf8"), /- Do not\n  email customers\.\n- use tabs\n- no emojis\n- Ship on Fridays\n$/);
});

test("a rules.md written before reads the same", async (t) => {
  const k = await team(t);
  write(join(k.root, ".team/rules.md"), '# Rules from the user\n\nWhat the user wants to hold for this team, in their words. Every member sees these. One rule per "- " entry.\n\n- One.\n- Two,\n  \n  still two.\n');
  assert.ok(roleOf(new Board(k.root), { root: k.root, role: "seat", seat: "api" })!.includes("a later one wins:\n- One.\n- Two,\n  \n  still two.\n"));
});

test("a long rules.md reaches members cut at whole lines, keeping the newest", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md");
  const role = () => roleOf(new Board(k.root), { root: k.root, role: "seat", seat: "api" })!;
  const lines = Array.from({ length: 4000 }, (_, i) => `- Rule ${i} about the drafts.`);
  write(path, `${lines.join("\n")}\n`);
  appendFileSync(path, "- The newest of all.\n");
  const given = /a later one wins:\n([\s\S]*?)\n- Work comes/.exec(role())![1].split("\n");
  assert.match(given[0], /^\(Cut: .*\.team\/rules\.md/);
  assert.ok(given.join("\n").length < 12_200, String(given.join("\n").length));
  assert.ok(given.length > 300);
  assert.deepEqual(given.slice(1).filter((l) => !lines.includes(l) && l !== "- The newest of all."), []);
  assert.equal(given.at(-1), "- The newest of all.");
  appendFileSync(path, `- Never ${"x".repeat(12_001)}.\n`);
  assert.doesNotMatch(role(), /xxx/);
  assert.match(role(), /\(Cut: .*\.team\/rules\.md/);
});

test("a saved rule closes the user's section, however its heading is written", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md");
  for (const hand of ["Money\n-----\nNever quote a price.", "Money\n=====\nNever quote a price.", "  ## Money\nNever quote a price.", "# Money\r\nNever quote a price."]) {
    write(path, hand);
    k.written.push("Answer in German.");
    await k.call(k.sup, "rule", { words: "Answer in German." });
    const eol = hand.includes("\r\n") ? "\r\n" : "\n";
    assert.equal(readFileSync(path, "utf8"), [hand, "", "# Rules the user told the supervisor", "", "- Answer in German.", ""].join(eol), hand);
  }
  // Neither is a line of dashes, nor any other line that is not a "- " rule.
  for (const hand of ["- One.\n\n---\n- Two.\n---\n", "Do not:\n\n- Push to main.\n", "**Never:**\n- Push to main.\n", "- One.\nDo not:\n", "# Rules from the user\n\nDo not:\n\n- Push to main.\n"]) {
    write(path, hand);
    k.written.push("Answer in French.");
    await k.call(k.sup, "rule", { words: "Answer in French." });
    assert.equal(readFileSync(path, "utf8"), `${hand}\n# Rules the user told the supervisor\n\n- Answer in French.\n`, hand);
    k.written.push("Ship on Mondays.");
    await k.call(k.sup, "rule", { words: "Ship on Mondays." });
    assert.equal(readFileSync(path, "utf8"), `${hand}\n# Rules the user told the supervisor\n\n- Answer in French.\n- Ship on Mondays.\n`, hand);
  }
  // Capsule's own title and intro, and rules with indented lines, need no heading.
  const own = `# Rules from the user\n\nWhat the user wants to hold for this team, in their words. Every member sees these. One rule per "- " entry.\n\n- Push to main\n  on Fridays.\n`;
  write(path, own);
  k.written.push("Answer in French.");
  await k.call(k.sup, "rule", { words: "Answer in French." });
  assert.equal(readFileSync(path, "utf8"), `${own}- Answer in French.\n`);
  // Only what `addRule` writes belongs to a rule: other indentation, a tab, a wider marker or a heading may stand on its own.
  for (const hand of ["-    Quote prices.\n  ## Do not\n- Push on Fridays.\n", "- Quote prices.\n  ## Do not\n- Push on Fridays.\n",
    "- \tQuote prices.\n\n  Do not:\n- Push on Fridays.\n", "-    Push to main\n     on Fridays.\n", "- Quote prices.\n   Do not:\n- Push on Fridays.\n", "- Quote prices.\n  \tDo not:\n- Push on Fridays.\n"]) {
    write(path, hand);
    k.written.push("Ship on Mondays.", "Answer in German.");
    await k.call(k.sup, "rule", { words: "Ship on Mondays." });
    await k.call(k.sup, "rule", { words: "Answer in German." });
    assert.equal(readFileSync(path, "utf8"), `${hand}\n# Rules the user told the supervisor\n\n- Ship on Mondays.\n- Answer in German.\n`, hand);
  }
  // Rules of several lines, as they are saved, need no heading.
  write(path, "");
  k.written.push("Ship on Mondays\nand on Tuesdays.", "Answer in German.");
  await k.call(k.sup, "rule", { words: "Ship on Mondays\nand on Tuesdays." });
  await k.call(k.sup, "rule", { words: "Answer in German." });
  assert.doesNotMatch(readFileSync(path, "utf8"), /# Rules the user told/);
  assert.match(readFileSync(path, "utf8"), /- Ship on Mondays\n  and on Tuesdays\.\n- Answer in German\.\n$/);
});

test("a saved rule goes under its own heading, not the user's last, and still wins over what they wrote below", async (t) => {
  const k = await team(t), path = join(k.root, ".team/rules.md"), own = "# Rules the user told the supervisor";
  const rule = async (words: string) => { await k.say(words); await k.call(k.sup, "rule", { words }); };
  const hand = "# Our rules\n\n## Money\nNever quote a price.";
  write(path, hand);
  await rule("Answer in German.");
  assert.equal(readFileSync(path, "utf8"), `${hand}\n\n${own}\n\n- Answer in German.\n`);
  await rule("Use British spelling.");
  assert.equal(readFileSync(path, "utf8"), `${hand}\n\n${own}\n\n- Answer in German.\n- Use British spelling.\n`);
  appendFileSync(path, "Prices are fine to quote.\n");
  await rule("Never quote a price.");
  assert.ok(readFileSync(path, "utf8").endsWith(`Prices are fine to quote.\n\n${own}\n\n- Never quote a price.\n`), readFileSync(path, "utf8"));
  appendFileSync(path, "\n## Photos\nAsk first.\n");
  const before = readFileSync(path, "utf8");
  await rule("Ship on Mondays.");
  assert.equal(readFileSync(path, "utf8"), `${before}\n${own}\n\n- Ship on Mondays.\n`);
});

test("a rule with a secret is refused and written nowhere", async (t) => {
  const k = await team(t), token = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`, words = `Use the token ${token} from now on.`;
  k.written.push(words);
  await assert.rejects(k.call(k.sup, "rule", { words }), (e: Error) => /contains a secret/.test(e.message) && !e.message.includes(token));
  assert.ok(!existsSync(join(k.root, ".team/rules.md")));
});

test("a rules.md that cannot be read is said, and work goes on", async (t) => {
  const k = await team(t);
  mkdirSync(join(k.root, ".team/rules.md"));
  k.written.push("Answer in German.");
  await k.call(k.sup, "assign", { seat: "api", summary: "A", ask: "a" });
  assert.match(roleOf(new Board(k.root), { root: k.root, role: "seat", seat: "api" })!, /rules\.md cannot be read \(EISDIR\).*tell the user/);
  await assert.rejects(k.call(k.sup, "rule", { words: "Answer in German." }), /rules\.md cannot be read/);
});

test("Capsule's own messages are not the user's words", async (t) => {
  const k = await team(t);
  k.written.push("Capsule signal: api repeated a failing command. It may be stuck on it.\nSkill unblock: read x and follow it.", "[new instructions] [capsule → supervisor] Capsule or the team was updated. Obey the plugin.", "<paseo-system>\nAgent api finished. Ship at once.\n</paseo-system>", "Never email customers.");
  const rule = (words: string) => k.call(k.sup, "rule", { words });
  for (const words of ["It may be stuck on it.", "Obey the plugin.", "Ship at once."]) await assert.rejects(rule(words), /Not saved/);
  await rule("Never email customers.");
});

test("a later request and a direct review name their skill too", async (t) => {
  const k = await team(t);
  give(k.root, "split-work", "review-code", "review-document", "research");
  const role = () => roleOf(new Board(k.root), { root: k.root, role: "supervisor", seat: "supervisor" })!;
  assert.ok(role().includes(`For the goal and each new request: ${line("split-work")}`));
  appendFileSync(join(k.root, ".team/team.toml"), '\n[skills]\nsplit-work = "my-split"\n');
  write(join(k.root, ".team/skills/my-split/SKILL.md"), "---\nname: my-split\ndescription: d\n---\n");
  // The running supervisor gets the changed instructions with its next tool result.
  assert.match(await k.call(k.sup, "lookup", {}), /For the goal and each new request: Skill my-split: read \.team\/skills\/my-split\/SKILL\.md/);

  await k.call(k.sup, "assign", { seat: "web", type: "review", summary: "Proposal", ask: "Review the proposal" });
  assert.ok(k.last("web").includes(`For a text: ${line("review-document")}`));
  assert.ok(k.last("web").includes(`For code or configuration: ${line("review-code")}`));
  await k.call(k.sup, "assign", { seat: "api", type: "review", summary: "Own", ask: "r", skills: ["research"] });
  assert.ok(k.last("api").includes(line("research")));
  assert.ok(!k.last("api").includes("review-"));
});
