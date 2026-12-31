// What the user's own Claude Code settings say about shortening chats. Read only. Company-managed settings are not read.
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_MIN_WINDOW } from "../shared/team.ts";
import { readJson } from "./files.ts";
import { providerEnvs } from "./paseo-config.ts";

type Entry = { autoCompactWindow?: unknown };
type Settings = Entry & { autoCompactEnabled?: unknown; env?: Record<string, unknown>; modelSettings?: Record<string, Entry | undefined> };

const set = (value: unknown) => !!value && !["0", "false"].includes(String(value).toLowerCase());

/** `window`: the one the user's settings give this model. `env`: the variable that beats every setting is set. `off`: no automatic shortening. */
export function ownAutoCompact(root: string, model: string | null | undefined): { window?: number; env: boolean; off: boolean } {
  const env = { ...process.env, ...providerEnvs("claude") };
  const user = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let window: number | undefined, on = true, vars: Record<string, unknown> = env;
  // Lowest first: the project's settings beat the user's, the local ones beat both.
  for (const file of [join(user, "settings.json"), join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")]) {
    const found = readJson<Settings | null>(file, null);
    if (!found || typeof found !== "object") continue;
    vars = { ...vars, ...found.env };
    if (typeof found.autoCompactEnabled === "boolean") on = found.autoCompactEnabled;
    // A window saved for the model beats the one for every model in the same file.
    const value = (model ? found.modelSettings?.[model] ?? found.modelSettings?.[model.replace(/\[.*\]$/, "")] : undefined)?.autoCompactWindow ?? found.autoCompactWindow;
    if (value === "auto") window = undefined;
    else if (typeof value === "number" && value >= CLAUDE_MIN_WINDOW) window = value;
  }
  return { ...(window ? { window } : {}), env: !!vars.CLAUDE_CODE_AUTO_COMPACT_WINDOW, off: !on || set(vars.DISABLE_AUTO_COMPACT) || set(vars.DISABLE_COMPACT) };
}
