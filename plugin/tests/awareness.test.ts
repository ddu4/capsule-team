// Team awareness, part 1: the role text, "Team now" at the end of an assignment message, and a contract impact that reaches the seats it names.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Board } from "../server/core/board.ts";
import { reflogEnv } from "../server/git.ts";
import { roleOf } from "../server/instructions.ts";
import { write } from "./core/helpers/teamkit.ts";
import { readMessage } from "../client/messages.ts";
import { noteForSeat, noteImpact, teamNow } from "../server/awareness.ts";
import { adopt, setUp } from "./paseo.ts";
import { setSeatAbout } from "../server/seat-about.ts";
import { createTeam } from "../server/team.ts";
import { aboutText, ABOUT_MAX, suggestAbout } from "../shared/team.ts";
import { tmpdir } from "./core/helpers/teamkit.ts";

const git = (root: string, member: string | null, ...args: string[]) =>
  spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, GIT_REFLOG_ACTION: undefined, ...(member ? reflogEnv(member) : {}) } });
const commitFile = (root: string, member: string | null, path: string) => { write(join(root, path), `${Math.random()}`); git(root, member, "add", path); git(root, member, "commit", "-q", "-m", `change ${path}`); };
const tail = (text: string) => text.split("\n\nTeam now:\n")[1];

test("the role text names each member, its folders and, if team.toml says so, what it is for", async (t) => {
  const x = setUp(t);
  await x.create();
  const board = new Board(x.root), toml = join(x.root, ".team/team.toml");
  const before = roleOf(board, { root: x.root, role: "supervisor", seat: "supervisor" })!;
  assert.match(before, /- api: owns api\/\*\*\n- web: owns web\/\*\*/);
  writeFileSync(toml, readFileSync(toml, "utf8").replace('name = "api"', 'name = "api"\nabout = "REST routes and the database; ask about auth"'));
  const fresh = new Board(x.root);
  assert.match(roleOf(fresh, { root: x.root, role: "supervisor", seat: "supervisor" })!, /- api: owns api\/\*\* — REST routes and the database; ask about auth\n- web: owns web\/\*\*\n/);
  assert.match(roleOf(fresh, { root: x.root, role: "seat", seat: "web" })!, /Other members: api \(api\/\*\* — REST routes and the database; ask about auth\)\./);
});

test("Team now: who works on what, nothing when there is nothing to say", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Add login", ask: "Login" });
  assert.equal(x.sent.at(-1)!.text.includes("Team now"), false, "api is alone");
  await x.call(sup, "assign", { seat: "web", summary: "Login page", ask: "Page" });
  assert.equal(tail(x.sent.at(-1)!.text), "- api: A-001 Add login");
  assert.match(x.sent.at(-1)!.text, /Reply: call the paseo-report tool \(a tool call, not a shell command\) with assignment A-002, then end your turn\n\nTeam now:\n- api: A-001 Add login$/);
  await x.call(sup, "assign", { seat: "api", summary: "FYI", ask: "x", type: "fyi" });
  await x.call(sup, "assign", { seat: "api", summary: "More", ask: "x", follow_up: "A-001", cause: "new_request" });
  assert.equal(tail(x.sent.at(-1)!.text), "- web: A-002 Login page", "the receiver's own work and fyi are left out");
});

test("Team now: files outside the receiver's folders that others changed since its last message, with who", async (t) => {
  const x = setUp(t);
  await x.create();
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor"), assign = async (seat: string, n: number) => { await x.call(sup, "assign", { seat, summary: `Job ${n}`, ask: "x" }); return x.sent.at(-1)!.text; };
  await assign("api", 1);
  commitFile(x.root, "web", "web/page.ts");
  commitFile(x.root, "web", "package.json");
  commitFile(x.root, "api", "api/own.ts");
  commitFile(x.root, null, "README.md");
  write(join(x.root, "web/draft.ts"), "wip");
  write(join(x.root, "tools/x.sh"), "wip");
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine" });
  await x.call(sup, "close", { assignment: "A-001", outcome: "done", note: "ok" });
  const second = tail(await assign("api", 2));
  const line = second.split("\n").find((l) => l.startsWith("- changed"))!;
  assert.match(line, /web\/page\.ts \(web\)/);
  assert.match(line, /package\.json \(web\)/);
  assert.match(line, /README\.md \(unknown\)/);
  assert.match(line, /web\/draft\.ts \(in web's folders, not committed\)/);
  assert.match(line, /tools\/x\.sh \(not committed\)/);
  assert.equal(line.includes("api/own.ts"), false, "its own folder");
  await x.call(x.seat("api"), "report", { assignment: "A-002", status: "done", result: "r", nothing_learned: "routine" });
  await x.call(sup, "close", { assignment: "A-002", outcome: "done", note: "ok" });
  const third = await assign("api", 3);
  assert.equal(third.includes("changed outside"), false, "told once, also for files that are still not committed");
  commitFile(x.root, "web", "web/more.ts");
  await x.call(x.seat("api"), "report", { assignment: "A-003", status: "done", result: "r", nothing_learned: "routine" });
  await x.call(sup, "close", { assignment: "A-003", outcome: "done", note: "ok" });
  assert.match(await assign("api", 4), /changed outside your folders: web\/more\.ts \(web\)$/m);
});

test("Team now: a long list of files stays short", async (t) => {
  const x = setUp(t);
  await x.create();
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "One", ask: "x" });
  for (let i = 0; i < 30; i++) write(join(x.root, `docs/file-${i}.md`), "x");
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine" });
  await x.call(sup, "assign", { seat: "api", summary: "Two", ask: "x", follow_up: "A-001", cause: "new_request" });
  const line = tail(x.sent.at(-1)!.text);
  assert.match(line, /and 25 more$/);
  assert.ok(line.length < 330, `${line.length} characters`);
});

test("a contract impact that names seats reaches them with their next assignment message, once", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Login", ask: "x" });
  await x.call(sup, "assign", { seat: "web", summary: "Page", ask: "x" });
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine", contract_impact: "GET /login now needs a header; web must send it" });
  await x.call(x.seat("web"), "report", { assignment: "A-002", status: "done", result: "r", nothing_learned: "routine", contract_impact: "none" });
  await x.call(sup, "assign", { seat: "api", summary: "More", ask: "x", follow_up: "A-001", cause: "new_request" });
  assert.equal(x.sent.at(-1)!.text.includes("from api"), false, "not the seat that wrote it");
  await x.call(sup, "assign", { seat: "web", summary: "More", ask: "x", follow_up: "A-002", cause: "new_request" });
  assert.match(x.sent.at(-1)!.text, /\n- from api \(A-001\): GET \/login now needs a header; web must send it$/);
  await x.call(sup, "assign", { seat: "web", summary: "Again", ask: "x", follow_up: "A-002", cause: "new_request" });
  assert.equal(x.sent.at(-1)!.text.includes("from api"), false, "once");
});

test("a team without awareness.json, or with a damaged one, goes on", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor"), file = join(x.root, ".team/run/awareness.json");
  await x.call(sup, "assign", { seat: "api", summary: "One", ask: "x" });
  assert.equal(existsSync(file), true);
  writeFileSync(file, "{not json");
  await x.call(sup, "assign", { seat: "web", summary: "Two", ask: "x" });
  assert.equal(tail(x.sent.at(-1)!.text), "- api: A-001 One");
  rmSync(file);
  await x.call(sup, "assign", { seat: "web", summary: "Three", ask: "x" });
  assert.equal(x.sent.at(-1)!.text.includes("changed outside"), false);
});


const names = (x: ReturnType<typeof setUp>) => ({ board: new Board(x.root), file: join(x.root, ".team/run/awareness.json") });

test("an impact that arrives while a message goes out is kept; only the delivered ones are removed", async (t) => {
  const x = setUp(t);
  await x.create();
  const { board } = names(x);
  for (const n of [1, 2, 3]) noteImpact(board, "api", `A-00${n}`, `web: change ${n}`);
  const now = teamNow(board, x.root, "web", "A-009");
  noteImpact(board, "api", "A-004", "web: change 4");
  now.sent();
  assert.equal(tail(teamNow(board, x.root, "web", "A-010").text.replace("Team now:\n", "\n\nTeam now:\n")), "- from api (A-004): web: change 4");
});

test("Capsule's own notes do not push a member's impact out of the next message", async (t) => {
  const x = setUp(t);
  await x.create();
  const { board } = names(x);
  noteImpact(board, "api", "A-001", "web: the status is now 401");
  for (const n of [1, 2, 3, 4]) noteForSeat(board, "web", `A-00${n}`, `note ${n}`);
  const { text } = teamNow(board, x.root, "web", "A-009");
  assert.match(text, /from api \(A-001\): web: the status is now 401\n- from capsule \(A-002\): note 2[\s\S]*note 4/);
  assert.doesNotMatch(text, /note 1/);
});

test("damaged but parseable state never blocks assign or report", async (t) => {
  const x = setUp(t);
  await x.create();
  const { file } = names(x), sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "One", ask: "x" });
  const good = { impact: [{ from: "api", id: "A-001", text: "web must send a header" }] };
  writeFileSync(file, JSON.stringify({ api: { shown: 42, head: 7, impact: "x" }, web: { ...good, shown: [1, "a"], impact: [...good.impact, null, { from: 1 }] }, bad: null }));
  await x.call(sup, "assign", { seat: "web", summary: "Two", ask: "x" });
  assert.match(x.sent.at(-1)!.text, /- from api \(A-001\): web must send a header$/m, "the good entry stays");
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine", contract_impact: "web needs it" });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).api !== undefined, true);
  writeFileSync(file, "[1,2]");
  await x.call(sup, "assign", { seat: "api", summary: "Three", ask: "x", follow_up: "A-001", cause: "new_request" });
  assert.ok(x.sent.at(-1)!.text.includes("Reply:"));
});

test("a file edited after another seat committed it keeps the committer; the owner is labelled as owner", async (t) => {
  const x = setUp(t);
  await x.create();
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "One", ask: "x" });
  commitFile(x.root, "web", "web/page.ts");
  write(join(x.root, "web/page.ts"), "edited again");
  await x.call(x.seat("api"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine" });
  await x.call(sup, "assign", { seat: "api", summary: "Two", ask: "x", follow_up: "A-001", cause: "new_request" });
  assert.match(tail(x.sent.at(-1)!.text), /web\/page\.ts \(web, then edited, not committed\)/);
});

test("only the files that were named count as told", async (t) => {
  const x = setUp(t);
  await x.create();
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor");
  const step = async (n: number) => { await x.call(x.seat("api"), "report", { assignment: `A-00${n - 1}`, status: "done", result: "r", nothing_learned: "routine" }); await x.call(sup, "close", { assignment: `A-00${n - 1}`, outcome: "done", note: "ok" }); await x.call(sup, "assign", { seat: "api", summary: `S${n}`, ask: "x" }); return x.sent.at(-1)!.text; };
  await x.call(sup, "assign", { seat: "api", summary: "One", ask: "x" });
  for (let i = 0; i < 7; i++) write(join(x.root, `docs/f${i}.md`), "x");
  const second = await step(2);
  assert.match(second, /and 2 more$/m);
  const named = [...second.matchAll(/docs\/f(\d)\.md/g)].map((m) => m[1]);
  const third = await step(3);
  for (const n of named) assert.equal(third.includes(`docs/f${n}.md`), false);
  assert.match(third, /docs\/f\d\.md/, "the two that were never named come now");
  assert.equal(third.includes("more"), false);
});

test("worst-case Team now stays within its limit; a path with a newline stays one line and the card still parses", async (t) => {
  const x = setUp(t);
  await x.create();
  git(x.root, null, "add", "."); git(x.root, null, "commit", "-q", "-m", "first");
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "web", summary: "One", ask: "x" });
  for (let i = 0; i < 6; i++) write(join(x.root, `docs/${"d".repeat(40)}/${"n".repeat(60)}${i}\n- fake line ${i}.md`), "x");
  for (const n of [1, 2, 3]) noteImpact(new Board(x.root), "api", `B-00${n}`, `web ${"w".repeat(300)}`);
  for (let i = 0; i < 5; i++) await x.call(sup, "assign", { seat: "api", summary: "s".repeat(120), ask: "x", type: "task" });
  await x.call(x.seat("web"), "report", { assignment: "A-001", status: "done", result: "r", nothing_learned: "routine" });
  await x.call(sup, "assign", { seat: "web", summary: "Now", ask: "x", follow_up: "A-001", cause: "new_request" });
  const text = x.sent.at(-1)!.text, block = text.split("\n\nTeam now:\n")[1];
  assert.ok(block.length <= 1_300, `${block.length} characters`);
  assert.equal(/\n- fake line/.test(block), false, "no new line from a path");
  assert.match(block, /changed outside your folders: .*and 1 more/);
  const parts = readMessage(text);
  assert.equal(parts?.[0].kind, "assignment");
  assert.ok((parts![0] as { sections: { label: string }[] }).sections.some((s) => s.label === "Team now"));
});

test("a seat name in other case is not a mention", async (t) => {
  const x = setUp(t);
  await x.create();
  const { board } = names(x);
  noteImpact(board, "web", "A-002", "Public API changes");
  assert.equal(teamNow(board, x.root, "api", "A-009").text.includes("from web"), false);
  noteImpact(board, "web", "A-002", "api must return 404");
  assert.match(teamNow(board, x.root, "api", "A-009").text, /from web/);
});

/** A hand-made team on a git repo: seat "recv" and one seat with a 41-character name, so no Paseo is needed. */
function plain(t: Parameters<typeof tmpdir>[0], other = "o".repeat(41)) {
  const root = tmpdir(t, "aware-");
  write(join(root, ".team/team.toml"), `[team]\nname = "shop"\n\n[[seat]]\nname = "recv"\nrole = "repo"\nprefix = "RC"\nowns = ["recv/**"]\n\n[[seat]]\nname = "${other}"\nrole = "repo"\nprefix = "OT"\nowns = ["oth/**"]\n`);
  write(join(root, ".team/board.md"), "# Team board: shop\n\n## Assignments\n| id | type | seat | summary | status | links |\n|---|---|---|---|---|---|\n\n## Decisions\n| date | decision | why | by |\n|---|---|---|---|\n");
  write(join(root, "README.md"), "x");
  git(root, null, "init", "-q"); git(root, null, "add", "."); git(root, null, "commit", "-q", "-m", "first");
  return { root, board: new Board(root), other };
}

test("an identical impact queued during delivery is kept, a delivered one is removed", (t) => {
  const { root, board } = plain(t, "web");
  noteImpact(board, "web", "A-001", "recv: same text");
  const now = teamNow(board, root, "recv", "A-009");
  noteImpact(board, "web", "A-001", "recv: same text");
  now.sent();
  assert.match(teamNow(board, root, "recv", "A-010").text, /from web \(A-001\): recv: same text/);
  const again = teamNow(board, root, "recv", "A-010"); again.sent();
  assert.equal(teamNow(board, root, "recv", "A-011").text.includes("from web"), false);
});

test("a path with non-ASCII letters is one entry from the log and from status", (t) => {
  const { root, board } = plain(t, "web");
  teamNow(board, root, "recv", "A-001").sent();
  commitFile(root, "web", "web/café.ts");
  write(join(root, "web/café.ts"), "edited");
  const text = teamNow(board, root, "recv", "A-002").text;
  assert.equal(text.match(/caf/g)?.length, 1, text);
  assert.match(text, /web\/café\.ts \(web, then edited, not committed\)/);
});

test("the whole block stays within 1,300 characters with a 41-character seat name; undelivered impacts wait", (t) => {
  const { root, board, other } = plain(t);
  teamNow(board, root, "recv", "A-001").sent();
  for (let i = 0; i < 5; i++) board.assign({ type: "task", seat: other, summary: "s".repeat(120) });
  for (let i = 0; i < 6; i++) write(join(root, `oth/${"d".repeat(70)}${i}.ts`), "x");
  for (const n of [1, 2, 3]) noteImpact(board, other, `A-0${n}0`, `recv ${"w".repeat(300)}`);
  const now = teamNow(board, root, "recv", "A-099");
  assert.ok(now.text.length <= 1_300, `${now.text.length} characters`);
  assert.match(now.text, /more open/);
  assert.match(now.text, /changed outside/);
  now.sent();
  const next = teamNow(board, root, "recv", "A-100");
  assert.ok(next.text.length <= 1_300);
  const first = now.text.match(/- from /g)?.length ?? 0, second = next.text.match(/- from /g)?.length ?? 0;
  assert.equal(first + second >= 3 || first === 3, true, "every impact is delivered once, in this block or a later one");
});

test("an impact that does not fit stays queued and comes in a later block", (t) => {
  const { root, board, other } = plain(t);
  teamNow(board, root, "recv", "A-001").sent();
  for (let i = 0; i < 8; i++) noteImpact(board, other, `A-0${i}0`, `recv ${"w".repeat(300)}`);
  const seen = new Set<string>();
  for (let n = 0; n < 4; n++) { const now = teamNow(board, root, "recv", "A-099"); assert.ok(now.text.length <= 1_300); for (const m of now.text.matchAll(/\((A-\d+)\)/g)) seen.add(m[1]); now.sent(); }
  assert.equal(seen.size, 3, "the queue keeps the last three, and each is delivered");
});

test("committed files that did not fit are named in the next block", (t) => {
  const { root, board } = plain(t, "web");
  teamNow(board, root, "recv", "A-001").sent();
  for (let i = 0; i < 7; i++) commitFile(root, "web", `docs/f${i}.md`);
  const first = teamNow(board, root, "recv", "A-002");
  assert.match(first.text, /and 2 more/);
  first.sent();
  const second = teamNow(board, root, "recv", "A-003").text;
  const named = (x: string) => new Set([...x.matchAll(/docs\/f(\d)\.md/g)].map((m) => m[1]));
  assert.equal(named(first.text).size + named(second).size, 7);
  assert.equal(second.includes("more"), false);
});

test("a client that does not know the block reads the whole message as raw text, with every line of it", async (t) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Add login", ask: "Login" });
  await x.call(sup, "assign", { seat: "web", summary: "Login page", ask: "Page" });
  const text = x.sent.at(-1)!.text;
  const old = /^\[type: ([\w-]+)\] \[assignment: (A-\d+) r(\d+)\] \[depth: (\w+)\] \[supervisor → [\w-]+\]\n((?:Context|Ask): [\s\S]+\nReply: [^\n]+end your turn)$/;
  assert.equal(old.test(text.split("\n\n---\n\n").pop()!), false, "the earlier parser shows raw text");
  assert.ok(text.includes("Team now:\n- api: A-001 Add login"), "nothing is lost");
});

const seatsToml = (root: string) => readFileSync(join(root, ".team/team.toml"), "utf8");

test("about: the Create screen's field is written to team.toml, cut at 80, and an empty one writes no key", async (t) => {
  const x = setUp(t);
  const long = "x".repeat(120);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s",
    seats: [{ name: "api", owns: ["api/**"], model: "copilot/m", about: `  REST   routes;\nask about auth ` }, { name: "web", owns: ["web/**"], model: "copilot/m", about: "   " }, { name: "docs", owns: ["docs"], model: "copilot/m", about: long }, { name: "ops", owns: ["ops"], model: "copilot/m" }] });
  const seats = new Board(x.root).seats();
  assert.equal(seats[0].about, "REST routes; ask about auth");
  assert.equal(seats[1].about, undefined);
  assert.equal(seats[2].about, "x".repeat(80));
  assert.equal(seats[3].about, undefined);
  assert.equal((seatsToml(x.root).match(/^about = /gm) ?? []).length, 2);
});

test("about: the suggestion comes from the folders, within the limit, without a model", () => {
  assert.equal(suggestAbout(["api/**"]), "api: ask about these files");
  assert.equal(suggestAbout(["**"]), "everything: ask about these files");
  assert.equal(suggestAbout([]), "");
  assert.ok(suggestAbout(["a".repeat(200)]).length <= ABOUT_MAX);
});

test("about: editing keeps every other key, comment and the other seats; empty removes the key; a team without about is unchanged", async (t) => {
  const x = setUp(t);
  await x.create();
  const file = join(x.root, ".team/team.toml");
  const original = seatsToml(x.root);
  writeFileSync(file, `# my notes\n${original.replace('model = "copilot/m"', 'model = "copilot/m" # cheap\nextra = [1, 2]')}\n# tail\n`);
  const text = seatsToml(x.root);
  const board = new Board(x.root);
  assert.equal(setSeatAbout(board, "web", "  Pages;\n ask about UI  "), "Pages; ask about UI");
  const edited = seatsToml(x.root);
  assert.equal(edited, text.replace('name = "web"\n', 'name = "web"\nabout = "Pages; ask about UI"\n'));
  assert.deepEqual(new Board(x.root).seats().map((s) => s.about), [undefined, "Pages; ask about UI"]);
  setSeatAbout(board, "web", "Pages v2");
  assert.equal(seatsToml(x.root), text.replace('name = "web"\n', 'name = "web"\nabout = "Pages v2"\n'));
  setSeatAbout(board, "web", "   ");
  assert.equal(seatsToml(x.root), text, "back to the old team's text, byte for byte");
  assert.throws(() => setSeatAbout(board, "nobody", "x"), /no seat/);
  // The role text shows the new line.
  setSeatAbout(board, "api", "Routes");
  assert.match(roleOf(new Board(x.root), { root: x.root, role: "supervisor", seat: "supervisor" })!, /- api: owns api\/\*\* — Routes\n/);
});

test("about: a team.toml that cannot be edited safely is refused and left as it is", async (t) => {
  const x = setUp(t);
  await x.create();
  const file = join(x.root, ".team/team.toml");
  writeFileSync(file, seatsToml(x.root).replace('name = "api"', 'name = "api"\nabout = """two\nlines"""'));
  const text = seatsToml(x.root);
  assert.equal(setSeatAbout(new Board(x.root), "api", "new"), "new");
  assert.match(seatsToml(x.root), /name = "api"\nabout = "new"\nrole = "repo"/, "a multi-line about is replaced whole");
  writeFileSync(file, text.replace('lines"""', 'lines"""\n[[seat]\n'));
  const broken = seatsToml(x.root);
  assert.throws(() => setSeatAbout(new Board(x.root), "web", "n"));
  assert.equal(seatsToml(x.root), broken, "left as it is");
});

const edit = async (t: Parameters<typeof setUp>[0], body: string, name = "api") => {
  const x = setUp(t);
  await x.create();
  const file = join(x.root, ".team/team.toml");
  const text = seatsToml(x.root).replace('name = "api"\n', `name = "api"\n${body}\n`);
  writeFileSync(file, text);
  return { x, file, text, board: new Board(x.root), name };
};

test("about: comments survive an edit byte for byte, also when the line goes", async (t) => {
  const one = await edit(t, 'about = "old"   # keep me');
  setSeatAbout(one.board, "api", "new");
  assert.equal(seatsToml(one.x.root), one.text.replace('about = "old"   # keep me', 'about = "new"   # keep me'));
  setSeatAbout(one.board, "api", "");
  assert.equal(seatsToml(one.x.root), one.text.replace('about = "old"   # keep me', '# keep me'));
  const many = await edit(t, 'about = """two\nlines""" # after close');
  setSeatAbout(many.board, "api", "new");
  assert.equal(seatsToml(many.x.root), many.text.replace('about = """two\nlines""" # after close', 'about = "new" # after close'));
  const lit = await edit(t, "about = 'it is'  # c");
  setSeatAbout(lit.board, "api", "z");
  assert.match(seatsToml(lit.x.root), /about = "z"  # c\n/);
});

test("about: a cut never splits an emoji, and controls never reach team.toml, on create and on edit", async (t) => {
  assert.equal(aboutText(`${"a".repeat(79)}🚀bc`), "a".repeat(79));
  assert.equal(aboutText(`${"a".repeat(78)}🚀bc`), `${"a".repeat(78)}🚀`);
  assert.equal(aboutText("🚀".repeat(100)).length, 80, "UTF-16 length within the budget");
  assert.equal(aboutText("a\u007fb\u0000c\ud83d"), "abc");
  const emoji = `${"a".repeat(48)}🚀abc`;
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(suggestAbout([emoji])));
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s",
    seats: [{ name: "api", owns: ["api/**"], model: "copilot/m", about: `${"a".repeat(78)}🚀bc` }, { name: "web", owns: ["web/**"], model: "copilot/m", about: "x\u007fy" }, { name: "ops", owns: [emoji], model: "copilot/m", about: suggestAbout([emoji]) }] });
  assert.deepEqual(new Board(x.root).seats().map((s) => s.about), [`${"a".repeat(78)}🚀`, "xy", suggestAbout([emoji])]);
  setSeatAbout(new Board(x.root), "web", `${"b".repeat(80)}🚀\u007f`);
  assert.equal(new Board(x.root).seats()[1].about, "b".repeat(80));
});

test("about: exclusions and seats without folders get a neutral or empty suggestion", () => {
  assert.equal(suggestAbout(["**", "!vendor/**"]), "everything except vendor: ask about these files");
  assert.equal(suggestAbout(["!vendor/**"]), "");
  assert.equal(suggestAbout(["docs"]), "docs: ask about these files");
});

test("about: four or five closing quotes keep the comment, an unknown tail is refused", async (t) => {
  const D = '"'.repeat(3), S = "'".repeat(3);
  for (const [q, v] of [[D, '"'], [D, '""'], [S, "'"]] as const) {
    const body = `about = ${q}two\nlines${v}${q} # keep`;
    const e = await edit(t, body);
    setSeatAbout(e.board, "api", "new");
    assert.equal(seatsToml(e.x.root), e.text.replace(body, 'about = "new" # keep'));
    writeFileSync(e.file, e.text);
    setSeatAbout(new Board(e.x.root), "api", "");
    assert.equal(seatsToml(e.x.root), e.text.replace(body, "# keep"));
  }
  const bad = await edit(t, `about = ${D}a${D} junk`);
  assert.throws(() => setSeatAbout(bad.board, "api", "new"));
  assert.equal(seatsToml(bad.x.root), bad.text);
});

test("about: CRLF files get add, replace and clear with comments and line endings kept", async (t) => {
  const x = setUp(t);
  await x.create();
  const file = join(x.root, ".team/team.toml");
  const crlf = seatsToml(x.root).replace(/\n/g, "\r\n").replace('name = "api"\r\n', 'name = "api"\r\n# note\r\n');
  writeFileSync(file, crlf);
  const board = new Board(x.root);
  setSeatAbout(board, "api", "one");
  const added = crlf.replace('name = "api"\r\n', 'name = "api"\r\nabout = "one"\r\n');
  assert.equal(seatsToml(x.root), added);
  writeFileSync(file, added.replace('about = "one"', 'about = "one" # c'));
  setSeatAbout(board, "api", "two");
  assert.equal(seatsToml(x.root), added.replace('about = "one"', 'about = "two" # c'));
  setSeatAbout(board, "api", "");
  assert.equal(seatsToml(x.root), added.replace('about = "one"', "# c"));
  writeFileSync(file, added.replace('about = "one"\r\n', `about = ${'"'.repeat(3)}a\r\nb${'"'.repeat(3)} # c\r\n`));
  setSeatAbout(board, "api", "three");
  assert.equal(seatsToml(x.root), added.replace('about = "one"', 'about = "three" # c'));
  writeFileSync(file, added);
  setSeatAbout(board, "api", "");
  assert.equal(seatsToml(x.root), crlf);
});

test("about: valid TOML that Capsule cannot span safely is refused and the file stays as it was", async (t) => {
  for (const body of ['about = """one\n[caption]\ntwo"""', '"about" = "quoted key"']) {
    const e = await edit(t, body);
    assert.throws(() => setSeatAbout(e.board, "api", "new"));
    assert.equal(seatsToml(e.x.root), e.text);
  }
  const x = setUp(t);
  await x.create();
  const file = join(x.root, ".team/team.toml");
  writeFileSync(file, `note = """\n[[seat]]\n"""\n${seatsToml(x.root)}`);
  const text = seatsToml(x.root);
  assert.throws(() => setSeatAbout(new Board(x.root), "web", "n"));
  assert.equal(seatsToml(x.root), text);
});
