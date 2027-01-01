// Capsule's own connection to Paseo, which may ask for a password.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";
import { IDENTITY } from "../shared/team.ts";
import { paseoConfig, paseoHome } from "./paseo-config.ts";

/** Nothing of an error but its words, without any password: an error can carry the address, and the address the password. */
function withoutSecrets(error: unknown, secrets: (string | undefined)[]): string {
  let text = String((error as Error)?.message ?? error).replace(/password=[^&\s"']*/gi, "password=…");
  for (const s of secrets) if (s) for (const form of [s, encodeURIComponent(s)]) text = text.split(form).join("…");
  return text;
}

const running = (pid: unknown) => {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try { process.kill(pid as number, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/**
 * The address Paseo says it listens on, in `paseo.pid`: also one given on its command line. It is written once Paseo has started,
 * which is after its plugins have: until then the running daemon's record is waited for.
 */
async function bound(): Promise<string | undefined> {
  for (let look = 0; look < 120; look++) {
    try {
      const record = JSON.parse(readFileSync(join(paseoHome(), "paseo.pid"), "utf8")) as { pid?: unknown; listen?: unknown };
      if (!running(record.pid)) return;
      if (typeof record.listen === "string" && record.listen) return record.listen;
    } catch (e) {
      // Read while it was being written: looked at again.
      if ((e as NodeJS.ErrnoException).code) return;
    }
    await sleep(500);
  }
}

/** A listen address as one to call: the first of several listeners, and this machine for "all interfaces". */
function dialled(listen: string): string {
  const address = listen.trim();
  if (/^(unix:|pipe:|[/~\\])/.test(address)) return address;
  const main = address.split(/,(?=\s*(?:\[[^\]]*\]|[\w.-]*):\d+\s*(?:,|$))/)[0].trim();
  const parts = /^((?:tcp|wss?):\/\/)?(\[[^\]]*\]|[^/?]*?)(:\d+(?:[/?].*)?)$/.exec(main);
  if (!parts) return main;
  const [, scheme = "", host, rest] = parts;
  const to = host === "" || host === "0.0.0.0" ? "127.0.0.1" : host === "::" || host === "[::]" ? "[::1]" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  // Paseo reads `host:port?password=…` in daemon.listen, and its client reads a password only after `tcp://`.
  return `${scheme || (rest.includes("?") ? "tcp://" : "")}${to}${rest}`;
}

/** In Paseo's own order, after what it says it listens on. */
export const paseoAddress = (env: NodeJS.ProcessEnv, configured?: string, recorded?: string) =>
  dialled(recorded || env.PASEO_LISTEN || configured || `127.0.0.1:${env.PORT || 6767}`);

const carriedBy = (address: string) => {
  try { return parseHostTarget(address).password; } catch { return undefined; }
};

/** A connection that a password stopped. `line` is for the Team page: Capsule's own words only, so that no secret can be in it. */
class PasswordError extends Error {
  readonly line: string;
  constructor(said: string, why: string, line: string) {
    super(`${said}: ${why}`);
    this.line = `Capsule has no connection of its own to Paseo: ${line}`;
  }
}

/** What a refusal of this kind means for the user; nothing for any other reason. `from` names where the refused password is. */
function shut(said: string, reason: unknown, from: string): PasswordError | undefined {
  // `paseo daemon start` drops PASEO_PASSWORD, so the config file is the way that works however Paseo was started.
  if (reason === "password_required") return new PasswordError(said,
    "Paseo asks for a password and Capsule has none. In daemon.listen of Paseo's config.json, keep the address that is there and add ?password=… to it (percent-encoded; with no address there, 127.0.0.1:6767?password=…), or, with paseo daemon run or Docker, set PASEO_PASSWORD; paseo daemon start drops that variable. Then restart Paseo.",
    "Paseo asks for a password. In daemon.listen of Paseo's config.json, keep the address and add ?password=… to it, or set PASEO_PASSWORD for paseo daemon run or Docker. Then restart Paseo.");
  if (reason === "incorrect_password") return new PasswordError(said, `Paseo refused the password that Capsule sent. Check ${from}.`,
    `Paseo refused Capsule's password. Correct ${from} and restart Paseo.`);
}

/** What the Team page says while a password keeps Capsule's connection shut: from the start, or since Paseo closed it. */
export function blockedLine(host: Promise<unknown>): () => string | undefined {
  let line: string | undefined, later: (() => string | undefined) | undefined;
  host.then(
    (h) => { later = (h as { blocked?: () => string | undefined } | undefined)?.blocked; },
    (e) => { line = (e as Partial<PasswordError> | undefined)?.line; });
  return () => line ?? later?.();
}

export async function connectPaseo(env: NodeJS.ProcessEnv = process.env) {
  let configured: string | undefined;
  try {
    configured = paseoConfig().daemon?.listen;
  } catch (e) {
    // A parse error quotes the file, and the file may hold the password.
    const code = (e as NodeJS.ErrnoException).code;
    throw new Error(`Capsule could not connect to Paseo: Paseo's config.json could not be read${code ? ` (${code})` : ""}.`);
  }
  // A password in an address wins, also in config.json where Paseo listens elsewhere.
  const password = env.PASEO_PASSWORD?.trim() || undefined;
  let carried: string | undefined, client: ReturnType<typeof createHostClient> | undefined;
  const from = () => !carried ? "PASEO_PASSWORD" : env.PASEO_LISTEN && carriedBy(dialled(env.PASEO_LISTEN)) === carried ? "the one in PASEO_LISTEN" : "the one in daemon.listen of Paseo's config.json";
  try {
    const address = paseoAddress(env, configured, await bound());
    carried = carriedBy(address) ?? (configured ? carriedBy(dialled(configured)) : undefined);
    client = createHostClient(address, { clientId: IDENTITY, clientType: "cli", ...(carried ?? password ? { password: carried ?? password } : {}) });
    await client.connect();
    // Paseo closes a connection whose password no longer holds, and its client then stops calling. Any other loss it repairs itself.
    let cut: PasswordError | undefined;
    const live = client;
    live.subscribeConnectionStatus((state) => {
      if (state.status === "connected") cut = undefined;
      if (state.status !== "disconnected") return;
      const why = shut("Paseo closed Capsule's connection", live.helloRejection?.reason, from());
      if (why && !cut) console.error(why.message);
      cut = why;
    });
    return { client, paseo: createPaseoApi(client), blocked: () => cut?.line };
  } catch (e) {
    await client?.close().catch(() => undefined);
    // Read from the error's kind: a password that is a word of Paseo's answer is cut out of its text.
    const refused = (e as Error)?.name === "DaemonAuthenticationError" ? (e as { reason?: unknown }).reason : undefined;
    throw shut("Capsule could not connect to Paseo", refused, from()) ?? new Error(`Capsule could not connect to Paseo: ${withoutSecrets(e, [password, carried])}`);
  }
}
