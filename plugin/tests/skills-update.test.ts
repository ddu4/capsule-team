// The skills a team is offered, and what becomes of stored built-in skills that Capsule does not ship.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Board } from "../server/core/board.ts";
import { reflogEnv } from "../server/git.ts";
import { chooseJob, listSkills, writeSkill } from "../server/skill-edit.ts";
import { skillFile } from "../server/skill-texts.ts";
import { installSkills, listCopilotSkills, skillLine, skillProblems, skillsEnv, skillsOf } from "../server/skills.ts";
import { remember } from "../server/supervisor.ts";
import { createTeam } from "../server/team.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { adopt, setUp } from "./paseo.ts";

const line = (name: string) => `Skill ${name}: read .team/skills/${name}/SKILL.md and follow it.`;
const own = (name: string) => `---\nname: ${name}\ndescription: "Ours."\n---\nOur steps.\n`;
const names = (dir: string) => readdirSync(dir).sort();


test("a skill of a Copilot plugin is offered and named by its file, and the last answer stays when Copilot cannot be asked", async (t) => {
  const x = setUp(t);
  await x.create();
  const bin = tmpdir(t, "bin-"), plugin = tmpdir(t, "plugin-skill-"), path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${bin}:${path}`;
  write(join(plugin, "SKILL.md"), own("triage"));
  const listing = [{ name: "triage", path: plugin, source: "plugin", enabled: true }, { name: "off", path: plugin, source: "plugin", enabled: false }, { name: "inside", path: plugin, source: "builtin", enabled: true }];
  write(join(bin, "copilot"), `#!/bin/sh\necho '${JSON.stringify(listing)}'\n`);
  chmodSync(join(bin, "copilot"), 0o755);
  const board = () => new Board(x.root);
  await listCopilotSkills(board());
  assert.deepEqual(listSkills(board()).installed.filter((n) => ["triage", "off", "inside"].includes(n)), ["triage"]);
  chooseJob(board(), "research", "triage");
  assert.equal(skillLine(board(), "research"), `Skill triage: read ${join(plugin, "SKILL.md")} and follow it.`);
  write(join(bin, "copilot"), "#!/bin/sh\nexit 1\n");
  // Past the half minute in which Copilot is not asked again.
  const later = Date.now() + 31_000, failed = t.mock.method(console, "error", () => {});
  t.mock.method(Date, "now", () => later);
  await listCopilotSkills(board());
  assert.match(String(failed.mock.calls[0]?.arguments[0]), /could not ask Copilot/);
  assert.equal(skillLine(board(), "research"), `Skill triage: read ${join(plugin, "SKILL.md")} and follow it.`);
});

