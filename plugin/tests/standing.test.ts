// What the user can allow a team for good: one narrow thing, checked before each use.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { judge, type Context } from "../server/rules.ts";
import { readRoster } from "../server/team.ts";
import { Approvals } from "../server/approvals.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";
import { request, setUp } from "./paseo.ts";

const ORIGIN = "https://token@github.com/Acme/shop.git";
function repo(t: TestContext) {
  const root = tmpdir(t, "standing-"), git = (...a: string[]) => { const r = spawnSync("git", ["-C", root, ...a], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
  git("init", "-q", "-b", "main"); git("remote", "add", "origin", ORIGIN); git("remote", "add", "other", "git@example.com:x/y.git"); git("config", "remote.origin.gh-resolved", "base");
  write(join(root, "package.json"), JSON.stringify({ name: "@acme/shop", scripts: { deploy: "vercel --prod", release: "npm run destroy-old && x", test: "node --test" }, publishConfig: { registry: "https://npm.example.com/" } }));
  write(join(root, "web/a.js"), ""); write(join(root, "Makefile"), "release:\n\t./r.sh\n");
  const c = (...keys: string[]): Context & { standing: { key: string }[] } => ({ root, cwd: root, role: "seat", seat: "web", owners: [{ name: "web", owns: ["web"] }], extra: [], standing: keys.map((key) => ({ key })) });
  const offer = (x: string) => judge(request(x), c()).offer;
  const passes = (x: string, ...keys: string[]) => !judge(request(x), c(...keys)).stop;
  return { root, git, offer, passes, c };
}

test("one narrow thing is offered, in words that say what it reaches", (t) => {
  const { offer } = repo(t);
  for (const x of ["git push", "git push origin main", "git push -u origin HEAD", "git push origin HEAD:refs/heads/x 2>&1 | tail -3", "cd web && git push origin main", "npm test && git push origin main", "git push --tags origin"])
    assert.equal(offer(x)?.text, "pushing to origin (github.com/Acme/shop)", x);
  assert.equal(offer("R=other; git push $R main")?.text, "pushing to other (example.com/x/y)");
  assert.equal(offer("git push other main")?.text, "pushing to other (example.com/x/y)");
  assert.equal(offer("npm publish --access public")?.text, "publishing the package @acme/shop to npm.example.com");
  assert.equal(offer("npm run deploy")?.text, "running \"npm run deploy\" (vercel --prod), as long as it and the scripts it calls stay the same");
  assert.equal(offer("make release")?.text, "running \"make release\", as long as its Makefile and the scripts it calls stay the same");
  assert.equal(offer("gh pr create --title x --body \"$(cat a.md)\"")?.text, "\"gh pr create\" in github.com/acme/shop");
  assert.equal(offer("gh pr create -R Acme/api -t x -b y")?.text, "\"gh pr create\" in github.com/acme/api");
  assert.doesNotMatch(JSON.stringify(offer("git push")), /token/, "a password in the address is not stored");
});

test("nothing is offered for what is wider, cannot be told, or must stay with the user", (t) => {
  const { offer, passes } = repo(t), keys = ["git push origin main", "npm publish", "npm run deploy", "gh pr create -t x -b y", "gh pr merge 1"].map((x) => offer(x)!.key);
  for (const x of ["git push --force origin main", "git push -f", "git push --force-with-lease origin main", "git push origin +main", "git push origin :main", "git push --delete origin main", "git push -d origin v1", "git push --mirror origin", "git push --all --prune origin",
    "git push https://github.com/Acme/shop main", "git push $R main", "git push origin $B", "git remote set-url origin https://x.example/y && git push origin main", "git config remote.origin.url https://x.example/y; git push origin main",
    "git -c remote.origin.url=https://x.example/y push origin main", "GIT_DIR=../o/.git git push origin main", "echo +main | xargs git push origin", "bash -c 'git push origin main'", "cd ~/o && git push origin main", "cd $X && git push origin main", "(cd web); git push origin main",
    "git push origin main && rm -rf ~/o", "git push origin main > ~/o/log", "git push origin main && cat ~/.ssh/id_rsa", "git push origin main && paseo daemon restart",
    "npm publish ./other", "npm publish --registry https://x.example", "sed -i '' s/shop/other/ package.json && npm publish", "npm unpublish @acme/shop", "npm run release", "npm run deploy -- $X", "vercel --prod",
    "gh pr merge 1 -d", "gh pr merge 1 --admin", "gh pr comment https://github.com/x/y/pull/1 -b z", "gh repo delete Acme/shop", "gh secret set X", "gh api -X POST repos/x", "rm -rf ~/o", "cat ~/.ssh/id_rsa", "paseo plugin reload x", "terraform apply"]) {
    assert.equal(offer(x), undefined, x);
    assert.equal(passes(x, ...keys), false, x);
  }
  assert.equal(offer("git push origin main; git push other main"), undefined, "two things at once");
});

test("what was allowed passes, and the rest of the command still counts", (t) => {
  const { git, root, offer, passes, c } = repo(t), push = offer("git push origin main")!.key;
  assert.equal(passes("git push origin main"), false);
  assert.equal(passes("git push", push), true);
  assert.equal(passes("npm test && git push origin HEAD", push), true);
  assert.equal(passes("git tag v1 && git push origin v1", push), true);
  assert.equal(passes("git push other main", push), false);
  assert.equal(passes("git push origin main; git push other main", push), false);
  assert.equal(judge(request("git push origin main; git push other main"), c(push)).offer?.text, "pushing to other (example.com/x/y)");
  git("config", "remote.origin.push", "+refs/heads/*:refs/heads/*");
  assert.equal(passes("git push", push), false, "git's settings make it a forced push");
  git("config", "--unset", "remote.origin.push"); git("config", "url.https://x.example/.pushInsteadOf", "https://token@github.com/");
  assert.equal(passes("git push origin main", push), false, "git's settings send it elsewhere");
  git("config", "--unset", "url.https://x.example/.pushInsteadOf"); git("config", "branch.dev.remote", "other"); git("config", "branch.main.remote", "origin");
  assert.equal(passes("git push", push), false, "depends on the branch");
  git("remote", "set-url", "origin", "https://github.com/Acme/elsewhere");
  assert.equal(passes("git push origin main", push), false, "another address");
  const deploy = offer("npm run deploy")!.key;
  assert.equal(passes("npm run deploy", deploy), true);
  write(join(root, "package.json"), JSON.stringify({ name: "x", scripts: { deploy: "vercel --prod --yes" } }));
  assert.equal(passes("npm run deploy", deploy), false, "the script does something else now");
});

test("a deploy script is asked about again when anything it depends on changes", (t) => {
  const { root, offer, passes } = repo(t);
  const scripts = (o: object) => write(join(root, "package.json"), JSON.stringify({ name: "x", scripts: o }));
  const holds = (command: string, change: () => void) => { const key = offer(command)!.key; assert.equal(passes(command, key), true, command); change(); return passes(command, key); };
  scripts({ deploy: "npm run ship:all", "ship:all": "node ./bin/ship.mjs --prod" });
  write(join(root, "bin/ship.mjs"), "import './how.mjs';"); write(join(root, "bin/how.mjs"), "1");
  assert.equal(holds("npm run deploy", () => write(join(root, "README.md"), "x")), true, "something else");
  assert.equal(holds("npm run deploy", () => write(join(root, "bin/how.mjs"), "2")), false, "a file that a called file loads");
  assert.equal(holds("npm run deploy", () => scripts({ deploy: "npm run ship:all", "ship:all": "node ./bin/ship.mjs --staging" })), false, "a script that it calls");
  write(join(root, "justfile"), "deploy:\n  ./r.sh\n"); write(join(root, "r.sh"), "a");
  assert.match(offer("just deploy")!.text, /as long as its justfile/, "not the Makefile beside it");
  assert.equal(holds("just deploy", () => write(join(root, "Makefile"), "release:\n\t./other.sh\n")), true);
  assert.equal(holds("just deploy", () => write(join(root, "r.sh"), "b")), false);
  assert.equal(offer("task deploy"), undefined, "no file that says what it does");
  const key = offer("npm run deploy")!.key;
  for (const x of ["DEPLOY_ENV=production npm run deploy", "export DEPLOY_ENV=production && npm run deploy", "DEPLOY_ENV=production; npm run deploy", "source env.sh && npm run deploy", "echo 1 > bin/how.mjs && npm run deploy"]) assert.deepEqual([passes(x, key), offer(x)], [false, undefined], x);
});

test("the user allows a push for good, and takes it back", async (t) => {
  const x = setUp(t);
  await x.create();
  spawnSync("git", ["-C", x.root, "remote", "add", "origin", "https://github.com/acme/shop"]);
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "x", ask: "y" });
  const api = x.seat("api"), log = () => readFileSync(join(x.root, ".team/run/permissions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)), roster = async () => (await readRoster(x.paseo, "w1", x.approvals, x.compactor, x.watch))!;
  await x.ask(api, "p1", "git push origin main");
  await x.ask(x.seat("supervisor"), "p2", "git push");
  await x.ask(api, "p3", "git push --force origin main");
  assert.deepEqual(x.approvals.pending(x.root).map((r) => r.always), ["pushing to origin (github.com/acme/shop)", "pushing to origin (github.com/acme/shop)", null]);
  assert.match(x.notes[0].body, /On the Team screen you can also always allow pushing to origin \(github\.com\/acme\/shop\)\./);
  const told = x.notes.length;
  await x.approvals.always(x.paseo, x.root, "p1");
  assert.deepEqual([x.answers.map((a) => [a.id, a.response.behavior]), x.approvals.pending(x.root).map((r) => r.requestId), x.notes.length], [[["p1", "allow"], ["p2", "allow"]], ["p3"], told]);
  assert.deepEqual(log().slice(-3).map((l) => [l.by, l.what, l.standing]), [["setting", "allows for good: pushing to origin (github.com/acme/shop)", undefined],
    ["auto", "git push origin main", "pushing to origin (github.com/acme/shop)"], ["auto", "git push", "pushing to origin (github.com/acme/shop)"]]);
  const { standing: all, audit } = await roster();
  assert.deepEqual([all.map((s) => s.text), audit.worth], [["pushing to origin (github.com/acme/shop)"], 0]);
  // A restart: nothing but the files is left.
  const later = new Approvals(x.notifications);
  api.pendingPermissions.push({ ...request("git push origin main"), id: "p4" });
  await later.consider(x.paseo, api.id, "p4");
  assert.equal(x.answers.at(-1)!.id, "p4");
  x.approvals.takeBack(x.root, all[0].key);
  await x.ask(api, "p5", "git push origin main");
  assert.deepEqual([(await roster()).standing, x.approvals.pending(x.root).map((r) => r.requestId)], [[], ["p3", "p5"]]);

  await x.paseo.agents.ref(api.id).respondToPermission({ requestId: "p5", response: { behavior: "allow", selectedActionId: "allow_always" } });
  assert.match(x.notes.at(-1).body, /can no longer check or record them.*\/reset-allowed-tools.*only pushing to origin/s);
  assert.match((await roster()).audit.rows[0].reason, /Always allow in the chat/);
});
