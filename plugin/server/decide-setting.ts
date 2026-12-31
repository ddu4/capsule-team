// Who decides a stopped request: the team's one setting.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./core/kn.ts";
import { eventsDir } from "./paseo-config.ts";

/** Outside the workspace, so no tool of a member writes it unasked. There is no file for a team that never chose. */
export type DecideSettings = { v: 1; on?: boolean };
const settingsFile = (root: string) => join(eventsDir(root), "decides.json");

const valid = (x: unknown): x is DecideSettings => {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const { v, on, ...more } = x as Record<string, unknown>;
  return v === 1 && (on === undefined || typeof on === "boolean") && !Object.keys(more).length;
};

/** `ask`: the team was never asked, so the user decides as before. A file that is not wholly understood delegates nothing. */
export function decidesState(root: string): "ask" | "on" | "off" | "unreadable" {
  if (!existsSync(settingsFile(root))) return "ask";
  try {
    const s: unknown = JSON.parse(readFileSync(settingsFile(root), "utf8"));
    if (valid(s)) return s.on === undefined ? "ask" : s.on ? "on" : "off";
  } catch (e) {
    console.error("[capsule] who decides could not be read, so the user does:", e);
  }
  return "unreadable";
}
export const delegated = (root: string) => decidesState(root) === "on";

/** For the user's screen and a new team only: no agent tool calls this. An unreadable file is replaced. */
export function setDecides(root: string, on: boolean) {
  const file = settingsFile(root);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeTextAtomic(file, `${JSON.stringify({ v: 1, on }, null, 1)}\n`);
}
