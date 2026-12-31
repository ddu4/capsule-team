// The plugin of this checkout on this checkout's test daemon: node tools/plugin.mjs install | reload | status | logs | check
// `check` is the test that it loads at all: tests and typecheck can pass on a plugin that does not. It starts the daemon if need be, loads the plugin, and fails unless it runs, answers and logs no error.
// Never the user's Paseo: the home folder is the one in this checkout, whatever the environment says, and the daemon has to be the one that runs from it.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(resolve(fileURLToPath(import.meta.url), "../.."));
const action = process.argv[2], commands = { install: ["install", join(root, "plugin")], reload: ["reload", "capsule-team"], status: ["ls"], logs: ["logs", "capsule-team"], check: [] };
const stop = (why) => { console.error(`refusing: ${why}`); process.exit(2); };
if (!Object.hasOwn(commands, action ?? "") || process.argv.length > 3) stop("use install, reload, status, logs or check, without anything after it");

// As in env.sh: nothing of the environment gets through.
const env = { HOME: homedir(), USER: process.env.USER, SHELL: process.env.SHELL, TMPDIR: process.env.TMPDIR, LANG: "en_US.UTF-8", COPILOT_HOME: join(root, ".m0/copilot"),
  PATH: [join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":") };
const daemon = (what) => execFileSync(join(root, "tools/daemon.sh"), [what], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const own = join(root, ".m0/home/config.json");
let started = false;
if (action === "check" && !existsSync(own)) await start("127.0.0.1:6811");

let home, listen;
try {
  home = realpathSync(join(root, ".m0/home"));
  listen = JSON.parse(readFileSync(join(home, "config.json"), "utf8")).daemon.listen;
} catch { stop("this checkout has no test daemon yet. Run tools/daemon.sh start"); }
if (!home.startsWith(`${root}/`)) stop(`${home} is not in this checkout`);
const user = join(homedir(), ".paseo");
let theirs = "127.0.0.1:6767";
try { theirs = JSON.parse(readFileSync(join(user, "config.json"), "utf8")).daemon?.listen ?? theirs; } catch { /* the user has no Paseo */ }
if (!/^127\.0\.0\.1:\d+$/.test(listen) || ["6767", port(theirs)].includes(port(listen))) stop(`${listen} is the user's Paseo, or no local port`);

const paseo = (...args) => execFileSync("paseo", [...args, "--home", home], { env, encoding: "utf8" });
const isRunning = () => { const d = JSON.parse(paseo("daemon", "status", "--json")); return d.localDaemon === "running" && d.listen === listen; };
if (action === "check" && !isRunning()) await start(listen);
if (!isRunning()) stop(`no test daemon runs from ${home}. Run tools/daemon.sh start`);
if (action === "check") await check();
else console.log(paseo("plugin", ...commands[action]).trim());

function port(address) { return String(address).split(":").pop(); } // hoisted: start() runs before the lines above it end

async function start(address) {
  const socket = connect(Number(port(address)), "127.0.0.1");
  const taken = await Promise.race([once(socket, "connect").then(() => true), once(socket, "close").then(() => false)]).catch(() => false);
  socket.destroy();
  if (taken) stop(`${address} is taken, probably by the test daemon of another checkout. Leave that one alone; another port goes into .m0/home/config.json`);
  daemon("start");
  started = true;
}

async function check() {
  const problems = [];
  try {
    const installed = JSON.parse(paseo("plugin", "ls", "--json"));
    const before = installed.find((p) => p.id === "capsule-team");
    // Another copy may be installed there, such as one set up for a test. This one has to be loaded.
    if (before && realpathSync(before.path) !== join(root, "plugin")) throw new Error(`the test daemon has the plugin from ${before.path}. Remove it there first`);
    paseo("plugin", ...(before ? commands.reload : commands.install));
    // What it does at the start, such as looking for its teams, may fail a moment later.
    await new Promise((r) => setTimeout(r, 3000));
    const { createHostClient } = await import(join(root, "plugin/node_modules/@getpaseo/client/dist/node/index.js"));
    const client = createHostClient(listen, { clientId: "capsule-check", clientType: "cli", reconnect: { enabled: false } });
    await client.connect();
    try {
      const teams = await client.invokePluginRpc("capsule-team", "team.list", {});
      // It answers also while it stands by for another copy, which is not loading cleanly.
      if (teams?.waiting) throw new Error(teams.waiting);
    } finally { await client.close(); }
  } catch (e) { problems.push(String(e.stderr || e.message).trim()); }
  const now = JSON.parse(paseo("plugin", "ls", "--json")).find((p) => p.id === "capsule-team");
  if (now?.status !== "running") problems.push(`its status is ${now?.status ?? "not installed"}${now?.error ? `: ${JSON.stringify(now.error)}` : ""}`);
  const log = now ? JSON.parse(paseo("plugin", "logs", "capsule-team", "--json")) : [], from = log.findLastIndex((l) => l.message.includes("Loading plugin"));
  problems.push(...log.slice(Math.max(from, 0)).filter((l) => l.stream === "stderr").map((l) => l.message));
  if (started) daemon("stop");
  if (problems.length) { console.error(`The plugin does not load cleanly:\n${problems.join("\n")}`); process.exit(1); }
  console.log("The plugin loads: running, answers, no error logged.");
}
