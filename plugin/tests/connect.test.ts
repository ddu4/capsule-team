// Capsule's own connection, against a stand-in that asks for a password the way Paseo does.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { format, inspect } from "node:util";
// @ts-expect-error The client's own WebSocket library, which comes without types.
import { WebSocketServer } from "ws";
import { blockedLine, connectPaseo, paseoAddress } from "../server/connect.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";

// Not secrets: words made up for this test.
const RIGHT = "open-sesame", WRONG = "guess-again";

async function daemon(t: TestContext) {
  const tried: (string | undefined)[] = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (ws: any, request: any) => {
    const sent = String(request.headers.authorization ?? "").replace(/^Bearer /, "") || undefined;
    tried.push(sent);
    if (sent && sent !== RIGHT) return ws.close(4401, "Incorrect password");
    ws.on("message", () => {
      if (!sent) { ws.send(JSON.stringify({ type: "hello.rejected", reason: "password_required", accepts: ["password"] })); return ws.close(4401, "Password required"); }
      ws.send(JSON.stringify({ type: "session", message: { type: "status", payload: { status: "server_info", serverId: "stand-in", hostname: "h", version: "0.22.1", features: {} } } }));
    });
  });
  await new Promise((r) => server.once("listening", r));
  t.after(() => { for (const c of server.clients) c.terminate(); server.close(); });
  return { port: (server.address() as { port: number }).port, tried, clients: server.clients as Set<any> };
}

const until = async (holds: () => boolean) => {
  for (let i = 0; i < 500 && !holds(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(holds());
};

test("a password that Paseo changes under a running connection is said on the Team page, until connected again", async (t) => {
  const paseo = await daemon(t), lines = logged(t);
  config(t, at(`127.0.0.1:${paseo.port}`));
  const host = connectPaseo({ PASEO_PASSWORD: RIGHT }), read = blockedLine(host);
  const { client } = await host;
  t.after(() => client.close());
  // Paseo says "Incorrect password" where one was set before, and "Password required" where it is the first.
  for (const [reason, said] of [["Incorrect password", /refused Capsule's password\. Correct PASEO_PASSWORD/], ["Password required", /^Capsule has no connection of its own to Paseo: Paseo asks for a password.*daemon\.listen.*PASEO_PASSWORD for paseo daemon run or Docker/]] as const) {
    assert.equal(read(), undefined);
    for (const c of paseo.clients) c.close(4401, reason);
    await until(() => !!read());
    assert.match(read()!, said);
    client.ensureConnected();
    await until(() => read() === undefined);
  }
  const log = lines.join("\n");
  assert.equal(log.match(/Paseo closed Capsule's connection/g)?.length, 2);
  noPassword(log);
});

test("a connection that is lost and comes back by itself is no password problem", async (t) => {
  const paseo = await daemon(t), lines = logged(t);
  config(t, at(`127.0.0.1:${paseo.port}`));
  const host = connectPaseo({ PASEO_PASSWORD: RIGHT }), read = blockedLine(host);
  const { client } = await host;
  t.after(() => client.close());
  const seen: string[] = [];
  client.subscribeConnectionStatus((s) => { seen.push(s.status); assert.equal(read(), undefined); });
  for (const lose of [(c: any) => c.terminate(), (c: any) => c.close(1001, "going away"), (c: any) => c.close(1013, "Too many password attempts")]) {
    const before = paseo.tried.length;
    for (const c of paseo.clients) lose(c);
    await until(() => paseo.tried.length > before && client.getConnectionState().status === "connected");
    assert.equal(read(), undefined);
  }
  assert.ok(seen.includes("disconnected"));
  assert.doesNotMatch(lines.join("\n"), /password required|asks for a password|refused the password/i);
});

/** Everything written to the console while the test runs, with what an error carries. */
function logged(t: TestContext) {
  const lines: string[] = [];
  for (const name of ["log", "warn", "error", "info", "debug"] as const) {
    t.mock.method(console, name, (...args: unknown[]) => void lines.push(format(...args)));
  }
  return lines;
}

function config(t: TestContext, text: string) {
  const home = tmpdir(t, "paseo-");
  write(join(home, "config.json"), text);
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = before; });
}

const at = (listen: string) => JSON.stringify({ daemon: { listen } });
const failure = async (env: NodeJS.ProcessEnv) => connectPaseo(env).then(() => assert.fail("it connected"), (e: Error) => e);
const noPassword = (text: string) => assert.doesNotMatch(text, new RegExp(`${RIGHT}|${WRONG}`));

test("the password from Paseo's environment opens the connection", async (t) => {
  const paseo = await daemon(t), lines = logged(t);
  config(t, at(`127.0.0.1:${paseo.port}`));
  const { client } = await connectPaseo({ PASEO_PASSWORD: RIGHT });
  await client.close();
  assert.deepEqual(paseo.tried, [RIGHT]);
  noPassword(lines.join("\n"));
});

test("an address that carries the password keeps working, and wins over the environment", async (t) => {
  const paseo = await daemon(t), lines = logged(t);
  // The plain form is the one Paseo itself starts with; `tcp://` is still read. The second record is Paseo's, without the password.
  for (const [listen, recorded] of [[`127.0.0.1:${paseo.port}?password=${RIGHT}`], [`127.0.0.1:${paseo.port}?password=${RIGHT}`, `127.0.0.1:${paseo.port}`], [`tcp://127.0.0.1:${paseo.port}?password=${RIGHT}`]]) {
    config(t, at(listen!));
    if (recorded) write(join(process.env.PASEO_HOME!, "paseo.pid"), JSON.stringify({ pid: process.pid, listen: recorded }));
    const { client } = await connectPaseo({ PASEO_PASSWORD: WRONG });
    await client.close();
  }
  assert.deepEqual(paseo.tried, [RIGHT, RIGHT, RIGHT]);
  noPassword(lines.join("\n"));
});

test("a wrong or a missing password is said plainly, without the password", async (t) => {
  const paseo = await daemon(t), lines = logged(t);
  config(t, at(`127.0.0.1:${paseo.port}`));
  const wrong = await failure({ PASEO_PASSWORD: WRONG });
  assert.match(wrong.message, /refused the password that Capsule sent\. Check PASEO_PASSWORD/);
  const none = await failure({});
  assert.match(none.message, /asks for a password and Capsule has none/);
  config(t, at(`tcp://127.0.0.1:${paseo.port}?password=${WRONG}`));
  const carried = await failure({});
  assert.match(carried.message, /daemon\.listen/);
  noPassword([inspect(wrong), inspect(none), inspect(carried), ...lines].join("\n"));
});

test("an address or a config.json that cannot be read gives no password away", async (t) => {
  const lines = logged(t), said: string[] = [];
  for (const text of [at(`tcp://127.0.0.1:1/path?password=${RIGHT}`), at(`ws://[?password=${RIGHT}`), `{ "daemon": { "listen": "tcp://h:1?password=${RIGHT}" `, `${RIGHT}`]) {
    config(t, text);
    said.push(inspect(await failure({ PASEO_PASSWORD: WRONG }), { showHidden: true, depth: 5 }));
  }
  noPassword([...said, ...lines].join("\n"));
});

test("the Team page says why a password keeps Capsule out, and nothing once it is connected or another error stopped it", async (t) => {
  const paseo = await daemon(t);
  logged(t);
  const line = async (env: NodeJS.ProcessEnv, listen = `127.0.0.1:${paseo.port}`) => {
    config(t, at(listen));
    const host = connectPaseo(env), read = blockedLine(host);
    await host.then(({ client }) => client.close(), () => {});
    return read();
  };
  assert.match((await line({}))!, /^Capsule has no connection of its own to Paseo: Paseo asks for a password.*daemon\.listen.*\?password=….*paseo daemon run or Docker.*restart Paseo\.$/i);
  const refused = (await line({ PASEO_PASSWORD: WRONG }))!, carried = (await line({}, `127.0.0.1:${paseo.port}?password=${WRONG}`))!;
  assert.match(refused, /refused Capsule's password\. Correct PASEO_PASSWORD and restart Paseo\./);
  assert.match(carried, /daemon\.listen/);
  noPassword(refused + carried);
  // A wrong password that is a word of Paseo's own answer is still a refused password.
  assert.equal(await line({ PASEO_PASSWORD: "password" }), refused);
  assert.doesNotMatch(refused + carried, /127\.0\.0\.1|password=/);
  assert.equal(await line({ PASEO_PASSWORD: RIGHT }), undefined);
  // An address that cannot be read. A closed port never fails: Paseo's client keeps calling it.
  assert.equal(await line({ PASEO_PASSWORD: RIGHT }, "tcp://127.0.0.1:1/path"), undefined);
});

// Each address below goes to the stand-in: nothing here may reach a real Paseo.
async function reaches(t: TestContext, env: NodeJS.ProcessEnv, configured: object, paseo: Awaited<ReturnType<typeof daemon>>) {
  const lines = logged(t);
  config(t, JSON.stringify(configured));
  const { client } = await connectPaseo({ PASEO_PASSWORD: RIGHT, ...env });
  await client.close();
  noPassword(lines.join("\n"));
  return paseo.tried.splice(0);
}

test("PASEO_LISTEN says where Paseo is, with and without an address in config.json", async (t) => {
  const paseo = await daemon(t), env = { PASEO_LISTEN: `127.0.0.1:${paseo.port}` };
  assert.deepEqual(await reaches(t, env, {}, paseo), [RIGHT]);
  assert.deepEqual(await reaches(t, env, { daemon: { listen: "127.0.0.1:1" } }, paseo), [RIGHT]);
});

test("a password in config.json is used where PASEO_LISTEN gives the address", async (t) => {
  const paseo = await daemon(t);
  assert.deepEqual(await reaches(t, { PASEO_LISTEN: `127.0.0.1:${paseo.port}`, PASEO_PASSWORD: WRONG }, { daemon: { listen: `tcp://127.0.0.1:1?password=${RIGHT}` } }, paseo), [RIGHT]);
});

test("of several listeners the first is called, and this machine for all interfaces", async (t) => {
  const paseo = await daemon(t);
  assert.deepEqual(await reaches(t, { PASEO_LISTEN: `0.0.0.0:${paseo.port},127.0.0.1:1` }, {}, paseo), [RIGHT]);
  assert.deepEqual(await reaches(t, {}, { daemon: { listen: `127.0.0.1:${paseo.port}, [::1]:1` } }, paseo), [RIGHT]);
  assert.deepEqual(await reaches(t, { PORT: String(paseo.port) }, {}, paseo), [RIGHT]);
});

test("the address Paseo itself recorded wins, also one from its command line, and is waited for while Paseo starts", async (t) => {
  const paseo = await daemon(t), lines = logged(t);
  config(t, at("127.0.0.1:1"));
  const record = (listen: string | null) => write(join(process.env.PASEO_HOME!, "paseo.pid"), JSON.stringify({ pid: process.pid, listen }));
  record(null);
  setTimeout(() => record(`127.0.0.1:${paseo.port}`), 50);
  const { client } = await connectPaseo({ PASEO_PASSWORD: RIGHT, PASEO_LISTEN: "127.0.0.1:1" });
  await client.close();
  assert.deepEqual(paseo.tried, [RIGHT]);
  noPassword(lines.join("\n"));
});

test("which address is called", () => {
  const to = paseoAddress;
  assert.equal(to({}), "127.0.0.1:6767");
  assert.equal(to({ PORT: "7001" }), "127.0.0.1:7001");
  assert.equal(to({ PORT: "7001" }, "h:2"), "h:2");
  assert.equal(to({ PASEO_LISTEN: "h:3" }, "h:2"), "h:3");
  assert.equal(to({ PASEO_LISTEN: "h:3" }, "h:2", "h:4"), "h:4");
  for (const all of ["0.0.0.0:7", ":7"]) assert.equal(to({}, all), "127.0.0.1:7");
  for (const all of ["[::]:7", ":::7"]) assert.equal(to({}, all), "[::1]:7");
  assert.equal(to({}, "::1:7"), "[::1]:7");
  assert.equal(to({}, "7"), "7");
  assert.equal(to({}, "0.0.0.0:7,h:8"), "127.0.0.1:7");
  assert.equal(to({}, "tcp://h:7?password=a,b"), "tcp://h:7?password=a,b");
  assert.equal(to({}, "0.0.0.0:7?password=ab"), "tcp://127.0.0.1:7?password=ab");
  assert.equal(to({}, "tcp://h:7?password=ab,h:8"), "tcp://h:7?password=ab");
  for (const socket of ["/run/paseo,1.sock", "unix:///run/paseo.sock", "~/paseo.sock"]) assert.equal(to({ PASEO_LISTEN: socket }, "h:2"), socket);
});

test("a socket path is called as it is", { skip: process.platform === "win32" }, async (t) => {
  const path = join(tmpdir(t, "p-"), "s"), heard: string[] = [];
  const http = createServer(), server = new WebSocketServer({ server: http });
  server.on("connection", (ws: any) => ws.on("message", () => {
    heard.push("hello");
    ws.send(JSON.stringify({ type: "session", message: { type: "status", payload: { status: "server_info", serverId: "stand-in", hostname: "h", version: "0.22.1", features: {} } } }));
  }));
  await new Promise<void>((r) => http.listen(path, r));
  t.after(() => { for (const c of server.clients) c.terminate(); server.close(); http.close(); });
  config(t, at("127.0.0.1:1"));
  const { client } = await connectPaseo({ PASEO_LISTEN: path });
  await client.close();
  assert.ok(heard.length);
});
