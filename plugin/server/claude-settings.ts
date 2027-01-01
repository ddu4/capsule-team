// What the user's own Claude Code settings say about shortening chats. Read only. Company-managed settings are not read.
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_MIN_WINDOW } from "../shared/team.ts";
import { readJson } from "./files.ts";
import { providerEnvs } from "./paseo-config.ts";

type Entry = { autoCompactWindow?: unknown };
type Settings = Entry & { autoCompactEnabled?: unknown; env?: Record<string, unknown>; modelSettings?: Record<string, Entry | undefined> };

const set = (value: unknown) => !!value && !["0", "false"].includes(String(value).toLowerCase());

/** A model as settings may name it: plain, or the Bedrock way ("us.anthropic.claude-…-v1:0"). `version` is Bedrock's own, `size` the "[1m]". */
function named(name: string) {
  const [, rest, size = ""] = /^(.*?)(\[.*\])?$/.exec(name)!;
  const bedrock = /^(?:[a-z-]+\.)?anthropic\./.exec(rest)?.[0];
  const version = bedrock ? /-v\d+(?::\d+)?$/.exec(rest)?.[0] : undefined;
  return { base: rest.slice(bedrock?.length ?? 0, rest.length - (version?.length ?? 0)), version, size };
}

/** What a file saved for this model. Under several of its names the smallest size counts, so that none of the user's is exceeded. */
function savedFor(saved: Settings["modelSettings"], model: string): unknown {
  const own = exactly(saved, model);
  const want = named(model);
  const others = Object.entries(saved ?? {}).flatMap(([name, entry]) => {
    const is = named(name), same = is.base === want.base && (!is.size || is.size === want.size) && (!is.version || !want.version || is.version === want.version);
    return same && entry?.autoCompactWindow !== undefined ? [entry.autoCompactWindow] : [];
  });
  const sizes = [own, ...others].filter((v): v is number => typeof v === "number" && v >= CLAUDE_MIN_WINDOW);
  return sizes.length ? Math.min(...sizes) : own ?? others[0];
}

/** What a file saved under the very name, which is what Claude Code is known to read. */
const exactly = (saved: Settings["modelSettings"], model: string) => (saved?.[model] ?? saved?.[model.replace(/\[.*\]$/, "")])?.autoCompactWindow;

/**
 * `window`: the one the user's settings give this model. `byName`: another of its names says so, which Claude Code may not see.
 * `env`: the variable that beats every setting is set. `off`: no automatic shortening.
 */
export function ownAutoCompact(root: string, model: string | null | undefined): { window?: number; byName?: boolean; env: boolean; off: boolean } {
  const env = { ...process.env, ...providerEnvs("claude") };
  const user = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let named: number | undefined, exact: number | undefined, on = true, vars: Record<string, unknown> = env;
  const counted = (value: unknown, before: number | undefined) =>
    value === "auto" ? undefined : typeof value === "number" && value >= CLAUDE_MIN_WINDOW ? value : before;
  // Lowest first: the project's settings beat the user's, the local ones beat both.
  for (const file of [join(user, "settings.json"), join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")]) {
    const found = readJson<Settings | null>(file, null);
    if (!found || typeof found !== "object") continue;
    vars = { ...vars, ...found.env };
    if (typeof found.autoCompactEnabled === "boolean") on = found.autoCompactEnabled;
    // A window saved for the model beats the one for every model in the same file.
    named = counted((model ? savedFor(found.modelSettings, model) : undefined) ?? found.autoCompactWindow, named);
    exact = counted((model ? exactly(found.modelSettings, model) : undefined) ?? found.autoCompactWindow, exact);
  }
  // The smaller, whether or not Claude Code matches the other names itself.
  const window = named === undefined ? exact : exact === undefined ? named : Math.min(named, exact);
  return { ...(window ? { window } : {}), ...(named !== exact ? { byName: true } : {}), env: !!vars.CLAUDE_CODE_AUTO_COMPACT_WINDOW, off: !on || set(vars.DISABLE_AUTO_COMPACT) || set(vars.DISABLE_COMPACT) };
}
