import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ownsMatch } from "../server/core/owns.ts";
import { narrowed } from "../server/origin.ts";
import { describe, judge, PATH_TITLE, type Context, type Request } from "../server/rules.ts";
import { exactFile } from "../server/scope.ts";
import { TOOL_NAMES } from "../shared/team.ts";

// Shapes recorded from Copilot 1.0.130 through Paseo 0.22.1.
const actions = [{ id: "allow_once", label: "Allow once", behavior: "allow" }, { id: "allow_always", label: "Always allow", behavior: "allow" }];
const base = { id: "r", provider: "copilot", kind: "tool", actions };
const shell = (command: string) => ({ ...base, name: "execute", title: command, detail: { type: "shell", command },
  metadata: { toolCallId: "t1", rawRequest: { toolCall: { kind: "execute", rawInput: { command, commands: [command.split(" ")[0]] } } } } }) as unknown as Request;
const edit = (path: string) => ({ ...base, name: "edit", title: "Edit file", detail: { type: "edit", filePath: path },
  metadata: { toolCallId: "t1", rawRequest: { toolCall: { kind: "edit", locations: [{ path }], rawInput: { fileName: path } } } } }) as unknown as Request;
const paths = (name: string, path: string, toolCallId = "t1") => ({ ...base, name, title: PATH_TITLE, detail: { type: "read", filePath: path },
  metadata: { toolCallId, rawRequest: { toolCall: { kind: "read", locations: [{ path }], rawInput: { path } } } } }) as unknown as Request;

function setUp(t: TestContext, more: Partial<Context> = {}) {
  // Not in the temp folder: commands may always use that.
  const top = mkdtempSync(join(import.meta.dirname, ".tmp-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const root = join(top, "repo"), docs = join(top, "docs");
  for (const d of ["api/src", "web", ".git", ".github"]) mkdirSync(join(root, d), { recursive: true });
  mkdirSync(docs);
  writeFileSync(join(docs, "a.md"), "x");
  writeFileSync(join(root, "api/a.ts"), "x");
  symlinkSync("/etc", join(root, "api/link"));
  const context: Context = { root, cwd: root, role: "seat", seat: "api",
    owners: [{ name: "api", owns: ["api/**"] }, { name: "web", owns: ["web/**"] }], ...more };
  return { root, docs, context, stop: (r: Request) => judge(r, context).stop, worth: (r: Request) => judge(r, context).worth };
}

test("a change of .team/team.toml waits for the user, from the edit tool and the shell; reading it does not", (t) => {
  const { root, stop, context } = setUp(t);
  const file = join(root, ".team/team.toml");
  mkdirSync(join(root, ".team"), { recursive: true });
  writeFileSync(file, "x");
  for (const role of ["seat", "supervisor"] as const) for (const r of [edit(file), shell("sed -i 's/1/9/' .team/team.toml"), shell("printf 'x' >> .team/team.toml"), shell("cp api/a.ts .team/team.toml"), shell("rm .team/team.toml")]) {
    assert.match(judge(r, { ...context, role, seat: role === "seat" ? "api" : "supervisor" }).stop!, /changes \.team\/team\.toml/, `${role} ${r.title}`);
  }
  for (const r of [shell("cat .team/team.toml"), paths("read", file), shell("echo x > api/team.toml")]) assert.equal(stop(r), undefined, r.title);
  assert.match(stop(edit(join(root, ".team/rules.md")))!, /changes \.team\/rules\.md/);
});

test("a copy or move into .team that brings a team.toml waits for the user; other copies pass", (t) => {
  const { root, stop } = setUp(t);
  mkdirSync(join(root, ".team/out"), { recursive: true });
  for (const c of ["cp bak/team.toml .team/", "cp bak/team.toml .team", "mv team.toml .team/", "cp -r bak/. .team/", "cp -R bak/ .team", "cp bak/* .team/", "cp -t .team bak/team.toml", "cp -r bak/.team .",
    "rsync -a bak/ .team/", "ditto bak .team", "cd .team && mv ../bak/team.toml .",
    "cp bak/[st]eam.toml .team/", "cp bak/[!b]eam.toml .team/", "cp bak/tea[k-n].toml .team/"]) assert.match(stop(shell(c)) ?? "", /changes \.team\/team\.toml/, c);
  for (const c of ["cp api/a.ts .team/", "cp .team/team.toml bak/", "cp .team/team.toml .", "cp -r .team bak/", "cp -r api/. .team/out/", "mv team.toml api/", "cp bak/team.toml .team/out/",
    "cp bak/[bl]eam.toml .team/", "cp bak/[!t]eam.toml .team/", "cp bak/tea[a-c].toml .team/"]) assert.equal(stop(shell(c)), undefined, c);
  assert.match(stop(shell("cp bak/*.md .team/"))!, /changes \.team\/rules\.md/);
});

test("what Capsule keeps of the team, team.local.json and .team/run, changes only with the user; reading it does not wait", (t) => {
  const { root, stop, context } = setUp(t);
  const file = join(root, ".team/team.local.json");
  mkdirSync(join(root, ".team/run"), { recursive: true });
  writeFileSync(file, "x");
  symlinkSync(file, join(root, "api/own.json"));
  symlinkSync(join(root, ".team/run"), join(root, "api/state"));
  const changing = ["sed -i 's/1/9/' .team/team.local.json", "printf 'x' >> .team/team.local.json", "echo x > .team/Team.Local.JSON", "echo x > api/own.json", "cp api/a.ts .team/team.local.json", "cp bak/team.local.json .team/",
    "cp -r bak/. .team/", "cp -r bak/.team .", "mv .team/team.local.json api/", "mv api/a.ts .team/team.local.json", "mv .team old", "rm .team/team.local.json", "rm .team/*.json", "tee .team/team.local.json < api/a.ts",
    "git checkout -- .team/team.local.json"];
  const records = ["echo x > .team/run/gates.json", "rm -rf .team/run", "cp api/a.ts .team/run/", "cp -r bak/run .team/", "mv .team/run old", "sed -i d .team/run/permissions.jsonl", "rm api/state/gates.json"];
  for (const role of ["seat", "supervisor"] as const) {
    const at = { ...context, role, seat: role === "seat" ? "api" : "supervisor" };
    for (const r of [edit(file), edit(join(root, "api/own.json")), ...changing.map(shell)]) assert.match(judge(r, at).stop ?? "", /changes \.team\/team\.(local\.json|toml)/, `${role} ${r.title}`);
    for (const r of [edit(join(root, ".team/run/gates.json")), ...records.map(shell)]) assert.match(judge(r, at).stop ?? "", /Capsule's own records/, `${role} ${r.title}`);
  }
  for (const r of [shell("cat .team/team.local.json"), shell("grep standing .team/team.local.json"), shell("git status .team/team.local.json"), shell("git diff .team/team.local.json"), paths("read", file),
    shell("cp .team/team.local.json bak/"), shell("cat .team/run/gates.json"), shell("mv .team/out/a.md api/"), shell("echo x > api/team.local.json"), shell("mkdir -p api/run && echo x > api/run/a.json"), shell("echo x > 'api/[a\nb]'")]) assert.equal(stop(r), undefined, r.title);
});

test("cleaning, deleting what find finds and unpacking count where they reach the team's files, and only there", (t) => {
  const { root, stop } = setUp(t);
  for (const d of [".team/run/a", ".team/out", ".m0/x", "web/build"]) mkdirSync(join(root, d), { recursive: true });
  for (const f of [".team/team.toml", ".team/team.local.json", ".team/run/gates.json", ".team/run/a/log.jsonl", ".team/out/a.md"]) writeFileSync(join(root, f), "x");
  const reaching = ["git clean -fdx", "git clean -xdf", "git clean -fdX", "git -C web clean -fdx ..", "cd web && git clean -fdx -- ..", "git clean -fx .team",
    "find .team -name '*.json' -delete", "find . -name '*.json' -delete", "find . -type f -delete", "find . -delete", "find .team/run -mindepth 1 -delete", "find . -mtime +1 -name 'g*' -delete",
    "find .team/run -type f | xargs rm", "find . -name '*.jsonl' -print0 | xargs -0 rm -f", "find .team/run -type f -exec rm {} +", "cd .team/run && find . -type f | xargs rm",
    "tar -xf a.tar -C .team", "tar xzf a.tgz -C .team/run", "cd .team && tar -xf ../a.tar", "tar -xf a.tar .team/team.toml", "unzip a.zip -d .team", "unzip -o a.zip -d .team/run/a", "unzip a.zip .team/team.local.json", "bsdtar -x -f a.tar --directory=.team"];
  for (const command of reaching) assert.match(stop(shell(command)) ?? "passes", /\.team/, command);
  for (const command of ["git clean -n -dx", "git clean -ndx", "git clean --dry-run -fdx", "git clean -fd", "git clean -fx", "git clean -fdx web", "cd web && git clean -fdx", "git clean -fdx -e .team", "git clean -fdX -e /.team/",
    "find . -name '*.pyc' -delete", "find . -name .DS_Store -delete", "find . -type d -empty -delete", "find . -maxdepth 1 -name '*.json' -delete", "find web -delete", "find . -name '*.json' -not -path './.team/*' -delete", "find . -path ./.team -prune -o -name '*.json' -exec rm {} +",
    "find . -type d -name __pycache__ -exec rm -rf {} +", "find . \\( -name '*.pyc' -o -name '*.pyo' \\) -delete", "find .team -name '*.json'", "find . -name '*.pyc' | xargs rm", "find .team/out -name '*.md' -delete",
    "tar -xf a.tar", "tar -xf a.tar -C .m0/x", "unzip a.zip -d .m0/x", "unzip a.zip", "unzip -l a.zip -d .team", "tar -tf a.tar -C .team", "tar -czf .m0/x/a.tgz .team", "tar -xf .team/out/a.tar -C .m0/x"]) assert.equal(stop(shell(command)), undefined, command);
});

test("the team's own files are reached by no other name either: a hard link, other case, a pattern", (t) => {
  const { root, stop } = setUp(t);
  mkdirSync(join(root, ".team/run"), { recursive: true });
  for (const command of ["rm -rf .TEAM", "rm -r .Team/", "rm -rf .GIT"]) assert.match(stop(shell(command)) ?? "passes", /deletes the whole workspace or its git or team records/, command);
  writeFileSync(join(root, ".team/team.local.json"), "x");
  writeFileSync(join(root, ".team/run/gates.json"), "x");
  linkSync(join(root, ".team/team.local.json"), join(root, "api/alias.json"));
  linkSync(join(root, ".team/run/gates.json"), join(root, "api/gates.json"));
  linkSync(join(root, "api/a.ts"), join(root, "api/twin.ts"));
  assert.match(stop(edit(join(root, "api/alias.json"))) ?? "", /team\.local\.json/);
  assert.match(stop(edit(join(root, "api/gates.json"))) ?? "", /own records/);
  for (const c of ["echo x > api/alias.json", "sed -i d api/gates.json", "ln .team/team.local.json api/b.json", "ln .team/team.local.json", "link .team/team.local.json api/b.json", "cp -l .team/team.local.json api/b.json", "cp -al .team api/copy",
    "cp bak/Team.Local.JSON .team/", "mv bak/TEAM.TOML .team", "cp -r bak/.Team .", "echo x > .TEAM/team.local.json", "rm .Te*/team.local.json", "rm -rf .team/r*", "sed -i d .team/ru?/gates.json", "echo x > .team/[r]un/gates.json"])
    assert.ok(stop(shell(c)), c);
  for (const c of ["cat api/alias.json", "cp .team/team.local.json api/b.json", "ln -s ../.team/team.local.json api/c.json", "cat .team/r*/gates.json", "echo x > api/twin.ts", "rm .team/out/r*", "rm */team.toml"])
    assert.equal(stop(shell(c)), undefined, c);
});

test("edits: inside the workspace they pass, outside, through a link that leads out, and in secrets they wait", (t) => {
  const { root, docs, stop, worth } = setUp(t);
  for (const f of ["api/a.ts", "api/new/deep/b.ts", "README.md", ".github/workflows/ci.yml"]) assert.deepEqual([stop(edit(join(root, f))), worth(edit(join(root, f)))], [undefined, undefined], f);
  assert.equal(worth(edit(join(root, "web/x.ts"))), "changes web/x.ts, which web owns");
  assert.match(stop(edit(join(docs, "a.md")))!, /outside the workspace/);
  assert.match(stop(edit(join(root, "api/link/passwd")))!, /outside the workspace/);
  assert.match(stop(shell("echo x > api/link/passwd"))!, /outside the workspace/);
  assert.equal(stop(shell("rm api/link")), undefined, "the link itself");
  assert.match(stop(edit(join(root, "api/.env")))!, /secrets/);
});

test("Copilot's question about places outside gets the answer of its command", (t) => {
  const { stop, docs } = setUp(t), file = join(docs, "a.md");
  const asks = (command: string, path: string) => stop({ ...shell(command), title: PATH_TITLE, metadata: { toolCallId: "t9", rawRequest: { toolCall: { kind: "read", rawInput: { path } } } } } as unknown as Request);
  assert.equal(stop(paths("read", file)), undefined);
  assert.equal(asks(`npm test; cat ${file}`, file), undefined);
  assert.match(asks(`cat ${file} > ${docs}/b.md`, file)!, /b\.md, which is outside/);
  assert.match(asks("cat x", join(homedir(), ".ssh/config"))!, /keys/);
  // Copilot can name the home folder, in case the first cd does not happen.
  assert.equal(asks("mkdir -p api/ui && cd api/ui && (ls x || ls y); cd ../..; git status --short | head", `${homedir()}, ${join(homedir(), "status")}`), undefined);
});

test("people see what a request does, and all of it", (t) => {
  const { root } = setUp(t);
  const commit = shell(`cd ${root} && git add ${root}/api/a.ts && git push`) as any;
  commit.metadata.rawRequest.toolCall.rawInput.commands = ["git add", "git push"];
  assert.deepEqual(describe(commit, root), { title: "wants to run git add and git push", what: "git add api/a.ts && git push" });
  assert.deepEqual(describe(edit(join(root, "web/x.ts")), root), { title: "wants to edit web/x.ts", what: "web/x.ts" });
  assert.equal(describe(shell(`echo ${"a ".repeat(3000)}`), root).what.length, 6005, "never cut");
});

test("questions and unknown shapes wait for the user, and so do tools that reach further", (t) => {
  const { stop } = setUp(t);
  const mcp = (server: string, tool: string) => ({ ...base, name: "other", mcp: { server, tool } }) as unknown as Request;
  for (const r of [mcp("paseo", "report"), mcp("paseo", "list_agents"), mcp("other", "search")]) assert.equal(stop(r), undefined);
  for (const r of [mcp("paseo", "archive_agent"), mcp("mail", "send_message"), { ...shell("npm test"), kind: "question" } as Request, { ...shell("npm test"), actions: [actions[1]] } as Request, { ...shell("x"), detail: undefined } as Request]) assert.ok(stop(r));
});

test("a tool of another plugin, which arrives as Paseo's, stops when its name reaches further", (t) => {
  const { context } = setUp(t);
  const paseo = (tool: string) => judge({ ...base, name: "other", mcp: { server: "paseo", tool } } as unknown as Request, context);
  for (const tool of ["post_message", "publish_x", "deploy_x", "upload_x"]) assert.match(paseo(tool).stop!, /reach beyond this machine/, tool);
  assert.deepEqual(paseo("get_post"), {});
  // A name that only reads passes here as from any other server, also when it holds a word of change.
  for (const tool of ["get_post_updates", "list_deleted_drafts", "get_install_status", "search_messages_sent", "deploy_status"]) assert.deepEqual(paseo(tool), {}, tool);
  for (const tool of TOOL_NAMES) assert.deepEqual(paseo(tool), {}, tool);
  // Paseo's own tools, as before: these change what it runs, three are declined (below), the rest pass.
  const stopped = ["archive_agent", "archive_workspace", "cancel_agent", "delete_heartbeat", "delete_schedule", "kill_agent", "kill_terminal", "send_terminal_keys", "stop_workspace_script", "update_agent", "update_schedule", "update_workspace"];
  for (const tool of stopped) assert.match(paseo(tool).stop!, /your own Paseo/, tool);
  for (const tool of ["capture_terminal", "get_agent_activity", "get_agent_status", "inspect_provider", "inspect_schedule", "inspect_workspace",
    "list_agent_subscriptions", "list_agents", "list_hosts", "list_models", "list_pending_permissions", "list_profiles", "list_providers", "list_schedules", "list_terminals", "list_workspace_scripts", "list_workspaces", "pause_schedule",
    "rename_workspace", "schedule_logs", "subscribe_change_request", "unsubscribe_agent", "unsubscribe_change_request"]) assert.deepEqual(paseo(tool), {}, tool);
  for (const tool of ["create_agent", "create_terminal", "create_workspace", "resume_schedule", "run_schedule_once", "set_agent_mode", "start_workspace_script"]) assert.match(paseo(tool).stop!, /does not check/, tool);
});

test("a new heartbeat or schedule of Paseo is declined with Capsule's trigger, and becomes no card in any turn", (t) => {
  const { context } = setUp(t);
  const lock = { event: true, title: "an alert" } as never;
  const calls = (provider: string) => ["create_heartbeat", "create_schedule"].flatMap((tool) => [
    { ...base, provider, name: "other", mcp: { server: "paseo", tool } },
    { ...base, provider, name: `mcp__paseo__${tool}` },
  ] as unknown as Request[]).concat([shell("paseo schedule create 'look' --every 1h"), shell("paseo heartbeat create 'look'")].map((r) => ({ ...r, provider }) as Request));
  for (const provider of ["copilot", "claude"]) for (const role of ["supervisor", "seat"] as const) for (const r of calls(provider)) {
    if (provider === "claude" && !("mcp" in r) && r.name === "execute") continue;
    const j = judge(r, { ...context, role });
    assert.match(j.deny ?? "", /Capsule's trigger/, `${provider} ${role} ${r.name}`);
    assert.equal(j.stop, undefined);
    assert.equal(narrowed(j, r, lock, []), j);
  }
  assert.match(judge(calls("copilot")[0]!, { ...context, role: "supervisor" }).deny!, /paseo-trigger tool \(action add/);
  // What is there already is treated as before.
  const paseo = (tool: string) => judge({ ...base, name: "other", mcp: { server: "paseo", tool } } as unknown as Request, context);
  for (const tool of ["delete_heartbeat", "delete_schedule", "update_schedule"]) assert.match(paseo(tool).stop!, /your own Paseo/, tool);
  for (const tool of ["list_schedules", "pause_schedule", "inspect_schedule"]) assert.deepEqual(paseo(tool), {}, tool);
  assert.equal(judge(shell("paseo schedule ls"), context).deny, undefined);
});

test("ownership globs: the last match wins (test_team_py.py:1771)", () => {
  const cases: [string[], [string, boolean][]][] = [
    [["lib/**", "!lib/cmux.py", "!lib/vendor/", "lib/vendor/keep.py"], [["lib/a.py", true], ["lib/x/y.py", true], ["lib/cmux.py", false], ["lib/vendor/x.py", false],
      ["lib/vendor/keep.py", true], ["other/lib/a.py", false], ["./lib/a.py", true]]],
    [["a/*"], [["a/b.py", true], ["a/b/c.py", false]]], [["**/test_*.py"], [["x/y/test_z.py", true], ["test_z.py", true]]], [["!README.md"], [["README.md", false]]],
    [["./*"], [["README.md", true], ["lib/a.py", false]]], [["lib"], [["lib/x/y.py", true], ["lib", true], ["library.py", false]]], [["*.md"], [["docs/a.md", false]]]];
  for (const [owns, want] of cases) for (const [path, owned] of want) assert.equal(ownsMatch(path, owns), owned, `${owns} ${path}`);
});

const recorded = (name: string, root: string) => JSON.parse(readFileSync(join(import.meta.dirname, `fixtures/payloads-${name}.json`), "utf8").replaceAll("ROOT", root)) as Request[];

test("recorded requests: an MCP tool is known whatever label Copilot gives it, and a patch names its one file", (t) => {
  const { root, context } = setUp(t);
  writeFileSync(join(root, "a.txt"), "x");
  const tools = recorded("mcp", root);
  assert.equal(tools.length, 13);
  for (const r of tools) assert.match(describe(r, root).title, ["List pending permissions", "List agents"].includes(r.title!) ? /paseo/ : /MCP tool/, r.title);
  // Handing out a secret is stopped, whatever its name says about only reading.
  assert.deepEqual(tools.filter((r) => judge(r, context).stop).map((r) => r.title), ["read_secret", "delete_file", "post_message"]);
  const patches = recorded("files", root);
  assert.doesNotMatch(describe(patches[0], root).title, /2 files|apply_patch/);
  assert.deepEqual(patches.map((r) => judge(r, context).stop), patches.map(() => undefined));
});

test("Paseo's own messaging is declined with a way forward, for seats and the supervisor", (t) => {
  const { context } = setUp(t);
  for (const tool of ["send_agent_prompt", "subscribe_agent", "respond_to_permission"]) {
    const r = { ...base, name: "other", mcp: { server: "paseo", tool } } as unknown as Request;
    const seat = judge(r, context), supervisor = judge(r, { ...context, role: "supervisor", seat: "supervisor" });
    assert.match(seat.deny!, /report with status needs_input/);
    assert.match(supervisor.deny!, /assign tool \(with follow_up/);
  }
});

test("a request without Copilot's raw data, as another provider may send it, is judged by what Paseo says about it", (t) => {
  const { root, stop } = setUp(t);
  const bare = (name: string, detail: object) => ({ ...base, provider: "other", name, title: name, detail, metadata: {} }) as unknown as Request;
  assert.match(stop(bare("Bash", { type: "shell", command: "git push" }))!, /remote/);
  assert.match(stop(bare("Bash", { type: "shell", command: "rm -rf x", cwd: homedir() }))!, /outside/);
  assert.match(stop(bare("Edit", { type: "edit", filePath: join(homedir(), "x") }))!, /outside/);
  assert.match(stop(bare("Write", { type: "write", filePath: join(homedir(), "x") }))!, /outside/);
  assert.match(stop(bare("Read", { type: "read", filePath: join(homedir(), ".ssh/id_rsa") }))!, /keys/);
  for (const r of [bare("Bash", { type: "shell", command: "npm test" }), bare("Edit", { type: "edit", filePath: join(root, "api/a.ts") }), bare("Read", { type: "read", filePath: join(homedir(), "x") })]) assert.equal(stop(r), undefined);
  // A tool of another server that takes a command.
  assert.match(stop({ ...bare("run", { type: "shell", command: "git push" }), metadata: { rawRequest: { toolCall: { kind: "other", rawInput: { command: "git push" } } } } } as unknown as Request)!, /remote/);
});

test("recorded moves and deletes count for both places", (t) => {
  const { root, context } = setUp(t), requests = recorded("moves", root);
  mkdirSync(join(root, "sub"));
  const worth = (api: string[], web: string[]) => requests.slice(0, 2).map((r) => judge(r, { ...context, owners: [{ name: "api", owns: api }, { name: "web", owns: web }] }).worth);
  assert.deepEqual(worth(["moved"], ["*.txt"]), ["changes one.txt, which web owns", "changes two.txt, which web owns"]);
  assert.deepEqual(worth(["**"], ["*.txt"]), [undefined, undefined]);
  assert.deepEqual(describe(requests[0], root), { title: "wants to move one.txt to moved/one.txt", what: "one.txt\nmoved/one.txt" });
  assert.equal(describe(requests[1], root).title, "wants to delete two.txt");
});

test("extra files are exact workspace files", (t) => {
  const { root } = setUp(t);
  writeFileSync(join(root, "package.json"), "{}");
  assert.deepEqual(["package.json", "./package.json", "docs/new.md", join(root, "package.json")].map((f) => exactFile(root, f)), ["package.json", "package.json", "docs/new.md", "package.json"]);
  for (const f of ["web", "web/", "*.json", "web/**", ".", "", "../x", "/etc/hosts", "api/link/hosts", ".env", "web/.env.local", ".git/config", ".team/board.md", "web/.git/config"]) assert.throws(() => exactFile(root, f), /extra_files/, f);
});

test("long and nested input holds up nobody: it is judged fast, or waits for the user after a second", (t) => {
  const root = mkdtempSync(join(tmpdir(), "long-")), c: Context = { root, cwd: root, role: "seat", seat: "api", owners: [] };
  t.after(() => rmSync(root, { recursive: true }));
  for (let i = 0; i < 150; i++) mkdirSync(join(root, `d${i}`));
  const timed = (command: string) => { const from = performance.now(), { stop } = judge(shell(command), c); assert.ok(performance.now() - from < 2_000, `${command.slice(0, 60)} took ${performance.now() - from} ms`); return stop; };
  const json = (n: number) => `[${Array.from({ length: n }, (_, i) => `{"id":${i},"name":"a${i}","price":${i},"tag":"x"}`).join(",")}]`;
  for (const command of [`echo '${json(1000)}' > data.json`, `echo "${json(1000).replaceAll('"', '\\"')}" > data.json`, `curl -d '${json(1000)}' http://127.0.0.1:3000/x`, `python3 - <<'E'\nd=${json(1000)}\nopen('a.json','w').write(str(d))\nE`,
    `node -e 'const d=${json(1000)};require("fs").writeFileSync("a.json",JSON.stringify(d))'`, "cp a{,.bak}", "mkdir -p src/{a,b}/{c,d}", `rm -rf ${Array.from({ length: 150 }, (_, i) => `d${i}`).join(" ")}`]) assert.equal(timed(command), undefined, command.slice(0, 60));
  assert.match(timed("rm ~/{a,b}")!, /outside the workspace/, "braces that are not quoted still count");
  for (const command of [`rm ${"{a,b}".repeat(40)}`, `echo ${"$(echo ".repeat(4000)}x${")".repeat(4000)}`, "x".repeat(200_000)]) assert.match(timed(command)!, /could not be checked \((it |Capsule was too slow)/);
});

test("a check that runs out of time says that Capsule was too slow, not that the command is too long", (t) => {
  const root = mkdtempSync(join(tmpdir(), "slow-")), c: Context = { root, cwd: root, role: "seat", seat: "api", owners: [] };
  t.after(() => rmSync(root, { recursive: true }));
  let now = 0;
  t.mock.method(performance, "now", () => (now += 600));
  assert.equal(judge(shell("echo one && echo two && echo three"), c).stop, "could not be checked (Capsule was too slow to check it within 1 s)");
});
