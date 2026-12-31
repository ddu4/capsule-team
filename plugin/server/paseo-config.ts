// What Capsule reads of Paseo's own config.json.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type PaseoConfig = { daemon?: { listen?: string }; plugins?: Record<string, { path?: string; enabled?: boolean }>; agents?: { providers?: Record<string, { env?: Record<string, string> } | undefined> } };
export const paseoHome = () => process.env.PASEO_HOME ?? join(homedir(), ".paseo");
/** Capsule's folder in the Paseo home for a workspace. */
export const eventsDir = (root: string) => join(paseoHome(), "capsule", createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 16));
export const paseoConfig = () => JSON.parse(readFileSync(join(paseoHome(), "config.json"), "utf8")) as PaseoConfig;

/** The environment variables that this provider's settings set. */
export function providerEnvs(provider: string): Record<string, string> {
  try {
    return Object.fromEntries(Object.entries(paseoConfig().agents?.providers?.[provider]?.env ?? {}).filter(([, v]) => typeof v === "string"));
  } catch { return {}; }
}

/** The environment variable as this provider's settings set it. */
export const providerEnv = (provider: string, name: string): string | undefined => providerEnvs(provider)[name];
