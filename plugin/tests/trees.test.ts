// Clones that change files, each in its own Paseo worktree. Real git worktrees; Paseo's workspaces are a stand-in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { copyArchived, endCopies, recoverCopies } from "../server/copies.ts";
import { Board } from "../server/core/board.ts";
import { answerSkip, authorDone, gateOf } from "../server/gates.ts";
import { reflogEnv } from "../server/git.ts";
import { readSettings, saveSettings } from "../server/settings.ts";
import { identityOf, openTeam } from "../server/team.ts";
import { land, MERGE, mergingNow, SETUP } from "../server/trees.ts";
import { holdWrites } from "../server/write-gate.ts";
import { worktreeOf } from "../server/worktree.ts";
import { parse } from "smol-toml";
import { IDENTITY } from "../shared/team.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { setUp, settle } from "./paseo.ts";

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
function git(at: string, ...args: string[]) {
  const done = spawnSync("git", ["-C", at, ...args], { env: { ...env, ...process.env }, encoding: "utf8" });
  assert.equal(done.status, 0, `${args.join(" ")}: ${done.stderr}`);
  return done.stdout.trim();
}
const WAIT = { ...SETUP };
type Setup = { status: "running" | "completed" | "failed" | "blocked"; error?: string | null } | null;

async function team(t: TestContext, worktrees = true) {
  const x = setUp(t);
  await x.create();
  if (worktrees) {
    const toml = join(x.root, ".team/team.toml");
    writeFileSync(toml, readFileSync(toml, "utf8").replace("[limits]", "[limits]\nworktrees = true"));
  }
  write(join(x.root, ".gitignore"), ".team/\npaseo/\nnode_modules/\n*.log\n");
  git(x.root, "add", "-A", "api", ".gitignore");
  git(x.root, "commit", "-qm", "start");
  git(x.root, "checkout", "-qb", "develop");
  Object.assign(SETUP, { wait: 500, every: 5 });
  t.after(() => Object.assign(SETUP, WAIT));

  const trees = tmpdir(t, "trees-");
  const spaces = new Map<string, { directory: string; archived?: boolean }>();
  /** What the setup says, look by look; the last one stays. */
  const paseoSays = { setup: [null, { status: "running" }, { status: "completed" }] as Setup[], looks: 0, created: [] as any[], archived: [] as string[], refuse: "" };
  const workspaces = x.paseo.workspaces as any, main = workspaces.ref;
  workspaces.create = async (o: any) => {
    const id = `tree${spaces.size + 1}`, directory = join(trees, id);
    git(o.source.cwd, "worktree", "add", "-q", "-b", o.source.branchName, directory, o.source.refName);
    spaces.set(id, { directory });
    paseoSays.created.push(o);
    return { id, directory };
  };
  workspaces.ref = (id: string) => {
    const space = spaces.get(id);
    if (!space) return main(id);
    return { directory: space.directory, refresh: async () => (space.archived ? null : { id }), agents: { create: async (o: any) => {
      await main(id).agents.create(o);
      x.agents.get(o.agentId)!.cwd = space.directory;
    } } };
  };
  workspaces.archive = async (id: string) => {
    if (paseoSays.refuse) return { archivedAt: null, error: paseoSays.refuse };
    const space = spaces.get(id)!;
    git(x.root, "worktree", "remove", "--force", space.directory);
    space.archived = true;
    paseoSays.archived.push(id);
    return { archivedAt: new Date().toISOString(), error: null };
  };
  x.compactor.setupOf = async () => {
    paseoSays.looks++;
    return (paseoSays.setup.length > 1 ? paseoSays.setup.shift()! : paseoSays.setup[0]) as never;
  };

  const sup = x.seat("supervisor"), board = () => openTeam(x.root)!;
  const hand = { paseo: x.paseo, compactor: x.compactor, reported: x.approvals.reported };
  const assign = (more: object = {}) => x.call(sup, "assign", { seat: "api", summary: "Change the login", ask: "Change api/a.ts", clone: true, worktree: true, ...more });
  const report = (seat: string, id: string, more: object = {}) => x.call(x.seat(seat), "report", { assignment: id, status: "done", result: "Changed it", nothing_learned: "routine", ...more });
  const close = (id: string, outcome = "done", more: object = {}) => x.call(sup, "close", { assignment: id, outcome, note: "ok", nothing_learned: "routine", ...more });
  const copy = (name = "api-clone1") => board().copies()[name];
  const commit = (tree: string, file: string, text: string, seat = "api-clone1", id = "A-001") => {
    write(join(tree, file), text);
    git(tree, "add", "--", file);
    Object.assign(process.env, reflogEnv(seat));
    git(tree, "commit", "-qm", `${id}: ${file}`);
    delete process.env.GIT_REFLOG_ACTION;
    return git(tree, "rev-parse", "--short", "HEAD");
  };
  const told = () => [...x.sent.filter((s) => s.to === "supervisor").map((s) => s.text), JSON.stringify(board().local())].join("\n");
  return { x, sup, board, hand, assign, report, close, copy, commit, told, paseoSays, spaces };
}

/** Stops the plugin while the next setup runs, then starts it again, as at a reload or a restart of the daemon. */
async function stoppedInSetup({ x, hand, board }: Awaited<ReturnType<typeof team>>, during: () => Promise<unknown>, before: () => Promise<unknown> = async () => {}) {
  const looks = x.compactor.setupOf;
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>((r) => (release = r)), running = new Promise<void>((r) => (reached = r));
  x.compactor.setupOf = async () => { reached(); await held; throw new Error("Transport not connected"); };
  const call = during().then((v) => v, (e: Error) => e.message);
  await running;
  await before();
  x.compactor.stop();
  release();
  const answer = await call;
  await settle();
  x.compactor.setupOf = looks;
  const from = x.sent.length;
  const fresh = x.restart();
  const again = async () => { await recoverCopies({ ...hand, compactor: fresh.compactor }, board(), false); await settle(); };
  await again();
  await again();
  const inMain = [...x.agents.values()].filter((a) => a.metadata[IDENTITY].seat.startsWith("api-clone")).length;
  return { answer, inMain, sent: x.sent.slice(from).filter((s) => s.to === "supervisor").map((s) => s.text) };
}

test("the plugin stops while a new assignment's setup runs: cancelled, the supervisor is told once how to send it again, nothing is left unnamed", async (t) => {
  const all = await team(t);
  const { x, board, assign, paseoSays } = all;
  const { answer, inMain, sent } = await stoppedInSetup(all, assign);
  assert.match(String(answer), /A-001 has not started: Capsule is stopping/);
  assert.equal(inMain, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /A-001 \(api: Change the login\) did not start[\s\S]*assign seat api with clone: true, worktree: true, and the request in \.team\/out\/A-001-request\.md/);
  assert.match(board().rows()[0].status, /^cancelled: not started/);
  assert.match(readFileSync(join(x.root, ".team/out/A-001-request.md"), "utf8"), /Change api\/a\.ts/);
  assert.deepEqual(board().copies(), {});
  assert.deepEqual(paseoSays.archived, ["tree1"]);
  assert.equal(paseoSays.created.length, 1);
});

test("the plugin stops while a follow_up's worktree is prepared: the same", async (t) => {
  const all = await team(t);
  const { x, board, assign, paseoSays } = all;
  await assign();
  x.seat("api-clone1").archivedAt = new Date().toISOString();
  board().updateLocal((l) => { delete (l.copies as Record<string, { ready?: boolean }>)["api-clone1"].ready; });
  const { inMain, sent } = await stoppedInSetup(all, () => assign({ seat: "api-clone1", clone: undefined, worktree: undefined, follow_up: "A-001" }));
  assert.equal(inMain, 1, "only the chat of before the follow_up");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /A-001 [\s\S]*did not start[\s\S]*the follow-up only/);
  assert.match(board().rows()[0].status, /^cancelled: not started/);
  assert.equal(paseoSays.created.length, 1);
});

test("the plugin stops while the setup of one that waited runs: it waits, stopped, and does not start by itself", async (t) => {
  const all = await team(t);
  const { x, board, assign, close, report, paseoSays } = all;
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "First", ask: "Go" });
  await assign({ after: ["A-001"] });
  await report("web", "A-001");
  const { inMain, sent } = await stoppedInSetup(all, () => close("A-001"));
  assert.equal(inMain, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /A-002 [\s\S]*did not start[\s\S]*assign follow_up A-002, after: \[\]/);
  assert.match(board().rows()[1].status, /^waiting/);
  assert.deepEqual(board().copies(), {});
  assert.equal(paseoSays.created.length, 1);
});

test("cancelled by the supervisor before the stop: stays cancelled, and nobody is asked to send it again", async (t) => {
  const all = await team(t);
  const { board, assign, close } = all;
  const { inMain, sent } = await stoppedInSetup(all, assign, () => close("A-001", "cancelled"));
  assert.equal(inMain, 0);
  assert.doesNotMatch(sent.join("\n"), /send it again|did not start/);
  assert.match(board().rows()[0].status, /^cancelled/);
  assert.deepEqual(board().copies(), {});
});

test("what the setup left ignored does not keep the worktree", async (t) => {
  const { x, assign, report, close, copy, paseoSays } = await team(t);
  write(join(x.root, ".gitignore"), ".team/\npaseo/\nnode_modules/\n*.log\ndist/\ncache/*.bin\n");
  git(x.root, "commit", "-qam", "ignore");
  const looks = x.compactor.setupOf;
  x.compactor.setupOf = async (...a) => {
    const said = await looks(...a);
    if (said?.status === "completed") for (const f of ["dist/app.js", "cache/a.bin", "setup.log"]) write(join(copy().worktree!, f), "x");
    return said;
  };
  await assign();
  // A file of the setup that changed later is still build output.
  write(join(copy().worktree!, "dist/app.js"), "changed");
  await report("api-clone1", "A-001");
  assert.doesNotMatch(await close("A-001"), /is kept/);
  assert.deepEqual(paseoSays.archived, ["tree1"]);
});

test("an ignored file that came after the setup keeps the worktree and is named, also inside a folder the setup made", async (t) => {
  const { x, assign, report, close, copy, paseoSays } = await team(t);
  write(join(x.root, ".gitignore"), ".team/\npaseo/\nnode_modules/\n*.log\ndist/\n");
  git(x.root, "commit", "-qam", "ignore");
  const looks = x.compactor.setupOf;
  x.compactor.setupOf = async (...a) => {
    const said = await looks(...a);
    if (said?.status === "completed") write(join(copy().worktree!, "dist/app.js"), "x");
    return said;
  };
  await assign();
  write(join(copy().worktree!, "dist/notes.txt"), "y");
  await report("api-clone1", "A-001");
  assert.match(await close("A-001"), /is kept, as it has files that no commit holds: dist\/notes\.txt\./);
  assert.deepEqual(paseoSays.archived, []);
});

test("if what the setup left ignored could not be read, even a clean worktree is kept", async (t) => {
  const { x, assign, report, close, copy, paseoSays } = await team(t);
  const looks = x.compactor.setupOf;
  let mend = () => {};
  x.compactor.setupOf = async (...a) => {
    const said = await looks(...a);
    if (said?.status === "completed") {
      const index = resolve(copy().worktree!, git(copy().worktree!, "rev-parse", "--git-path", "index")), whole = readFileSync(index);
      writeFileSync(index, "x");
      mend = () => writeFileSync(index, whole);
    }
    return said;
  };
  await assign();
  mend();
  await report("api-clone1", "A-001");
  assert.match(await close("A-001"), /is kept, as Capsule could not note what its setup left ignored/);
  assert.deepEqual(paseoSays.archived, []);
});

test("an interrupted waiting clone that Paseo does not archive at once: named in the one notice, removed later, no notice of a lost chat", async (t) => {
  const all = await team(t);
  const { x, board, assign, close, report } = all;
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "First", ask: "Go" });
  await assign({ after: ["A-001"] });
  await report("web", "A-001");
  const workspaces = x.paseo.workspaces as any, archive = workspaces.archive;
  let tries = 0;
  workspaces.archive = async (id: string) => {
    if (tries++ < 2) throw new Error("Paseo is busy");
    return archive(id);
  };
  const { sent } = await stoppedInSetup(all, () => close("A-001"));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /did not start[\s\S]*could not be taken away yet: Capsule tries again/);
  assert.doesNotMatch(sent[0], /has no chat/);
  assert.deepEqual(board().copies(), {});
  assert.deepEqual(all.paseoSays.archived, ["tree1"]);
});

test("a worktree clone starts from the main folder's branch, in its own worktree, once the setup is completed", async (t) => {
  const { x, assign, copy, paseoSays } = await team(t);
  let atStart = -1;
  x.fail.hold = async (text) => { if (/temporary clone/.test(text)) atStart = paseoSays.looks; return undefined; };
  assert.match(await assign(), /^A-001 started api-clone1\.[\s\S]*its own worktree, on branch capsule\/api-clone1-a-001; closing as done merges/);
  assert.deepEqual(paseoSays.created[0].source, { kind: "worktree", cwd: x.root, action: "branch-off", refName: "refs/heads/develop", branchName: "capsule/api-clone1-a-001" });
  assert.equal(atStart, 3, "not before the third look said completed");
  const c = copy();
  assert.deepEqual([c.into, c.branch, c.ready, c.workspace], ["develop", "capsule/api-clone1-a-001", true, "tree1"]);
  assert.equal(x.seat("api-clone1").cwd, c.worktree);
  assert.match(x.sent.at(-1)!.text, new RegExp(`own git worktree ${c.worktree}, on branch capsule/api-clone1-a-001[\\s\\S]*${x.root}/\\.team`));
  assert.doesNotMatch(x.sent.at(-1)!.text, /commit nothing/);
});

for (const [name, setup, why] of [
  ["a failed setup", [{ status: "failed", error: "exit 3" }], /setup failed: exit 3/],
  ["a blocked setup", [{ status: "blocked" }], /setup blocked/],
  ["a setup that never ends", [{ status: "running" }], /not done after/],
  ["a setup that never begins", [null], /not done after/],
] as const) test(`${name}: no clone starts, and nothing is left behind`, async (t) => {
  const { x, assign, board, paseoSays } = await team(t);
  paseoSays.setup = [...setup];
  await assert.rejects(assign(), why);
  assert.ok(![...x.agents.values()].some((a) => a.metadata[IDENTITY].seat === "api-clone1"));
  assert.match(board().rows()[0].status, /^cancelled/);
  assert.deepEqual(board().copies(), {});
  assert.deepEqual(paseoSays.archived, ["tree1"]);
});

test("files that a failed setup left keep the worktree, and are named", async (t) => {
  const { x, assign, spaces, paseoSays } = await team(t);
  x.compactor.setupOf = async () => {
    write(join(spaces.get("tree1")!.directory, "setup-diagnostic.log"), "why");
    return { status: "failed", error: "exit 3" } as never;
  };
  await assert.rejects(assign(), /setup failed: exit 3/);
  assert.deepEqual(paseoSays.archived, []);
  assert.ok(existsSync(join(spaces.get("tree1")!.directory, "setup-diagnostic.log")));
  assert.match(readFileSync(join(x.root, ".team/run/staff.json"), "utf8"), /is kept, as it has files that no commit holds: setup-diagnostic\.log/);
});

test("a setup that says completed only after the limit starts no agent", async (t) => {
  const { x, assign } = await team(t);
  SETUP.wait = 40;
  x.compactor.setupOf = async () => { await new Promise((r) => setTimeout(r, 150)); return { status: "completed" } as never; };
  await assert.rejects(assign(), /not done after/);
  assert.ok(![...x.agents.values()].some((a) => a.metadata[IDENTITY].seat === "api-clone1"));
});

test("a cancellation while a waiting clone's setup is failing stands", async (t) => {
  const { x, assign, close, report, board } = await team(t);
  SETUP.wait = 60_000;
  let asked!: () => void, answer!: () => void;
  const looked = new Promise<void>((r) => { asked = r; }), released = new Promise<void>((r) => { answer = r; });
  x.compactor.setupOf = async () => { asked(); await released; return { status: "failed", error: "exit 3" } as never; };
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "First", ask: "Go" });
  await assign({ after: ["A-001"] });
  await report("web", "A-001");
  const closing = close("A-001");
  await looked;
  // The cancel is recorded at once; its reply waits for the start that is under way.
  const cancelling = close("A-002", "cancelled");
  while (!/^cancelled/.test(board().rows().find((r) => r.id === "A-002")!.status)) await settle();
  answer();
  await cancelling;
  await closing;
  await settle();
  assert.match(board().rows().find((r) => r.id === "A-002")!.status, /^cancelled/);
  assert.deepEqual(board().copies(), {});
  assert.doesNotMatch(JSON.stringify(board().local()), /"starting"|has started/);
  assert.ok(![...x.agents.values()].some((a) => a.metadata[IDENTITY].seat === "api-clone1"));
});

test("a cancellation while a failed start is being taken down stands", async (t) => {
  const { x, assign, close, report, board } = await team(t);
  let asked!: () => void, answer!: () => void, failed = false;
  const looked = new Promise<void>((r) => { asked = r; }), released = new Promise<void>((r) => { answer = r; });
  x.compactor.setupOf = async () => { failed = true; return { status: "failed", error: "exit 3" } as never; };
  const workspaces = x.paseo.workspaces as any, ref = workspaces.ref;
  workspaces.ref = (id: string) => {
    const space = ref(id);
    if (!id.startsWith("tree")) return space;
    return { ...space, refresh: async () => { if (failed) { asked(); await released; } return space.refresh(); } };
  };
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "First", ask: "Go" });
  await assign({ after: ["A-001"] });
  await report("web", "A-001");
  const closing = close("A-001");
  await looked;
  const cancelling = close("A-002", "cancelled");
  while (!/^cancelled/.test(board().rows().find((r) => r.id === "A-002")!.status)) await settle();
  answer();
  await cancelling;
  await closing;
  await settle();
  assert.match(board().rows().find((r) => r.id === "A-002")!.status, /^cancelled/);
  assert.deepEqual(board().copies(), {});
  assert.doesNotMatch(JSON.stringify(board().local()), /"A-002":\{[^}]*"after"/);
});

type Team = Awaited<ReturnType<typeof team>>;
/** web answers the review it was last asked for. */
async function verdict(k: Team, mustFix: string | object = "none") {
  const sub = /\[assignment: (A-\d+)/.exec(k.x.sent.filter((s) => s.to === "web").at(-1)!.text)![1];
  await k.x.call(k.x.seat("web"), "report", { assignment: sub, status: "done", result: "looked", must_fix: mustFix, nothing_learned: "routine" });
}
/** A worktree clone that committed `file` and, unless `gate` is false, passed web's review. */
async function reviewed(k: Team, file = "api/new.ts", gate = true) {
  await k.assign(gate ? { review: "web" } : {});
  const sha = k.commit(k.copy().worktree!, file, "z");
  await k.report("api-clone1", "A-001");
  if (gate) await verdict(k);
  return sha;
}
/** Everything a refused close must leave as it was. */
const state = (k: Team) => ({
  head: git(k.x.root, "rev-parse", "HEAD"), develop: git(k.x.root, "rev-parse", "develop"), files: git(k.x.root, "status", "--porcelain"), row: k.board().rows().find((r) => r.id === "A-001")!.status,
  copies: k.board().copies(), tree: existsSync(k.copy().worktree!), archived: k.paseoSays.archived.length,
});
async function refusedAs(k: Team, why: RegExp) {
  const before = state(k);
  await assert.rejects(k.close("A-001"), why);
  assert.deepEqual(state(k), before);
}

test("closing as done fast-forwards the start branch to the reviewed commit, and tells the clone's member", async (t) => {
  const k = await team(t);
  const sha = await reviewed(k);
  const reply = await k.close("A-001");
  assert.match(reply, new RegExp(`Merged ${sha} into develop \\(fast-forward\\)\\.`));
  assert.equal(git(k.x.root, "rev-parse", "--short", "develop"), sha);
  assert.ok(existsSync(join(k.x.root, "api/new.ts")));
  assert.deepEqual(k.paseoSays.archived, ["tree1"]);
  assert.match(readFileSync(join(k.x.root, ".team/run/staff.json"), "utf8"), new RegExp(`your clone on A-001 is now on develop \\(${sha}\\)[^"]*api/new\\.ts`));
  assert.equal(git(k.x.root, "branch", "--list", "capsule/*").replace("*", "").trim(), "capsule/api-clone1-a-001");
});

const file = ["-c", "protocol.file.allow=always"];
/** A team whose main folder has the submodule api/lib. */
async function withSubmodule(t: TestContext, name = "api/lib") {
  const k = await team(t), lib = tmpdir(t, "lib-");
  write(join(lib, "l.ts"), "1");
  git(lib, "init", "-q");
  git(lib, "add", ".");
  git(lib, "commit", "-qm", "lib");
  git(k.x.root, ...file, "submodule", "add", "-q", "--name", name, lib, "api/lib");
  git(k.x.root, "commit", "-qm", "submodule");
  return k;
}
/** The clone commits in the submodule of its worktree, then the new pointer. */
function commitInSubmodule(k: Team) {
  const tree = k.copy().worktree!, sub = join(tree, "api/lib");
  git(tree, ...file, "submodule", "update", "--init", "-q");
  write(join(sub, "l.ts"), "the work");
  git(sub, "commit", "-qam", "work in the submodule");
  const sha = git(sub, "rev-parse", "HEAD");
  git(tree, "add", "api/lib");
  Object.assign(process.env, reflogEnv("api-clone1"));
  git(tree, "commit", "-qm", "A-001: api/lib");
  delete process.env.GIT_REFLOG_ACTION;
  return { tree, sha, modules: join(git(tree, "rev-parse", "--absolute-git-dir"), "modules/api/lib") };
}

test("a commit made inside a submodule keeps the worktree, and the commit with it", async (t) => {
  const k = await withSubmodule(t);
  await k.assign();
  const { tree, sha } = commitInSubmodule(k);
  await k.report("api-clone1", "A-001");
  const reply = await k.close("A-001");
  assert.deepEqual(k.paseoSays.archived, []);
  assert.equal(git(join(tree, "api/lib"), "cat-file", "-t", sha), "commit");
  assert.match(reply, /its worktree [^\n]* is kept, as it has initialised submodules \(api\/lib\)/);
});

for (const how of ["deinitialised", "removed"]) {
  test(`a ${how} submodule whose repository the worktree's git folder still holds keeps it`, async (t) => {
    const k = await withSubmodule(t);
    await k.assign();
    const { tree, sha, modules } = commitInSubmodule(k);
    if (how === "removed") {
      git(tree, "rm", "-qf", "api/lib");
      git(tree, "commit", "-qm", "A-001: no lib");
    } else git(tree, "submodule", "--quiet", "deinit", "-f", "api/lib");
    await k.report("api-clone1", "A-001");
    const reply = await k.close("A-001");
    assert.deepEqual(k.paseoSays.archived, []);
    assert.equal(git(tree, "--git-dir", modules, "--work-tree", modules, "cat-file", "-t", sha), "commit");
    assert.match(reply, /is kept, as its git folder still holds a submodule's repository/);
  });
}

test("where git cannot say whether there are submodules, the worktree is kept", async (t) => {
  const k = await team(t);
  await k.assign();
  const tree = k.copy().worktree!;
  // A pointer that .gitmodules does not name.
  git(tree, "update-index", "--add", "--cacheinfo", `160000,${git(tree, "rev-parse", "HEAD")},vendor`);
  git(tree, "commit", "-qm", "A-001: vendor");
  mkdirSync(join(tree, "vendor"));
  await k.report("api-clone1", "A-001");
  const reply = await k.close("A-001");
  assert.deepEqual(k.paseoSays.archived, []);
  assert.match(reply, /is kept, as git cannot say whether it has submodules/);
});

test("a submodule that was never initialised in the worktree does not keep it", async (t) => {
  const k = await withSubmodule(t);
  await reviewed(k);
  await k.close("A-001");
  assert.deepEqual(k.paseoSays.archived, ["tree1"]);
});

for (const [how, name] of [["initialised"], ["deinitialised"], ["deinitialised", "shared-library"]]) {
  test(`a pointer to a commit that only the worktree has (${how}${name ? `, named ${name}` : ""}) is not merged; after the named command it is`, async (t) => {
    const k = await withSubmodule(t, name);
    await k.assign({ review: "web" });
    const { tree, sha } = commitInSubmodule(k);
    await k.report("api-clone1", "A-001");
    await verdict(k);
    if (how === "deinitialised") git(tree, "submodule", "--quiet", "deinit", "-f", "api/lib");
    const before = state(k);
    const why = await k.close("A-001").then(() => "", (e: Error) => e.message);
    assert.match(why, new RegExp(`Not closed: it moves submodule api/lib to commit ${sha.slice(0, 7)}, which only the clone's worktree has`));
    assert.deepEqual(state(k), before);

    const [, into, from, refs] = /git -C "([^"]+)" fetch "([^"]+)" (\S+)\./.exec(why.replace(/ \(first/, ". (first"))!;
    git(into, "fetch", "-q", from, refs);
    assert.match(await k.close("A-001"), /Merged [0-9a-f]+ into develop/);
    assert.equal(git(join(k.x.root, "api/lib"), "cat-file", "-t", sha), "commit");
    assert.deepEqual(k.paseoSays.archived, []);
  });
}

test("closing that fails after the merge has told the clone's owner, and one that fails while cancelling names the branch", async (t) => {
  const k = await team(t);
  await reviewed(k, "api/new.ts");
  const fails = t.mock.method(Board.prototype, "close", () => { throw new Error("the board is locked"); });
  await assert.rejects(k.close("A-001"), /^Error: A-001 is not closed\. Merged \w+ into develop[\s\S]*the board is locked/);
  const run = join(k.x.root, ".team/run");
  assert.match(readdirSync(run).map((f) => (f.endsWith(".json") ? readFileSync(join(run, f), "utf8") : "")).join(""), /The work of your clone on A-001 is now on develop[^"]*api\/new\.ts/);
  await assert.rejects(k.close("A-001", "cancelled"), /^Error: A-001 is not closed\. The clone's work is on branch capsule\/api-clone1-a-001[\s\S]*the board is locked/);
  fails.mock.restore();
});

test("commits after the review are not merged, and are named", async (t) => {
  const k = await team(t);
  const sha = await reviewed(k), tree = k.copy().worktree!;
  const later = k.commit(tree, "api/later.ts", "unreviewed");
  const reply = await k.close("A-001");
  assert.match(reply, new RegExp(`Merged ${sha} into develop[^.]*\\. Not merged: later commits ${later}, which nobody reviewed; they stay on branch capsule/api-clone1-a-001\\.`));
  assert.ok(!existsSync(join(k.x.root, "api/later.ts")));
  assert.equal(git(k.x.root, "rev-parse", "--short", "capsule/api-clone1-a-001"), later);
});

test("a start branch that moved, another branch or none: not closed, nothing changed, and the next step is named", async (t) => {
  const k = await team(t);
  await reviewed(k);
  git(k.x.root, "checkout", "-qb", "other");
  await refusedAs(k, /the main folder is on other, not on develop[\s\S]*checked out there again \(the user\), then close again/);
  git(k.x.root, "checkout", "-q", "--detach", "develop");
  await refusedAs(k, /the main folder is on no branch, not on develop/);
  git(k.x.root, "checkout", "-q", "develop");
  write(join(k.x.root, "web/b.ts"), "y");
  git(k.x.root, "add", "--", "web/b.ts");
  git(k.x.root, "commit", "-qm", "main goes on");
  await refusedAs(k, /develop has moved[\s\S]*Give A-001 a follow_up: merge develop into your branch, test, commit and report again\. The review or check then starts anew\. Nothing was merged\./);
});

test("uncommitted changes in a file the work changes refuse the merge; in another file they stay and it merges", async (t) => {
  const k = await team(t);
  write(join(k.x.root, "api/a.ts"), "base");
  git(k.x.root, "add", "--", "api/a.ts");
  git(k.x.root, "commit", "-qm", "a");
  await reviewed(k, "api/a.ts");
  write(join(k.x.root, "api/a.ts"), "the user's edit");
  await refusedAs(k, /git did not merge:[\s\S]*api\/a\.ts[\s\S]*close again/);
  assert.equal(readFileSync(join(k.x.root, "api/a.ts"), "utf8"), "the user's edit");
  git(k.x.root, "checkout", "-q", "--", "api/a.ts");
  write(join(k.x.root, ".gitignore"), "changed elsewhere\n.team/\npaseo/\n");
  assert.match(await k.close("A-001"), /Merged \w+ into develop/);
  assert.match(readFileSync(join(k.x.root, ".gitignore"), "utf8"), /^changed elsewhere/);
});

test("an untracked or ignored file in the way is not overwritten", async (t) => {
  const k = await team(t);
  await reviewed(k, "api/new.ts");
  write(join(k.x.root, "api/new.ts"), "the user's");
  await refusedAs(k, /git did not merge:[\s\S]*api\/new\.ts/);
  writeFileSync(join(k.x.root, ".git/info/exclude"), "api/new.ts\n");
  await refusedAs(k, /git did not merge:[\s\S]*api\/new\.ts/);
  assert.equal(readFileSync(join(k.x.root, "api/new.ts"), "utf8"), "the user's");
});

test("no review or check, and no commit: nothing is merged, also if asked for", async (t) => {
  const k = await team(t);
  await reviewed(k, "api/new.ts", false);
  const head = git(k.x.root, "rev-parse", "HEAD");
  assert.match(await k.close("A-001", "done", { merge: true }), /Nothing was merged: the work is on branch capsule\/api-clone1-a-001[^.]*, as merge is for a skipped or settled review/);
  assert.equal(git(k.x.root, "rev-parse", "HEAD"), head);
});

for (const merge of [false, true]) test(`a skipped review merges ${merge ? "when the supervisor asks for it, which is recorded" : "nothing by itself"}`, async (t) => {
  const k = await team(t);
  await k.assign({ review: "web" });
  const sha = k.commit(k.copy().worktree!, "api/new.ts", "z");
  await k.report("api-clone1", "A-001");
  await k.close("A-001", "done", { skip: "the reviewer is away" });
  await answerSkip(k.hand, k.board(), "A-001", true, gateOf(k.board(), "A-001")!.ask!.id);
  const reply = await k.close("A-001", "done", merge ? { merge } : {});
  if (merge) {
    assert.match(reply, new RegExp(`Merged ${sha} into develop \\(fast-forward\\), though its review was skipped\\.`));
    assert.match(k.board().rows()[0].status, new RegExp(`^done: ${sha} merged though its review was skipped, as the supervisor asked`));
  } else assert.match(reply, /Nothing was merged: [^.]*, as its review was skipped; merge was not asked for\./);
  assert.equal(existsSync(join(k.x.root, "api/new.ts")), merge);
});

/** Two review rounds with a finding each on the clone's `file`. Returns the settle entries for what is open. */
async function stuck(k: Team, file = "api/new.ts") {
  const tree = k.copy().worktree!;
  for (const [n, text] of [[1, "z"], [2, "zz"]] as const) {
    k.commit(tree, file, text);
    await k.report("api-clone1", "A-001", n > 1 ? { result: "F1: fixed" } : {});
    await verdict(k, [{ point: `wrong ${n}`, shown: `${file}:1` }]);
  }
  const why = await k.close("A-001").then(() => "", (e: Error) => e.message);
  const ids = [...new Set(why.match(/A-001-F\d+(#\d+)?/g))];
  assert.ok(ids.length, why);
  return ids.map((id) => `${id}: risk, known`);
}

test("findings settled by the supervisor: merged only if asked; a moved branch or another one is refused before settling", async (t) => {
  const k = await team(t);
  await k.assign({ review: "web" });
  const settle = await stuck(k);
  const gate = JSON.stringify(gateOf(k.board(), "A-001"));
  const refused = async (because: RegExp) => {
    await assert.rejects(k.close("A-001", "done", { settle, merge: true }), because);
    assert.equal(JSON.stringify(gateOf(k.board(), "A-001")), gate);
  };
  git(k.x.root, "checkout", "-qb", "other");
  await refused(/on other, not on develop/);
  git(k.x.root, "checkout", "-q", "develop");
  write(join(k.x.root, "web/b.ts"), "y");
  git(k.x.root, "add", "--", "web/b.ts");
  git(k.x.root, "commit", "-qm", "main goes on");
  await refused(/develop has moved/);
  git(k.x.root, "reset", "-q", "--hard", "HEAD~1");
  const reply = await k.close("A-001", "done", { settle, merge: true });
  assert.match(reply, /Merged \w+ into develop \(fast-forward\), though its review was settled\./);
  assert.equal(git(k.x.root, "show", "develop:api/new.ts"), "zz");
});

test("a close stopped part way by another copy says that the row is closed and where the work is", async (t) => {
  const k = await team(t);
  await k.assign();
  k.commit(k.copy().worktree!, "api/new.ts", "z");
  await k.report("api-clone1", "A-001");
  // The other copy comes on right after the row is written.
  holdWrites(() => /^done/.test(openTeam(k.x.root)!.rows()[0].status));
  t.after(() => holdWrites());
  await assert.rejects(k.close("A-001"), /^Error: A-001 is closed\. Nothing was merged: the work is on branch capsule\/api-clone1-a-001[\s\S]*did not finish what follows: .*this was not written\./);
});

test("with another copy on, a clone's work is not merged", async (t) => {
  const k = await team(t);
  await k.assign({ review: "web" });
  await stuck(k);
  const copy = k.copy(), was = git(k.x.root, "rev-parse", "develop");
  holdWrites(() => true);
  t.after(() => holdWrites());
  await assert.rejects(land(k.board(), copy, git(copy.worktree!, "rev-parse", "HEAD")), /stands by/);
  assert.equal(git(k.x.root, "rev-parse", "develop"), was);
});

test("a tracked file that becomes a folder merges", async (t) => {
  const k = await team(t);
  await k.assign({ review: "web" });
  // Removed in the index too: Git 2.43 cannot `git add` a file under a path that the index still has as a file.
  git(k.copy().worktree!, "rm", "-q", "api/a.ts");
  const settle = await stuck(k, "api/a.ts/nested/file.ts");
  assert.match(await k.close("A-001", "done", { settle, merge: true }), /Merged \w+ into develop/);
  assert.equal(readFileSync(join(k.x.root, "api/a.ts/nested/file.ts"), "utf8"), "zz");
});

const settledRefusal = /git did not merge:[\s\S]*The findings are settled and A-001 is still open: closing again with merge: true is enough, without settle\./;

/** Settles with merge while the main folder has an edit of a file the work changes and an untracked file where it adds one: git refuses. */
async function refusedAfterSettle(t: TestContext) {
  const k = await team(t);
  await k.assign({ review: "web" });
  k.commit(k.copy().worktree!, "api/a.ts", "work");
  const settle = await stuck(k);
  write(join(k.x.root, "api/a.ts"), "the user's edit");
  write(join(k.x.root, "api/new.ts"), "the user's file");
  const all = () => [state(k), git(k.x.root, "rev-parse", "capsule/api-clone1-a-001")];
  const before = all();
  await assert.rejects(k.close("A-001", "done", { settle, merge: true }), settledRefusal);
  assert.deepEqual(all(), before);
  assert.equal(readFileSync(join(k.x.root, "api/a.ts"), "utf8"), "the user's edit");
  assert.equal(readFileSync(join(k.x.root, "api/new.ts"), "utf8"), "the user's file");
  const clear = () => {
    git(k.x.root, "checkout", "-q", "--", "api/a.ts");
    rmSync(join(k.x.root, "api/new.ts"));
  };
  return { k, all, clear };
}

test("git refuses after the settlement: nothing changes, and once the cause is gone close with merge merges once", async (t) => {
  const { k, all, clear } = await refusedAfterSettle(t);
  const before = all();
  await assert.rejects(k.close("A-001", "done", { merge: true }), settledRefusal);
  assert.deepEqual(all(), before);
  clear();
  assert.match(await k.close("A-001", "done", { merge: true }), /Merged \w+ into develop \(fast-forward\), though its review was settled\./);
  assert.equal(git(k.x.root, "show", "develop:api/new.ts"), "zz");
  await assert.rejects(k.close("A-001", "done", { merge: true }), /Not closed again/);
});

test("a follow_up after such a refusal is reviewed before anything is merged", async (t) => {
  const { k, clear } = await refusedAfterSettle(t);
  clear();
  await k.x.call(k.sup, "assign", { seat: "api-clone1", ask: "One more change", follow_up: "A-001" });
  const sha = k.commit(k.copy().worktree!, "api/new.ts", "newer");
  assert.match(await k.report("api-clone1", "A-001", { result: "F1: fixed" }), new RegExp(`held for review by web at ${sha}`));
  await refusedAs(k, /Not closed/);
  await assert.rejects(k.close("A-001", "done", { merge: true }), /Not closed/);
  await verdict(k);
  assert.match(await k.close("A-001"), new RegExp(`Merged ${sha} into develop \\(fast-forward\\)\\.`));
});

test("a fix of the findings that only touches documentation is looked at before it can be merged", async (t) => {
  const k = await team(t);
  await k.assign({ review: "web" });
  const tree = k.copy().worktree!;
  k.commit(tree, "api/new.ts", "z");
  await k.report("api-clone1", "A-001");
  await verdict(k, [{ point: "say it", shown: "api/new.ts:1" }]);
  const sha = k.commit(tree, "api/notes.md", "said");
  assert.match(await k.report("api-clone1", "A-001", { result: "F1: fixed", fix_size: "wording" }), new RegExp(`held for review by web at ${sha}`));
  await refusedAs(k, /Not closed/);
  await verdict(k);
  assert.match(await k.close("A-001"), new RegExp(`Merged ${sha} into develop`));
});

test("a commit already in the branch counts as merged, also with another branch checked out", async (t) => {
  const k = await team(t);
  const sha = await reviewed(k);
  git(k.x.root, "merge", "-q", "--ff-only", sha);
  git(k.x.root, "checkout", "-qb", "other");
  assert.match(await k.close("A-001"), new RegExp(`${sha} is in develop already\\.`));
  assert.deepEqual(k.paseoSays.archived, ["tree1"]);
});

/** A hook of the main folder that runs until `go()`. */
function slowHook(t: TestContext, k: Team) {
  const go = join(k.x.root, ".team/go"), ran = join(k.x.root, ".team/hook-ran");
  write(join(k.x.root, ".git/hooks/post-merge"), `#!/bin/sh\necho "$$" >> "${ran}"\nwhile [ ! -f "${go}" ]; do sleep 0.05; done\n`);
  chmodSync(join(k.x.root, ".git/hooks/post-merge"), 0o755);
  const release = () => write(go, "");
  t.after(release);
  const running = async () => { for (let i = 0; i < 500 && !existsSync(ran); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(existsSync(ran)); };
  return { release, running };
}

test("while a slow post-merge hook runs, other calls are answered and the assignment takes nothing else", async (t) => {
  const k = await team(t);
  const sha = await reviewed(k), hook = slowHook(t, k);
  const closing = k.close("A-001");
  await hook.running();
  assert.match(await k.x.call(k.sup, "lookup", { query: "" }), /A-001/);
  for (const outcome of ["done", "cancelled"]) await assert.rejects(k.close("A-001", outcome), /Not closed: git is still merging the work of A-001/);
  await assert.rejects(k.x.call(k.sup, "assign", { seat: "api-clone1", ask: "More", follow_up: "A-001" }), /Not sent: git is still merging/);
  await assert.rejects(k.report("api-clone1", "A-001"), /Not taken: git is still merging/);
  // A report that got further before the merge began stops before the gate.
  await assert.rejects(authorDone(k.hand, k.board(), k.x.root, "A-001", "", "", 0), /Not taken: git is still merging/);
  hook.release();
  assert.match(await closing, new RegExp(`Merged ${sha} into develop \\(fast-forward\\)\\.`));
  assert.deepEqual(k.paseoSays.archived, ["tree1"]);
});

test("a report that was under way when the merge began opens no new review", async (t) => {
  const k = await team(t);
  const sha = await reviewed(k), hook = slowHook(t, k);
  k.commit(k.copy().worktree!, "api/late.txt", "late");
  let go!: () => void, asked = false;
  const held = new Promise<void>((r) => (go = r));
  const ref = k.x.paseo.agents.ref.bind(k.x.paseo.agents);
  t.mock.method(k.x.paseo.agents, "ref", (id: string) => {
    const agent = ref(id);
    return { ...agent, queue: { ...agent.queue, list: async () => { if (!asked) { asked = true; await held; } return agent.queue.list(); } } };
  });
  const late = k.report("api-clone1", "A-001");
  for (let i = 0; i < 500 && !asked; i++) await new Promise((r) => setTimeout(r, 10));
  const closing = k.close("A-001");
  await hook.running();
  go();
  await assert.rejects(late, /Not taken: git is still merging/);
  hook.release();
  assert.match(await closing, new RegExp(`Merged ${sha} into develop \\(fast-forward\\)\\.`));
  assert.match(k.board().rows().find((r) => r.id === "A-001")!.status, /^done/);
});

test("a close stops waiting for a merge without stopping git, and a later close takes what it merged", async (t) => {
  const k = await team(t), wait = MERGE.wait;
  const sha = await reviewed(k), hook = slowHook(t, k);
  MERGE.wait = 100;
  t.after(() => (MERGE.wait = wait));
  await assert.rejects(k.close("A-001"), /Not closed yet: git is still merging \w+ into develop after 0.1 s/);
  await assert.rejects(k.close("A-001"), /Not closed: git is still merging/);
  assert.equal(k.board().rows().find((r) => r.id === "A-001")!.status, "reported");
  hook.release();
  for (let i = 0; i < 500 && mergingNow(k.board()); i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(await k.close("A-001"), new RegExp(`${sha} is in develop already\\.`));
});

test("Capsule stops between the merge and the archive: the next start finishes it, and nothing is merged twice", async (t) => {
  const k = await team(t);
  const sha = await reviewed(k), workspaces = k.x.paseo.workspaces as any, archive = workspaces.archive;
  workspaces.archive = async () => { throw new Error("Capsule stopped"); };
  assert.match(await k.close("A-001"), /Merged \w+ into develop/);
  assert.ok(k.copy());
  workspaces.archive = archive;
  await recoverCopies(k.hand, k.board(), false);
  assert.deepEqual([k.paseoSays.archived, k.board().copies()], [["tree1"], {}]);
  assert.equal(git(k.x.root, "rev-parse", "--short", "develop"), sha);
});

test("two clones closed one after the other: the second merges the branch in, is reviewed again, and then lands", async (t) => {
  const k = await team(t);
  await reviewed(k);
  const given = await k.assign({ seat: "web", review: "api", ask: "Change web/b.ts" }), id = /A-\d+/.exec(given)![0];
  const second = k.copy("web-clone1"), other = k.commit(second.worktree!, "web/b.ts", "y", "web-clone1", id);
  const passed = async () => {
    await k.report("web-clone1", id);
    const sub = /\[assignment: (A-\d+)/.exec(k.x.sent.filter((s) => s.to === "api").at(-1)!.text)![1];
    await k.x.call(k.x.seat("api"), "report", { assignment: sub, status: "done", result: "fine", must_fix: "none", nothing_learned: "routine" });
  };
  await passed();
  assert.match(await k.close("A-001"), /Merged/);
  await assert.rejects(k.close(id), /develop has moved[\s\S]*follow_up/);
  await k.x.call(k.sup, "assign", { seat: "web-clone1", ask: "Merge develop in", follow_up: id });
  git(second.worktree!, "merge", "-q", "--no-edit", "develop");
  await passed();
  assert.match(await k.close(id), /Merged \w+ into develop/);
  assert.equal(git(k.x.root, "show", "develop:web/b.ts"), "y");
  assert.ok(git(k.x.root, "merge-base", "--is-ancestor", other, "develop") === "");
});

test("a commit without the clone's mark is still what the review is asked to test", async (t) => {
  const { x, assign, report, copy } = await team(t);
  await assign({ review: "web" });
  const tree = copy().worktree!;
  write(join(tree, "api/new.ts"), "z");
  git(tree, "add", "--", "api/new.ts");
  git(tree, "commit", "-qm", "unmarked");
  const tip = git(tree, "rev-parse", "--short", "HEAD");
  await report("api-clone1", "A-001");
  const request = x.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(request, new RegExp(`commit ${tip} on the branch of api-clone1`));
  assert.match(request, new RegExp(`git diff develop\\.\\.\\.${tip}`));
  assert.doesNotMatch(request, /by api-clone1/);
});

test("a fix with a commit that the round does not name is reviewed as a whole", async (t) => {
  const { x, assign, report, copy, commit } = await team(t);
  await assign({ review: "web" });
  const tree = copy().worktree!, asked = () => x.sent.filter((s) => s.to === "web").at(-1)!.text;
  commit(tree, "api/new.ts", "z");
  await report("api-clone1", "A-001");
  const sub = /\[assignment: (A-\d+)/.exec(asked())![1];
  await x.call(x.seat("web"), "report", { assignment: sub, status: "done", result: "no", must_fix: [{ point: "wrong", shown: "api/new.ts:1" }], nothing_learned: "routine" });
  write(join(tree, "api/other.ts"), "code");
  git(tree, "add", "--", "api/other.ts");
  git(tree, "commit", "-qm", "unmarked");
  commit(tree, "api/new.ts", "fixed");
  await report("api-clone1", "A-001", { result: "F1: fixed", fix_size: "small" });
  assert.doesNotMatch(asked(), /only the fix/);
  assert.match(asked(), /on the branch of api-clone1/);
});

test("switched off, main detached, or without a clone: refused with the reason, and nothing is made", async (t) => {
  const off = await team(t, false);
  await assert.rejects(off.assign(), /switched off for this team\. Only the user/);
  assert.deepEqual([off.board().rows().length, off.paseoSays.created.length], [0, 0]);
  assert.match(await off.assign({ worktree: undefined }), /^A-001 started api-clone1\./);
  assert.match(off.x.sent.at(-1)!.text, /Change no product files and commit nothing/);
  assert.equal(off.paseoSays.created.length, 0);

  const on = await team(t);
  await assert.rejects(on.assign({ clone: undefined }), /worktree goes with clone/);
  await assert.rejects(on.assign({ type: "review" }), /A review changes none|A worktree is for a task/);
  git(on.x.root, "checkout", "-q", "--detach");
  await assert.rejects(on.assign(), /No branch is checked out/);
  assert.equal(on.paseoSays.created.length, 0);
});

test("report, commits, review and sources come from the worktree; the reviewed commit is the branch tip after a merge of main", async (t) => {
  const { x, assign, report, copy, commit } = await team(t);
  await assign({ review: "web", depth: "verified" });
  const tree = copy().worktree!;
  write(join(x.root, "web/b.ts"), "y");
  git(x.root, "add", "--", "web/b.ts");
  git(x.root, "commit", "-qm", "main goes on");
  const own = commit(tree, "api/new.ts", "z");
  git(tree, "merge", "-q", "--no-edit", "develop");
  const tip = git(tree, "rev-parse", "--short", "HEAD");
  await report("api-clone1", "A-001", { sources: ["api/new.ts:1"] });
  const request = x.sent.filter((s) => s.to === "web").at(-1)!.text;
  assert.match(request, new RegExp(`commits ${own}, ${tip} \\(newest ${tip}\\)`));
  assert.match(request, new RegExp(`on branch capsule/api-clone1-a-001, not in your folder[\\s\\S]*git archive ${tip}[\\s\\S]*${x.root}/\\.team`));
  const saved = readFileSync(join(x.root, ".team/out/A-001-api-clone1.md"), "utf8");
  assert.match(saved, /Changed it/);
  assert.doesNotMatch(saved, /not found/);
  assert.ok(!existsSync(join(x.root, "api/new.ts")));
});

test("closing archives a clean worktree and names the branch; nothing is merged", async (t) => {
  const { x, assign, report, close, copy, commit, paseoSays, board } = await team(t);
  await assign();
  const own = commit(copy().worktree!, "api/new.ts", "z");
  write(join(copy().worktree!, "node_modules/m/i.js"), "");
  await report("api-clone1", "A-001");
  assert.match(x.sent.filter((s) => s.to === "supervisor").at(-1)!.text, new RegExp(`${own} on branch capsule/api-clone1-a-001`));
  assert.match(await close("A-001"), /Nothing was merged: the work is on branch capsule\/api-clone1-a-001 \(1 commit not on develop\)/);
  assert.deepEqual(paseoSays.archived, ["tree1"]);
  assert.deepEqual(board().copies(), {});
  assert.equal(git(x.root, "log", "--format=%s", "-1"), "start");
});

test("anything that no commit holds keeps the worktree, and it is named; so does a refusal of Paseo", async (t) => {
  const { assign, close, copy, paseoSays } = await team(t);
  await assign();
  const tree = copy().worktree!;
  write(join(tree, "api/a.ts"), "changed");
  write(join(tree, "api/untracked.ts"), "u");
  write(join(tree, "debug.log"), "ignored");
  const reply = await close("A-001", "cancelled");
  assert.deepEqual(paseoSays.archived, []);
  assert.ok(existsSync(join(tree, "debug.log")));
  assert.match(reply, /is kept, as it has files that no commit holds:/);
  for (const f of ["api/a.ts", "api/untracked.ts", "debug.log"]) assert.ok(reply.includes(f), f);

  paseoSays.refuse = "it is busy";
  await assign();
  assert.match(await close("A-002", "cancelled"), /Paseo did not archive it \(it is busy\)/);
});

test("deactivating the member ends its worktree clone the same way", async (t) => {
  const { hand, board, assign, paseoSays } = await team(t);
  await assign();
  await endCopies(hand, board(), "api", "api was deactivated");
  assert.deepEqual(paseoSays.archived, ["tree1"]);
  assert.deepEqual(board().copies(), {});
});

test("a worktree clone is never started in the main folder: not after its workspace was archived, nor after a restart", async (t) => {
  const { x, hand, board, assign, copy, commit, told, spaces, paseoSays } = await team(t);
  await assign();
  const clone = x.seat("api-clone1");
  commit(copy().worktree!, "api/new.ts", "z");
  const id = clone.id;
  // The user archives the workspace while it works: Paseo takes the chat and the folder.
  clone.archivedAt = new Date().toISOString();
  git(x.root, "worktree", "remove", "--force", spaces.get("tree1")!.directory);
  spaces.get("tree1")!.archived = true;
  await copyArchived(hand, board(), "api-clone1", id, false);
  await settle();
  assert.match(told(), /has no chat[\s\S]*on branch capsule\/api-clone1-a-001 \(1 commit not on develop\)/);
  assert.match(board().rows()[0].status, /^(?!closed|done|cancelled)/);

  const inMain = () => [...x.agents.values()].filter((a) => a.metadata[IDENTITY].seat === "api-clone1" && !a.archivedAt);
  const again = () => assign({ seat: "api-clone1", clone: undefined, worktree: undefined, follow_up: "A-001" });
  await assert.rejects(again(), /no worktree to start in: it was archived/);
  assert.equal(inMain().length, 0);

  // As after a reload: a plugin that remembers nothing.
  x.restart();
  await recoverCopies(hand, board(), false);
  await assert.rejects(again(), /no worktree to start in/);
  assert.equal(inMain().length, 0);
  assert.equal(paseoSays.created.length, 1);
  await x.call(x.seat("supervisor"), "close", { assignment: "A-001", outcome: "cancelled", note: "ok", nothing_learned: "routine" });
  assert.deepEqual(board().copies(), {});
});

test("an assignment that waits for another makes its worktree only when it starts", async (t) => {
  const { x, assign, close, report, paseoSays } = await team(t);
  await x.call(x.seat("supervisor"), "assign", { seat: "web", summary: "First", ask: "Go" });
  assert.match(await assign({ after: ["A-001"] }), /A-002/);
  assert.equal(paseoSays.created.length, 0);
  await report("web", "A-001");
  await close("A-001");
  await settle();
  assert.equal(paseoSays.created.length, 1);
  assert.equal(paseoSays.created[0].source.refName, "refs/heads/develop");
  assert.ok(x.seat("api-clone1"));
});

test("a branch left by an earlier try is kept and named", async (t) => {
  const { x, assign, copy } = await team(t);
  git(x.root, "branch", "capsule/api-clone1-a-001");
  assert.match(await assign(), /branch capsule\/api-clone1-a-001 is left from an earlier try/i);
  assert.equal(copy().branch, "capsule/api-clone1-a-001-2");
});

test("with the switch on, a clone without worktree works in the main folder as usual", async (t) => {
  const { assign, copy, paseoSays } = await team(t);
  await assign({ worktree: undefined });
  assert.deepEqual([copy().into, copy().workspace, copy().worktree, paseoSays.created.length], [undefined, undefined, undefined, 0]);
});


test("the user's switch writes only [limits] worktrees, and the supervisor is told", async (t) => {
  const { x, board, assign } = await team(t, false);
  const toml = join(x.root, ".team/team.toml"), read = () => readFileSync(toml, "utf8");
  const note = () => (JSON.parse(readFileSync(join(x.root, ".team/run/staff.json"), "utf8")).tell?.supervisor ?? []).join("\n");
  const others = read().replace(/\n\[limits\][\s\S]*?(?=\n\[|$)/, "");
  assert.doesNotMatch(others, /\[limits\]/);
  for (const before of [others, `# mine\n${others}\n[limits] # the user's\nmembers = 3 # no more\n# keep\ncopies = 1\n`]) {
    writeFileSync(toml, before);
    assert.deepEqual([readSettings(board()).worktrees, readSettings(board()).worktreesNo], [false, ""]);
    saveSettings(board(), { worktrees: false });
    assert.equal(read(), before, "off is what it was");
    const plain = (text: string) => JSON.parse(JSON.stringify(parse(text)));
    const was = plain(before);
    saveSettings(board(), { worktrees: true });
    assert.equal(readSettings(board()).worktrees, true);
    assert.deepEqual(plain(read()), { ...was, limits: { ...was.limits, worktrees: true } });
    for (const line of before.split("\n")) assert.ok(read().includes(line), line);
    assert.match(note(), /switched clones with their own worktree on/);
    saveSettings(board(), { worktrees: false });
    assert.deepEqual(plain(read()), { ...was, limits: { ...was.limits, worktrees: false } });
    assert.match(note(), /worktree off/);
    assert.doesNotMatch(note(), /worktree on/);
    await assert.rejects(assign(), /switched off for this team/);
  }
  saveSettings(board(), { worktrees: true });
  assert.match(await assign(), /api-clone1/);
});

test("the switch saves the same entry however team.toml spells the limits table", async (t) => {
  const { x, board } = await team(t, false);
  const toml = join(x.root, ".team/team.toml"), read = () => readFileSync(toml, "utf8");
  const others = read().replace(/\n\[limits\][\s\S]*?(?=\n\[|$)/, "");
  const plain = (text: string) => JSON.parse(JSON.stringify(parse(text)));
  const table = (head: string) => `${others}\n${head} # keep\nworktrees = false # keep this too\ncopies = 2\n`;
  const above = (line: string) => `${line} # keep\n${others}`;
  for (const before of [
    table(`["limits"]`), table(`[ 'limits' ]`),
    above("limits = { copies = 2 }"), above("limits = { copies = 2, worktrees = false, members = 3 }"), above(`limits = { models = ["a}", "b,"], worktrees = false }`), above("limits = {}"),
    above("limits.copies = 2"), above("limits.worktrees = false\nlimits.copies = 2"),
  ]) {
    writeFileSync(toml, before);
    const was = plain(before);
    for (const on of [true, false, true]) {
      saveSettings(board(), { worktrees: on });
      assert.deepEqual(plain(read()), { ...was, limits: { ...was.limits, worktrees: on } }, before);
      for (const note of before.match(/# keep[^\n]*/g) ?? []) assert.ok(read().includes(note), before);
    }
  }
});

test("outside the main folder of a git repository the switch says why, and cannot be switched on", async (t) => {
  const x = setUp(t);
  await x.create();
  rmSync(join(x.root, ".git"), { recursive: true, force: true });
  const board = openTeam(x.root)!;
  assert.match(readSettings(board).worktreesNo!, /not the main folder of a git repository/);
  assert.throws(() => saveSettings(board, { worktrees: true }), /not the main folder of a git repository/);
  assert.equal(readSettings(board).worktrees, false);
});

test("switched off while a worktree clone is open: it goes on, is judged from its worktree, and is merged and taken down at close", async (t) => {
  const k = await team(t);
  await k.assign({ review: "web" });
  const tree = k.copy().worktree!;
  saveSettings(k.board(), { worktrees: false });
  assert.equal(worktreeOf(k.board(), "api-clone1", tree)?.root, tree);
  await k.x.call(k.sup, "assign", { seat: "api-clone1", summary: "More", ask: "Go on", follow_up: "A-001" });
  const sha = k.commit(tree, "api/new.ts", "z");
  await k.report("api-clone1", "A-001");
  await verdict(k);
  assert.match(await k.close("A-001"), new RegExp(`Merged ${sha} into develop`));
  assert.ok(existsSync(join(k.x.root, "api/new.ts")));
  assert.deepEqual(k.paseoSays.archived, ["tree1"]);
  await assert.rejects(k.assign(), /switched off/);
});
