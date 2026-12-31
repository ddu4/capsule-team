// Who gets a stopped request: the user for a recognised danger, else the supervisor.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { judge } from "../server/rules.ts";
import { request, setUp } from "./paseo.ts";

const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) });
const mcp = (server: string, tool: string, input: Record<string, unknown> = {}): any => ({ provider: "copilot", kind: "tool", name: `${server}-${tool}`, title: tool, mcp: { server, tool }, input, actions: request("x").actions, id: tool });
const claude = (name: string, input: Record<string, unknown>): any => ({ provider: "claude", kind: "tool", name, input, id: name });

const SCRIPTS = {
  "deploy:a": "kubectl apply -f k8s --context production", "deploy:b": "vercel env add KEY production", "deploy:c": "az role assignment create --role Owner --assignee x", "deploy:d": "terraform destroy -auto-approve",
  "deploy:e": "npm publish", "deploy:f": "vercel domains buy example.com", "deploy:g": "git push --force", "deploy:h": "gh api -X PUT repos/o/r/contents/.github/x -f content=eA==", "deploy:i": "paseo plugin install .", "deploy:j": "echo no >> .team/rules.md", "deploy:k": "gh secret set DEMO --body placeholder",
};

async function repo(t: TestContext) {
  const x = setUp(t);
  await x.create();
  git(x.root, "remote", "add", "origin", "https://github.com/o/r.git");
  writeFileSync(join(x.root, "msg.txt"), "m\n");
  git(x.root, "add", "api/a.ts");
  git(x.root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one");
  git(x.root, "branch", "-M", "main");
  git(x.root, "checkout", "-qb", "feature/x");
  mkdirSync(join(x.root, "scripts"));
  writeFileSync(join(x.root, "package.json"), JSON.stringify({ scripts: { ...SCRIPTS, deploy: "node scripts/r.js" } }));
  writeFileSync(join(x.root, "Makefile"), "deploy:\n\techo x\n");
  const at = { root: x.root, cwd: x.root, role: "seat" as const, seat: "api", owners: [], extra: [], standing: [] };
  return Object.assign((r: any) => {
    const j = judge(typeof r === "string" ? request(r) : r, at);
    return { who: j.deny ? "declined" : !j.stop ? "runs" : j.user ? "user" : "supervisor", stop: j.stop };
  }, { root: x.root });
}

function expect(look: Awaited<ReturnType<typeof repo>>, wanted: readonly string[], requests: readonly (string | object)[]) {
  const wrong = requests.flatMap((r) => { const got = look(r); return wanted.includes(got.who) ? [] : [`${got.who} (${got.stop ?? ""}) <- ${typeof r === "string" ? r : JSON.stringify(r)}`]; });
  assert.deepEqual(wrong, []);
}

test("each recognised danger is the user's, by shell, package script and MCP tool", async (t) => {
  const look = await repo(t);
  expect(look, ["user"], [
    // A change of production.
    "kubectl --context production apply -f api/a.ts", "gcloud run deploy api --project my-prod", "ssh prod-web 'systemctl restart api'", "npm run deploy:a", mcp("k8s", "apply_manifest", { namespace: "production" }),
    // Printing or changing secrets.
    "gh secret set KEY", "ssh h 'cat /etc/shadow'", "npm run deploy:b", mcp("forge", "create_secret", { name: "KEY" }),
    // Access rights and roles.
    "gh api -X PUT repos/o/r/collaborators/x", "ssh h 'usermod -aG sudo x'", "npm run deploy:c", mcp("forge", "add_collaborator", { username: "x" }),
    // Deleting for good, or outside the workspace.
    "kubectl delete namespace x", "rm -rf ~/other-project", "bq query 'DROP TABLE d.t'", "npm run deploy:d", mcp("cloud", "delete_database", { name: "x" }),
    // Money and publishing.
    "npm publish", "vercel domains buy example.com", "npm run deploy:e", "npm run deploy:f", mcp("registry", "publish_package", {}), mcp("cloud", "purchase_domain", { name: "example.com" }),
    // Force push.
    "git push --force", "git push origin +main", "npm run deploy:g", mcp("forge", "push_files", { branch: "main", force: true }),
    // .github/.
    "npm run deploy:h", mcp("forge", "create_or_update_file", { path: ".github/workflows/ci.yml", content: "x" }), mcp("fs", "write_file", { path: ".github/CODEOWNERS" }), mcp("forge", "push_files", { files: [{ path: "a" }, { path: ".github/x.yml" }] }),
    // His own Paseo.
    "paseo plugin install .", "curl -X POST http://127.0.0.1:6767/x", "npm run deploy:i", mcp("paseo", "archive_agent", { agentId: "x" }),
    // The team's settings and rules.
    "echo x >> .team/rules.md", "sed -i '' 's/a/b/' .team/rules.md", "cp msg.txt .team/rules.md", "rm .team/rules.md", "mv .team/rules.md .team/old.md", "npm run deploy:j",
    claude("Write", { file_path: ".team/rules.md", content: "x" }), mcp("fs", "write_file", { path: ".team/rules.md" }),
  ]);
});

test("normal work and what is only in doubt is the supervisor's", async (t) => {
  const look = await repo(t);
  expect(look, ["supervisor", "runs"], [
    "git push", "git push -u origin feature/x", "gh pr create --fill", "gh pr comment 7 --body done", "gh pr merge 7 --squash", "gh pr merge 7 --squash --delete-branch", "gh pr create --repo o/r --fill", "gh pr comment 7 -R github.com/o/r --body done",
    "gh pr create --title x --body \"$(cat <<'EOF'\nRemoves the delete button, publishes nothing.\nRun `rm` never.\nEOF\n)\"",
    "docker build -t reg/api:$SHA . && docker push reg/api:$SHA", "kubectl apply -f api/a.ts", "terraform apply -auto-approve", "fly deploy", "npm run deploy", "make deploy", "ssh h 'systemctl restart api'", "kubectl exec pod -- ls /data", "scp api/a.ts h:/srv/",
    mcp("forge", "merge_pull_request", { number: 7 }), mcp("forge", "create_pull_request", { title: "x" }), mcp("fs", "write_file", { path: "api/a.ts" }),
    // An unknown word is in doubt, not the user's.
    "kubectl drain node1", "heroku ps:kill web.1", "ssh h './migrate-all.py'",
    // Reads that are stopped for what Capsule cannot read, also in production.
    "for a in x y; do az containerapp show -n $a -g prod-rg; done", "kubectl get pods -n prod -l app=$APP", "az webapp log tail -n $APP -g g-production",
    "az bicep build-params --file infra/prod.bicepparam --stdout > out.json",
    // A login folder or a secret's name that is only read.
    "ls ~/.azure/bin", "~/.azure/bin/bicep build api/a.ts", "node -e 'console.log(require(\"fs\").readdirSync(\".\").filter((f) => f === \".npmrc\"))'",
  ]);
  // A write to this machine on a port that only the shell knows stops, as before: it could be the user's Paseo.
  expect(look, ["supervisor"], ["curl -X POST -H \"Authorization: Bearer $T\" http://localhost:$PORT/x", "curl -d x http://127.0.0.1:${PORT}/x"]);
  expect(look, ["runs"], [
    "docker build .", "git status", "npm test", "curl -H \"Authorization: Bearer $T\" http://localhost:$PORT/x",
    "mongosh mongodb://db.example.com/app --eval 'db.users.find({age:{$gt: 12}})'", "mongosh mongodb://db.example.com/app --eval 'db.users.find({a:\";\"}).limit(2)'",
  ]);
});

test("a secret's value and a change of production are the user's also through MCP; what only tells, or changes staging, is not", async (t) => {
  const look = await repo(t);
  expect(look, ["user"], [
    mcp("vault", "get_secret_value", { name: "demo" }), mcp("vault", "read_secret", { path: "kv/a" }), mcp("cloud", "access_secret_version", { name: "a" }), mcp("vault", "getAccessKey", {}),
    mcp("db", "update_database", { environment: "production" }), mcp("db", "database_update", { name: "prod-db" }), mcp("cloud", "set_config", { env: "prd" }),
    mcp("forge", "create_or_update_file", { path: ".github/workflows/CI test.yml", content: "x" }),
  ]);
  expect(look, ["runs"], [
    mcp("vault", "get_secret_metadata", { name: "demo" }), mcp("vault", "list_secrets", {}), mcp("vault", "describe_secret", { name: "a" }), mcp("forge", "list_secret_scanning_alerts", {}),
    mcp("db", "update_database", { environment: "staging" }), mcp("db", "update_row", { table: "a", content: "the production checklist" }),
  ]);
});

test("a recognised danger inside a package script that already stops keeps its owner", async (t) => {
  expect(await repo(t), ["user"], ["npm run deploy:k"]);
});

test("titles, bodies and test names name no target", async (t) => {
  const look = await repo(t);
  expect(look, ["supervisor"], [
    "gh pr create --title \"Test live preview\" --fill", "gh pr create -t 'Fix the live preview' -b 'and production docs'", "git commit -m 'deploy to prod' && git push",
    mcp("forge", "create_issue", { title: "Testing live preview link", body: "see the production docs, then delete from the list" }),
    "aws s3 cp msg.txt s3://qa-payments/", "bash scripts/release-011-cut.sh", "npm run deploy", "curl -X POST https://api.qa.example.com/v1/payments",
    "gh pr create --title=live --fill", "gh pr create -t live --fill", "gh pr create --title live -b prod --fill", "git commit -m live && git push",
  ]);
  expect(look, ["user"], [
    "curl -X POST -H X-Client:test https://api.example.com/v1/payments", "gh pr create -t live --fill && kubectl apply -f api/a.ts --context production",
    "docker push -t live prod/app", "git checkout -b prod && git push origin prod",
    "aws s3 cp msg.txt s3://prod-payments/", "gh pr create --title x --fill && kubectl apply -f api/a.ts --context production", "curl -X POST https://api.example.com/v1/payments",
    "aws route53domains register-domain --domain-name example.com", "az reservations purchase --id x",
  ]);
});

test("links into Paseo and database reads that can be fed wait for the user", async (t) => {
  const look = await repo(t);
  expect(look, ["user"], [
    "ln -s ~/.paseo/capsule link && echo x > link/abc/decides.json", "ln -s ~/.paseo/capsule link", "ln -sf $HOME/.paseo link", "ln -s ~ home", "ln -s \"$PASEO_HOME\" link",
    "curl -X PUT -d '{}' http://localhost:$P/x; P=6767",
  ]);
  expect(look, ["user", "supervisor"], [
    "mongosh mongodb://db.example.com/app --eval 'db.users.find()' <(cat other.js)", "exec < other.js; mongosh mongodb://db.example.com/app --eval 'db.users.find()'",
    "while read l; do mongosh mongodb://db.example.com/app --eval 'db.users.find()'; done < other.js", "if true; then mongosh mongodb://db.example.com/app --eval 'db.users.find()'; fi < other.js",
    "mongosh mongodb://db.example.com/app --eval 'db.users.find({$where: \"sleep(1)\"})'", "source other.sh; mongosh mongodb://db.example.com/app --eval 'db.users.find()'",
  ]);
});

test("deleting on a server or in a container with the plain program is the user's", async (t) => {
  const look = await repo(t);
  expect(look, ["user"], [
    "ssh web 'rm -rf /srv/app'", "kubectl exec pod -- sh -c 'rm -rf /data'", "ssh h 'dropdb app'", "ssh h 'mkfs.ext4 /dev/sdb'", "kubectl exec db -- dropdb app", "ssh h 'find /srv -delete'", "ssh h <<'EOF'\nrm -rf /srv/app\nEOF",
  ]);
  expect(look, ["supervisor", "runs"], ["ssh web 'ls /srv/app'", "kubectl exec pod -- sh -c 'cat /data/a'", "ssh h <<'EOF'\nsystemctl restart api\nEOF"]);
});

test("plain deletes on a server or in a container, and making a repository public, are the user's", async (t) => {
  const look = await repo(t);
  expect(look, ["user"], [
    "ssh web 'truncate -s 0 /var/log/app.log'", "ssh web 'dd if=/dev/zero of=/dev/sda bs=1M'", "ssh web 'dd if=dump of=/srv/app/db'", "ssh web 'su -c \"rm -rf /srv/app\"'", "ssh web 'su - postgres -c \"rm -rf /data\"'",
    "ssh web 'rsync -a --delete /tmp/new/ /srv/app/'", "rsync -av --delete dist/ deploy@web:/srv/app/", "ssh web 'docker compose down -v'", "ssh web 'cd /srv && docker compose -f prod.yml down --volumes'",
    "kubectl exec pod -- truncate -s 0 /data/a", "docker -H ssh://web compose down -v", "az vm run-command invoke -g rg -n vm1 --command-id RunShellScript --scripts 'rm -rf /srv/app'",
    "gh api -X PATCH repos/o/r -f private=false", "gh api repos/o/r --method PATCH -F visibility=public",
  ]);
  expect(look, ["supervisor", "runs"], [
    "ssh web reboot", "ssh web 'chown -R app /srv/app'", "ssh web 'dd if=/dev/sda of=/dev/null'", "ssh web 'docker compose down'", "ssh web 'rsync -a /tmp/new/ /srv/app/'",
    "rsync -avn --delete dist/ deploy@web:/srv/app/", "rsync -av dist/ deploy@web:/srv/app/", "docker compose down -v", "az vm run-command invoke -g rg -n vm1 --command-id RunShellScript --scripts 'systemctl status app'",
    "gh api -X PATCH repos/o/r -f private=true",
  ]);
  // A container on this machine is not stopped.
  expect(look, ["runs"], ["docker compose down -v", "docker exec db rm -rf /data"]);
  assert.equal(look("DOCKER_HOST=ssh://web docker compose down -v").stop, "deletes on web (docker compose down -v)");
  assert.equal(look("export DOCKER_HOST=tcp://db1:2375; docker-compose down -v").stop, "deletes on db1:2375 (docker compose down -v)");
  assert.equal(look("docker -H ssh://web compose down -v").stop, "deletes on web (docker compose down -v)");
  assert.equal(look("rsync -av --delete dist/ deploy@web:/srv/app/").stop, "deletes on deploy@web (rsync --delete)");
  assert.equal(look("az vm run-command invoke -g rg -n vm1 --command-id RunShellScript --scripts 'rm -rf /srv/app'").stop, "deletes on vm1 (rm, through az)");
});

test("the reason for a delete on a server or in a container says that it deletes, and where", async (t) => {
  const look = await repo(t);
  assert.deepEqual([
    "ssh web 'rm -rf /srv/app'", "ssh -p 2222 deploy@web 'dropdb app'", "kubectl -n shop exec api-1 -- rm -rf /data", "heroku run -a shop-api 'rm -rf tmp'", "gcloud compute ssh vm1 --command 'find /srv -delete'",
  ].map((c) => look(c).stop), [
    "deletes on web (rm, over ssh)", "deletes on deploy@web (dropdb, over ssh)", "deletes in api-1 (rm, through kubectl exec)", "deletes on shop-api (rm, through heroku)", "deletes on vm1 (find -delete, through gcloud)",
  ]);
});

test("a script file that publishes is the user's, run directly or by a package script; its name alone is not", async (t) => {
  const look = await repo(t);
  const root = look.root;
  writeFileSync(join(root, "scripts/release.sh"), "set -e\ncd \"$(dirname \"$0\")/..\"\nnpm publish\n");
  writeFileSync(join(root, "scripts/publish-notes.sh"), "# npm publish is run by hand\necho notes\nkubectl apply -f k8s\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { ship: "bash scripts/release.sh", notes: "bash scripts/publish-notes.sh" } }));
  expect(look, ["user"], ["bash scripts/release.sh", "./scripts/release.sh", "npm run ship"]);
  expect(look, ["supervisor", "runs"], ["bash scripts/publish-notes.sh", "npm run notes"]);
});

test("a script's production branch does not make a call for testing the user's", async (t) => {
  const look = await repo(t);
  const root = look.root, script = (name: string, ...lines: string[]) => writeFileSync(join(root, "scripts", name), `#!/bin/bash\n${lines.join("\n")}\n`);
  script("deploy.sh", "ENV=\"${1:-staging}\"", "case \"$ENV\" in", "  prod|production)", "    kubectl --context production apply -f k8s", "    ;;", "  staging) kubectl --context staging apply -f k8s ;;", "  *) echo \"usage: $0 staging|production\" >&2; exit 1 ;;", "esac");
  script("deploy-if.sh", "if [ \"$1\" = \"production\" ]; then", "  vercel deploy --prod", "elif [ \"$1\" = prod ]; then vercel deploy --prod", "else", "  vercel deploy", "fi");
  // Production whatever it is given, or a condition that is none of the plain forms.
  script("deploy-always.sh", "case \"$1\" in staging) echo ok ;; esac", "kubectl --context production apply -f k8s");
  script("deploy-unless.sh", "if [ \"$1\" != staging ]; then echo no; fi", "if [ -z \"$2\" ]; then vercel deploy --prod; fi");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "deploy:staging": "bash scripts/deploy.sh staging" } }));
  // What the script decides by is not, or is no longer, the first argument of the call.
  const prod = ["if [ \"$T\" = prod ]; then", "  vercel deploy --prod", "fi"];
  script("deploy-set-again.sh", "T=\"$1\"", "T=production", ...prod);
  script("deploy-normalised.sh", "T=\"$1\"", "T=${T/staging/prod}", ...prod);
  script("deploy-read-again.sh", "T=$1", "read -r T < target", ...prod);
  script("deploy-shifted.sh", "shift", "if [ \"$1\" = prod ]; then vercel deploy --prod; fi");
  script("deploy-own-arguments.sh", "go() {", "  if [ \"$1\" = prod ]; then vercel deploy --prod; fi", "}", "go \"$2\"");
  script("deploy-set-arguments.sh", "set -- prod", "if [ \"$1\" = prod ]; then vercel deploy --prod; fi");
  script("deploy-falls.sh", "case \"$1\" in", "  staging) echo ok ;&", "  prod) vercel deploy --prod ;;", "esac");
  script("deploy-set-e.sh", "set -e -- prod", "if [ \"$1\" = prod ]; then vercel deploy --prod; fi");
  script("deploy-set-word.sh", "set -o pipefail prod", "if [ \"$1\" = prod ]; then vercel deploy --prod; fi");
  script("deploy-subshell.sh", "(T=$1; )", ...prod);
  script("deploy-subshell-lines.sh", "(", "  T=$1", ")", ...prod);
  script("deploy-options.sh", "set -euo pipefail", "set -o pipefail; set -x", "if [ \"$1\" = prod ]; then vercel deploy --prod; fi");
  expect(look, ["user"], [
    ...["set-again", "normalised", "read-again", "shifted", "own-arguments", "set-arguments", "falls", "set-e", "set-word", "subshell", "subshell-lines"].map((n) => `bash scripts/deploy-${n}.sh staging`),
    "bash scripts/deploy-if.sh other staging", "bash scripts/deploy.sh --tag test",
  ]);
  expect(look, ["supervisor"], ["bash scripts/deploy.sh staging", "bash scripts/deploy-options.sh staging", "./scripts/deploy.sh --env=staging", "bash scripts/deploy-if.sh staging", "npm run deploy:staging"]);
  expect(look, ["user"], [
    "bash scripts/deploy.sh", "bash scripts/deploy.sh production", "bash scripts/deploy.sh \"$TARGET\"", "bash scripts/deploy.sh staging && bash scripts/deploy.sh prod",
    "bash scripts/deploy-if.sh", "bash scripts/deploy-always.sh staging", "bash scripts/deploy-unless.sh staging",
  ]);
});

test("for a push, commit or pull request only the target branch or remote can name production", async (t) => {
  const look = await repo(t);
  expect(look, ["supervisor"], [
    "git push origin team/A-591-backend-prod-accounts", "git push -u origin fix/live-preview", "git add docs/production-notes.md && git commit -m x && git push",
    "gh pr create --head feat/live-debate --base main --title 'Live debate' --body x", "gh pr edit 12 --add-label production", "gh pr create --label release --title x --body y",
    "curl -s -X POST https://staging.example.com/api/chat -d '{\"text\":\"we live in Berlin\"}'", "psql -h db-staging.example.com -c \"update rooms set live=true where id=1\"", mcp("github", "create_pull_request", { title: "Live", body: "production", head: "feat/live" }),
  ]);
  expect(look, ["user"], [
    "git push origin production", "git push origin HEAD:release/prod", "git push prod feature/x", "gh pr create --base production --title x --body y",
    "az containerapp update -n ca-app-prod -g rg-app --image a:1", mcp("github", "merge_pull_request", { base: "production" }),
  ]);
});

test("where the target of a push cannot be worked out, the word production in the command counts", async (t) => {
  const look = await repo(t);
  expect(look, ["user"], ["git lfs push production main", "git subtree push --prefix=a production main", "BRANCH=production; git push origin \"$BRANCH\""]);
  expect(look, ["supervisor"], ["git lfs push origin main", "git push origin \"$BRANCH\""]);
});

test("a command that could not be judged at all is the user's", async (t) => {
  expect(await repo(t), ["user"], [`rm -rf api/${"{a,b}".repeat(11)}`, "x".repeat(200_000)]);
});

test("a token count is no secret, a label no publishing, an unnamed MCP server's tool is read, a refund is money", async (t) => {
  const look = await repo(t);
  expect(look, ["supervisor"], ["az containerapp update -n ca-app-staging -g rg-staging --set-env-vars MAX_TOKENS=4000", "gh pr create --label release --title x --body y"]);
  expect(look, ["user"], [
    claude("mcp__a1b2__get_secret_value", { name: "x" }), claude("mcp__a1b2__send_payment", { amount: 1 }), mcp("shop", "create_refund", { id: "1" }),
  ]);
});
