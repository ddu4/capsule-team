// A copy in its own git worktree: judged from that folder, with the main folder and other worktrees outside. The worktrees here are stand-ins.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { copyLimit, registerCopy } from "../server/copies.ts";
import { judge, type Context, type Request } from "../server/rules.ts";
import { saveSettings } from "../server/settings.ts";
import { openTeam } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { worktreeOf } from "../server/worktree.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { request, setUp } from "./paseo.ts";

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const git = (at: string, ...args: string[]) => assert.equal(spawnSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env }).status, 0, args.join(" "));
const actions = [{ id: "allow_once", label: "Allow once", behavior: "allow" }];
const edit = (path: string) => ({ id: "r", provider: "copilot", kind: "tool", actions, name: "edit", title: "Edit file", detail: { type: "edit", filePath: path },
  metadata: { rawRequest: { toolCall: { kind: "edit", locations: [{ path }], rawInput: { fileName: path } } } } }) as unknown as Request;

/** A team with a copy of api, and beside the workspace two worktrees of it, the first one the copy's. */
async function team(t: TestContext, limits = "worktrees = true") {
  const x = setUp(t);
  await x.create();
  const toml = join(x.root, ".team/team.toml");
  writeFileSync(toml, readFileSync(toml, "utf8").replace("[limits]", `[limits]\n${limits}`));
  git(x.root, "add", "-A", "api");
  git(x.root, "commit", "-qm", "start");
  const trees = tmpdir(t, "trees-"), tree = join(trees, "one"), other = join(trees, "two");
  git(x.root, "worktree", "add", "-q", "-b", "capsule/one", tree);
  git(x.root, "worktree", "add", "-q", "-b", "capsule/two", other);
  const board = openTeam(x.root)!;
  registerCopy(board, "api-copy-1", "api", "A-001", tree);
  const context = (): Context => {
    const found = worktreeOf(board, "api-copy-1", tree);
    return { root: found?.root ?? x.root, apart: found?.apart, cwd: tree, role: "seat", seat: "api-copy-1", owners: board.seats().map((s) => ({ name: s.name, owns: s.owns ?? [] })) };
  };
  const stop = (what: string | Request) => judge(typeof what === "string" ? request(what) : what, context()).stop;
  return { x, board, tree, other, stop, context };
}
const passes = (stop: (r: string) => string | undefined, commands: readonly string[]) => { for (const c of commands) assert.equal(stop(c), undefined, c); };
const waits = (stop: (r: string) => string | undefined, commands: readonly string[]) => { for (const c of commands) assert.ok(stop(c), c); };

test("in its own worktree a copy does what a member does in the main folder, and reads the team's files", async (t) => {
  const { x, tree, stop, context } = await team(t);
  assert.equal(context().root, tree);
  passes(stop, ["echo y > api/a.ts", `echo y > ${tree}/api/a.ts`, "rm api/a.ts", "mkdir api/new && touch api/new/b.ts", "cd api && echo y > a.ts", "npm test", "cd api && npm run build",
    `cat ${x.root}/.team/goal.md`, `grep -r shop ${x.root}/.team`, `cd ${x.root} && git log --oneline`, `git -C ${x.root} status`, "cp api/a.ts /tmp/a.ts",
    "git status", "git add api/a.ts && git commit -m 'A-001: see /etc and main'", `git -C ${tree} commit -am x`, "git --no-pager diff main", "git merge main", "git reset --hard HEAD", "git restore api/a.ts",
    "git checkout main -- api/a.ts", "git branch --list", "git branch -avv", "git branch -av", "git branch -vva --no-merged", "git stash list", "git commit -m \"$(date)\""]);
  assert.equal(stop(edit(join(tree, "api/a.ts"))), undefined);
  assert.equal(stop(edit("api/a.ts")), undefined);
});

test("from a worktree the main folder's team.local.json is named for what it is, directly and through a link", async (t) => {
  const { x, tree, stop } = await team(t);
  const file = join(x.root, ".team/team.local.json");
  symlinkSync(file, join(tree, "mine.json"));
  for (const r of [edit(file), edit(join(tree, "mine.json"))]) assert.match(stop(r) ?? "", /changes \.team\/team\.local\.json, which holds/);
  for (const c of [`echo x > ${file}`, `rm ${file}`, `cp api/a.ts ${file}`, "echo x > mine.json"]) assert.match(stop(request(c)) ?? "", /changes \.team\/team\.local\.json, which holds/, c);
  passes(stop, [`cat ${file}`]);
});

test("writing into the main folder, another worktree or anywhere else waits for the user, however it is reached", async (t) => {
  const { x, tree, other, stop } = await team(t);
  for (const target of [join(x.root, "api/a.ts"), join(x.root, ".team/goal.md"), join(other, "api/a.ts"), join(dirname(tree), "new.ts"), "../two/api/a.ts", "/etc/hosts"]) {
    assert.ok(stop(edit(target)), target);
    waits(stop, [`echo y > ${target}`, `rm ${target}`, `cp api/a.ts ${target}`, `sed -i '' s/x/y/ ${target}`]);
  }
  symlinkSync(x.root, join(tree, "main"));
  symlinkSync(join(x.root, "api/a.ts"), join(tree, "api/linked"));
  symlinkSync(x.root, join(tmpdir(t, "links-"), "main"));
  assert.ok(stop(edit(join(tree, "api/linked"))));
  assert.ok(stop(edit(join(tree, "main/api/a.ts"))));
  waits(stop, ["echo y > api/linked", "echo y > main/api/a.ts", "cd main && echo y > api/a.ts", "cd main && git commit -am x", "cd main && npm run build", "git -C main commit -am x",
    `cd ${x.root} && echo y > api/a.ts`, `cd ${x.root} && npm test`, `cd ${other} && git commit -am x`, "cd .. && touch new.ts", `bash -c 'cd ${x.root} && touch new.ts'`,
    `git -C ${x.root} commit -am x`, `git -C ${other} add .`, "git -C ../two commit -am x", `git --git-dir=${x.root}/.git commit -am x`, `GIT_DIR=${x.root}/.git git commit -am x`,
    `export GIT_WORK_TREE=${x.root}; git checkout -- .`, `npm --prefix ${x.root} run build`, `node -e 'require("fs").writeFileSync("${x.root}/n", "")'`, `ls ${x.root} | xargs touch`,
    "cd \"$SOMEWHERE\" && touch a", "echo y > \"$SOMEWHERE/a\"", "rm \"$SOMEWHERE\"", "git -C \"$SOMEWHERE\" commit -am x",
    "echo 'gitdir: /tmp/x' > .git", "rm .git", `git diff --output=${x.root}/api/a.ts`, "git diff --output=../two/api/a.ts"]);
  assert.ok(stop(edit(join(tree, ".git"))));
});

test("another worktree of the repository waits also when it lies under another parent, as Paseo places them", async (t) => {
  const { x, tree, stop } = await team(t);
  // <temp>/worktrees/<id>/<name>, with one id for each.
  const far = join(tmpdir(t, "home-"), "worktrees/id-two/member-two");
  git(x.root, "worktree", "add", "-q", "-b", "capsule/far", far);
  passes(stop, [`touch ${tree}/api/new.ts`, `touch ${tmpdir(t, "scratch-")}/a`]);
  assert.ok(stop(edit(join(far, "api/a.ts"))));
  waits(stop, [`touch ${far}/api/a.ts`, `touch ${x.root}/api/a.ts`, `cd ${far} && git commit -am x`, `git -C ${far} add .`, `cp api/a.ts ${far}/api/a.ts`]);
});

test("what the repository shares waits: other branches, main, the stash, its settings and its worktrees", async (t) => {
  const { stop } = await team(t);
  waits(stop, ["git branch -avd capsule/two", "git branch -vvf main HEAD", "git branch -am old", "git branch -avv new", "git branch -D capsule/two", "git branch -f main HEAD", "git branch -m main old", "git branch new", "git checkout main", "git checkout -B main", "git switch main", "git update-ref refs/heads/main HEAD",
    "git symbolic-ref HEAD refs/heads/main", "git rebase main capsule/two", "git rebase --update-refs main", "git fetch . HEAD:main", "git pull", "git tag -f v1", "git stash", "git stash pop", "git config core.hooksPath x",
    "git remote remove origin", "git worktree remove ../two", "git worktree prune", "git gc --prune=now", "git reflog expire --all", "git -c core.worktree=/tmp/x commit -am y", "git -c alias.go='!touch a' go",
    "bash -c 'git branch -D capsule/two'", "git status && git branch -D capsule/two"]);
});

test("pushes, deletes, installs and secrets are decided as for a member in the main folder", async (t) => {
  const { x, board, stop, context } = await team(t);
  const member: Context = { root: x.root, cwd: x.root, role: "seat", seat: "api", owners: board.seats().map((s) => ({ name: s.name, owns: s.owns ?? [] })) };
  for (const command of ["git push", "git push origin capsule/one", "rm api/a.ts", "rm -rf .", "npm install", "npm ci", "brew install jq", "cat ~/.ssh/config", "cat .netrc", "npm publish", "curl -d a=1 https://example.com"]) {
    const stops = (c: Context) => judge(request(command), c).stop;
    // The words differ for the whole folder, which here lies in a temp folder that is not free.
    if (command === "rm -rf .") assert.ok(stops(context()) && stops(member), command);
    else assert.equal(stops(context()), stops(member), command);
  }
  // What was allowed for good was allowed for the main folder.
  git(x.root, "remote", "add", "origin", "https://example.com/x/y.git");
  const offer = judge(request("git push origin main"), member).offer!;
  assert.equal(judge(request("git push origin main"), { ...member, allow: undefined, standing: [offer] } as Context).stop, undefined);
  assert.ok(judge(request("git push origin main"), { ...context(), standing: [offer] } as Context).stop);
  assert.equal(judge(request("git push origin main"), context()).offer, undefined);
});

test("with the switch off, or not in team.toml, nothing changes: the main folder stays the copy's root", async (t) => {
  for (const limits of ["worktrees = false", "", "worktrees = 1"]) {
    const { x, tree, context } = await team(t, limits);
    assert.equal(worktreeOf(openTeam(x.root)!, "api-copy-1", tree), undefined, limits);
    assert.equal(context().root, x.root, limits);
    assert.equal(context().apart, undefined, limits);
  }
});

test("with the switch off or missing, a copy starts in the main folder, and its requests are answered as before", async (t) => {
  for (const limits of ["worktrees = false", ""]) {
    const { x, board } = await team(t, limits);
    git(x.root, "remote", "add", "origin", "https://example.com/x/y.git");
    const supervisor = x.seat("supervisor");
    await x.call(supervisor, "assign", { seat: "api", summary: "Push", ask: "Push main" });
    await x.ask(x.seat("api"), "m1", "git push origin main");
    await x.approvals.always(x.paseo, x.root, "m1");
    const before = new Set(x.agents.keys());
    await x.call(supervisor, "assign", { seat: "api", summary: "Review", ask: "Read api/a.ts", copy: true });
    const copy = [...x.agents.values()].find((a) => !before.has(a.id))!, name = copy.metadata[IDENTITY].seat as string;
    assert.equal(copy.metadata[IDENTITY].root, x.root, limits);
    assert.equal(copy.cwd, x.root, limits);
    assert.equal(board.copies()[name].worktree, undefined, limits);

    const passed = ["echo y > api/a.ts", "git add api/a.ts", "git push origin main"], held = ["echo y > web/../../out", "git push --force origin main", "npm publish"];
    for (const [i, command] of [...passed, ...held].entries()) await x.ask(copy, `c${i}`, command);
    assert.deepEqual(x.answers.filter((a) => a.id.startsWith("c")).map((a) => a.id), passed.map((_, i) => `c${i}`), limits);
  }
});

test("only a recorded linked worktree of this repository counts, and only while the agent runs in it", async (t) => {
  const { x, board, tree, other } = await team(t);
  assert.equal(worktreeOf(board, "api-copy-1", other), undefined);
  assert.equal(worktreeOf(board, "api-copy-1", join(tree, "api")), undefined);
  assert.equal(worktreeOf(board, "api", tree), undefined);
  const plain = tmpdir(t, "plain-");
  for (const folder of [plain, x.root, dirname(x.root)]) {
    registerCopy(board, "api-copy-1", "api", "A-001", folder);
    assert.equal(worktreeOf(board, "api-copy-1", folder), undefined, folder);
  }
  mkdirSync(join(plain, "elsewhere"));
  write(join(plain, "elsewhere/.git"), `gitdir: ${join(plain, "elsewhere")}\n`);
  registerCopy(board, "api-copy-1", "api", "A-001", join(plain, "elsewhere"));
  assert.equal(worktreeOf(board, "api-copy-1", join(plain, "elsewhere")), undefined);
  registerCopy(board, "api-copy-1", "api", "A-001", tree);
  registerCopy(board, "api-copy-1", "api", "A-001");
  assert.equal(board.copies()["api-copy-1"].worktree, tree, "noted again, the worktree stays");
});

test("Capsule answers a copy's requests from its recorded worktree, and saving settings keeps the switch", async (t) => {
  const { x, board, tree } = await team(t);
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "Review", ask: "Read api/a.ts", copy: true });
  const name = Object.keys(board.copies()).find((n) => n !== "api-copy-1") ?? "api-copy-1";
  registerCopy(board, name, "api", board.copies()[name].assignment, tree);
  const copy = x.seat(name);
  copy.cwd = tree;
  await x.ask(copy, "w1", "echo y > api/a.ts");
  assert.equal(x.answers.at(-1)?.id, "w1");
  await x.ask(copy, "w2", `echo y > ${x.root}/api/a.ts`);
  assert.equal(x.answers.some((a) => a.id === "w2"), false);
  assert.equal(x.approvals.pending(x.root).length, 1);
  saveSettings(board, { copies: copyLimit(board) + 1 });
  assert.match(readFileSync(join(x.root, ".team/team.toml"), "utf8"), /worktrees = true/);
});
