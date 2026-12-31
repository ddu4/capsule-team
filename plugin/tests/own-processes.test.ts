// Stopping programs by name or pattern, judged against the processes of a given machine. Text only: nothing is run.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { named, running, type Proc } from "../server/own-processes.ts";
import { judge } from "../server/rules.ts";
import { tmpdir } from "./core/helpers/teamkit.ts";

const proc = (pid: number, ppid: number, name: string, args: string): Proc => ({ pid, ppid, name, args });
const NPM = "/usr/lib/node_modules/@getpaseo/server/dist/server/server";
const APP = "/Applications/Paseo.app/Contents", HELPER = `${APP}/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)`;
const MACHINES: Record<string, Proc[]> = {
  npm: [proc(1, 0, "systemd", "/sbin/init"), proc(50, 1, "bash", "bash"), proc(60, 50, "node", `node ${NPM}/index.js`), proc(61, 60, "node", `node ${NPM}/plugins/plugin-process.js`),
    proc(70, 60, "node", "node /home/u/project/server.js"), proc(71, 60, "vite", "vite")],
  app: [proc(1, 0, "launchd", "/sbin/launchd"), proc(40, 1, "Paseo", `${APP}/MacOS/Paseo`), proc(50, 40, "Paseo Helper (Pl", "Paseo Supervisor"), proc(60, 50, "Paseo Helper (Pl", "Paseo Daemon"),
    proc(61, 60, "Paseo Helper (Pl", `${HELPER} ${APP}/Resources/app.asar/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js`), proc(70, 1, "node", "node /home/u/project/server.js")],
};

function on(t: TestContext, machine: keyof typeof MACHINES, more: Proc[] = []) {
  const { all, self } = running, root = tmpdir(t, "kill-");
  running.all = () => [...MACHINES[machine], ...more];
  running.self = () => 61;
  t.after(() => Object.assign(running, { all, self }));
  const context = { root, cwd: root, role: "seat" as const, seat: "api", owners: [] };
  return (command: string) => judge({ id: "p", provider: "claude", name: "Bash", kind: "tool", title: "Bash", input: { command }, detail: { type: "shell", command }, metadata: {} } as any, context).stop;
}

const EITHER = ["pkill -f node", 'pkill -f "node.*server"', "pkill -9 -f plugin-process", "pgrep -f node | xargs kill", "kill $(pgrep -f node)", "for p in $(pgrep -f node); do kill $p; done",
  "ps aux | grep node | grep -v grep | awk '{print $2}' | xargs kill -9", "ps -ef | awk '/[n]ode/{print $2}' | xargs kill", "kill -9 -1", "kill -- -1", "kill -s KILL -1", "pkill -u me", "killall -u me", "pkill -v vite", "pkill -f '(a+)+$' || pkill -f '('"];
const FREE = ["kill 4242", "kill -9 4242", "kill -1 4242", "lsof -ti:3000 | xargs kill", "kill $(lsof -ti :5173)", "fuser -k 3000/tcp", "pkill -f vite", 'pkill -f "next dev"', 'pkill -f "node /home/u/project/server.js"',
  "pkill -x vite", "killall vite", "ps aux | grep vite | awk '{print $2}' | xargs kill", "ps aux | grep node | grep project/server | awk '{print $2}' | xargs kill", "pgrep -f node", "ps aux | grep node", "pkill -P 4242"];

test("stopping by name waits where it would hit Paseo from npm", (t) => {
  const stop = on(t, "npm");
  for (const command of [...EITHER, "pkill node", "killall node", "pkill -9 -x node", "killall -9 -m 'no.e'", "killall -I NODE", "kill $(pidof node)", "kill $(ps -C node -o pid=)", "pkill -P 60", "ps -A | grep -E 'deno|node' | awk '{print $1}' | xargs kill"])
    assert.match(stop(command) ?? "", /your own Paseo/, command);
  for (const command of [...FREE, "pkill bash", "pkill -P 71 node"]) assert.equal(stop(command), undefined, command);
});

test("stopping by name waits where it would hit the Mac app", (t) => {
  const stop = on(t, "app");
  for (const command of [...EITHER, 'pkill "Paseo Helper"', "killall 'Paseo Helper (Plugin)'", "pkill -i helper"]) assert.match(stop(command) ?? "", /your own Paseo/, command);
  // No process of the app is called node: these two stop only other programs.
  for (const command of [...FREE, "pkill node", "killall node"]) assert.equal(stop(command), undefined, command);
});

test("a pattern that would not end is cut short and waits", () => {
  const own = [proc(1, 0, "a", `${"a".repeat(60)}!`)], from = Date.now();
  assert.equal(named("pkill", [{ texts: ["-f"], open: false }, { texts: ["(a+)+$"], open: false }], own)?.length, 1);
  assert.ok(Date.now() - from < 3000);
});

test("many slow patterns stay within the time for one judgement and wait, also inverted or inside a script", (t) => {
  const stop = on(t, "npm", [proc(90, 1, "a", `/usr/lib/node_modules/@getpaseo/x ${"a".repeat(60)}!`)]);
  const many = Array(40).fill("pkill -f '(a+)+$'").join("; ");
  for (const command of [many, `bash -c "${many}"`, "pkill -v -f '('", "pkill -v -f '(a+)+$'"]) {
    const from = Date.now();
    assert.ok(stop(command), command);
    // The judge reads a command more than once, each time within 1 s; without the shared limit this takes 4 s a reading.
    assert.ok(Date.now() - from < 3000, `${command.slice(0, 40)} took ${Date.now() - from} ms`);
  }
});

test("killall's process-group flag takes no value", (t) => {
  const stop = on(t, "npm");
  for (const command of ["killall -g node", "killall -g -9 node"]) assert.match(stop(command) ?? "", /your own Paseo/, command);
  assert.equal(stop("killall -g vite"), undefined);
});
