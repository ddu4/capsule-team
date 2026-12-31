// Only one copy of the plugin may work on a Paseo's teams: two would send everything twice and answer the same requests.
// While another copy is on, or that cannot be told, this one does nothing. Paseo's config.json says which plugins are on.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EARLIER_ID, IDENTITY } from "../shared/team.ts";
import { paseoHome, type PaseoConfig } from "./paseo-config.ts";

/**
 * How long sends, resuming, triggers and compaction wait after another copy was switched off. Paseo reports it off before its process has
 * ended and gives no sign of that end: it stops handing it hooks, asks it to shut down, sends SIGTERM 2 s and SIGKILL 4 s later.
 */
export const SETTLE_MS = 10_000;
const LOOK_MS = 1_000, ASK_MS = 5_000;

/** A plugin as Paseo's daemon lists it. It can differ from config.json when the file was edited by hand. */
export type Listed = { id: string; enabled: boolean };
export type Other = { ids: string[] } | { unreadable: string };

const configFile = () => join(paseoHome(), "config.json");
const manifestId = (folder: string): string | undefined => {
  try {
    const id = (JSON.parse(readFileSync(join(folder, "paseo-plugin.json"), "utf8")) as { id?: unknown }).id;
    return typeof id === "string" ? id : undefined;
  } catch { return undefined; }
};

/** `listed` counts only if config.json is still the text it was asked for under: an older answer would say a copy is on that was just switched off. */
export function look(listed?: { under: string; plugins: readonly Listed[] }): { other?: Other; /** The daemon's list could change the answer. */ doubt: boolean; /** An earlier install is there, switched off. */ earlierOff: boolean; text: string } {
  let text: string, plugins: [string, { path?: unknown; enabled?: boolean }][];
  try {
    text = readFileSync(configFile(), "utf8");
    plugins = Object.entries((JSON.parse(text) as PaseoConfig).plugins ?? {});
  } catch { return { other: { unreadable: configFile() }, doubt: false, earlierOff: false, text: "" }; }
  const daemon = listed?.under === text ? listed.plugins : [];
  const own: string[] = [];
  let earlier: string | undefined, blind: string | undefined, doubt = false, earlierOff = false;
  for (const [id, source] of plugins) {
    const known = daemon.find((p) => p.id === id);
    const folder = typeof source?.path === "string" ? resolve(source.path) : "";
    const manifest = folder ? manifestId(folder) : undefined;
    const old = manifest === EARLIER_ID || (!manifest && id === EARLIER_ID);
    if (source?.enabled === false && !known?.enabled) {
      if (old) doubt = earlierOff = true;
      continue;
    }
    if (old) { earlier = id; doubt ||= source?.enabled === false; }
    else if (manifest === IDENTITY) own.push(id);
    else if (!manifest) blind ??= join(folder, "paseo-plugin.json");
  }
  const other: Other | undefined = earlier ? { ids: [earlier] } : own.length > 1 ? { ids: own } : blind ? { unreadable: blind } : undefined;
  return { other, doubt, earlierOff, text };
}

/** What the Team page and a member's tool say. */
export function waitingLine(other: Other): string {
  const why = "unreadable" in other ? `${other.unreadable} cannot be read, so it cannot tell whether another copy of it is on. Make the file readable: it has to be there and be valid JSON.${other.unreadable.endsWith("paseo-plugin.json") ? " If it belongs to a plugin you no longer use, turn that plugin off or remove it in Paseo's plugin settings." : ""}`
    : other.ids.length === 1 ? `another copy of it is on in Paseo (plugin "${other.ids[0]}"), and only one may work on your teams. Turn that one off in Paseo's plugin settings, or with: paseo plugin disable ${other.ids[0]}`
      : `it is on more than once in Paseo (plugins ${other.ids.map((id) => `"${id}"`).join(" and ")}), and only one copy may work on your teams. Turn off all but one in Paseo's plugin settings, or with: paseo plugin disable <id>`;
  return `Capsule Team is waiting and does nothing: ${why}${why.endsWith(".") ? "" : "."} It then goes on by itself.`;
}

/**
 * `target`, on which nothing can be called any more once `open` says no. Work that was under way when another copy was switched on
 * ends at its next call to Paseo.
 */
export function fenced<T>(target: T, open: () => boolean): T {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return target;
  return new Proxy(target as object, {
    get(object, key) {
      const value = Reflect.get(object, key, object) as unknown;
      if (typeof value !== "function") return value && typeof value === "object" && !Array.isArray(value) ? fenced(value, open) : value;
      return (...args: unknown[]) => {
        if (!open()) throw new Error("Capsule Team stands by: another copy is on, so this was not done.");
        const result = Reflect.apply(value as (...a: unknown[]) => unknown, object, args);
        return result instanceof Promise || Array.isArray(result) ? result : fenced(result, open);
      };
    },
  }) as T;
}

/** One stretch of being allowed to act. */
export type Stretch = {
  /** False once another copy was seen: then nothing of this stretch may reach Paseo. */
  open: () => boolean;
  /** True when sends may begin; false if another copy came before that. */
  ready: Promise<boolean>;
};

/** Starts what acts when no other copy is on, and stops it when one comes. */
export class Alone<R extends { stretch: Stretch; stop: () => unknown }> {
  other: Other | undefined;
  private run: R | undefined;
  private listed: { under: string; plugins: readonly Listed[] } | undefined;
  private asked = 0;
  private looked = false;
  private closed = false;
  private starting = false;
  private readonly cut = new WeakSet<Stretch>();
  private readonly every: ReturnType<typeof setInterval>;
  private readonly start: (stretch: Stretch) => R;
  private readonly ask: () => Promise<readonly Listed[] | undefined>;
  private readonly settle: number;

  constructor(start: (stretch: Stretch) => R, ask: () => Promise<readonly Listed[] | undefined>, times: { settle?: number; every?: number } = {}) {
    this.start = start;
    this.ask = ask;
    this.settle = times.settle ?? SETTLE_MS;
    this.every = setInterval(() => { try { this.now(); } catch (e) { console.error("[capsule] could not see which plugins are on:", e); } }, times.every ?? LOOK_MS);
    this.every.unref();
  }

  /** What acts, as of this moment: config.json is read again. Nothing while another copy is on. */
  now(): R | undefined {
    const seen = look(this.listed);
    if (!this.closed && seen.doubt && Date.now() - this.asked >= ASK_MS) {
      this.asked = Date.now();
      void this.ask().then((plugins) => { if (plugins) this.listed = { under: seen.text, plugins }; }).catch(() => undefined);
    }
    const first = !this.looked;
    this.looked = true;
    this.other = seen.other;
    if (seen.other && this.run) {
      const run = this.run;
      this.run = undefined;
      this.cut.add(run.stretch);
      // After close() it is being stopped already.
      if (!this.closed) void Promise.resolve(run.stop()).catch((e) => console.error("[capsule] could not stop:", e));
    } else if (!seen.other && !this.run && !this.starting && !this.closed) {
      // Starting may itself ask whether it is open.
      this.starting = true;
      try { this.run = this.start(this.stretch(first && !seen.earlierOff ? 0 : this.settle)); }
      finally { this.starting = false; }
    }
    return this.run;
  }

  private stretch(wait: number): Stretch {
    const stretch: Stretch = {
      open: () => { this.now(); return !this.cut.has(stretch); },
      ready: wait ? new Promise<void>((done) => setTimeout(done, wait)).then(() => stretch.open()) : Promise.resolve(true),
    };
    return stretch;
  }

  /** The plugin is being stopped. What acts may still send what it owes, until another copy is switched on: `open` goes on looking. */
  close(): R | undefined {
    if (this.run) this.now();
    this.closed = true;
    clearInterval(this.every);
    return this.run;
  }
}
