// One color for each member, in .team/run/colors.json: given once, kept when members come and go, also for those that left.
// Only the number of a color is stored (1 to 8); client/colors.ts has the colors. A missing or damaged file is made anew.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./core/kn.ts";

export const COLORS = 8;
const fileOf = (root: string) => join(root, ".team", "run", "colors.json");

/** As stored. A color may be there twice: that of somebody who is gone, and of who got it since. `now`: who held one at the last read. */
function stored(root: string): { colors: Map<string, number>; now: string[] } {
  const colors = new Map<string, number>();
  let now: string[] = [];
  try {
    const found = JSON.parse(readFileSync(fileOf(root), "utf8")) as { colors?: unknown; now?: unknown };
    for (const [name, color] of Object.entries(found.colors ?? {})) {
      if (Number.isInteger(color) && color >= 1 && color <= COLORS) colors.set(name, color as number);
    }
    if (Array.isArray(found.now)) now = found.now.filter((n) => typeof n === "string");
  } catch { /* given again */ }
  return { colors, now };
}

/**
 * The colors by member name, after giving one to each of `present` (the members now in the team, without the supervisor and clones) that
 * has none. A color nobody ever had comes first, then one of somebody who is gone, who keeps the record of it. No two that are present
 * share one: who was there at the last read keeps it, so one who comes back to a color that is held gets another. A ninth member has
 * none. Synchronous, so two screens get the same answer.
 */
export function memberColors(root: string, present: readonly string[]): Record<string, number> {
  const { colors, now } = stored(root), all = Array.from({ length: COLORS }, (_, i) => i + 1);
  const before = JSON.stringify([[...colors], [...now].sort()]);
  const held = new Set<number>(), left: string[] = [];
  for (const name of [...present.filter((n) => now.includes(n)), ...present.filter((n) => !now.includes(n))]) {
    const own = colors.get(name);
    if (own !== undefined && !held.has(own)) held.add(own);
    else left.push(name);
  }
  const shown = new Map(colors);
  for (const name of left) {
    const used = new Set(colors.values());
    const free = all.find((c) => !used.has(c)) ?? all.find((c) => !held.has(c));
    // With none free, one it had before stays on record, but is not shown beside who holds it now.
    if (free === undefined) { shown.delete(name); continue; }
    held.add(free);
    colors.set(name, free);
    shown.set(name, free);
  }
  const holders = present.filter((n) => shown.has(n));
  if (JSON.stringify([[...colors], [...holders].sort()]) !== before && existsSync(join(root, ".team"))) {
    try {
      mkdirSync(dirname(fileOf(root)), { recursive: true });
      writeTextAtomic(fileOf(root), `${JSON.stringify({ colors: Object.fromEntries(colors), now: holders })}\n`);
    } catch (e) { console.error("[capsule] the members' colors could not be saved:", e); }
  }
  return Object.fromEntries(shown);
}
