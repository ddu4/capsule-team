// Suggests seats and the folders they own from the file list alone. No model call.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";

const CODE = /\.(tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|cpp|cc|c|h|hpp|m|mm|scala|ex|exs|dart|vue|svelte|astro|css|scss|sql|sh|lua|zig|proto|tf|bicep|html|gd|glsl)$/i;
const CONTAINERS = new Set(["packages", "apps", "services", "libs", "crates", "modules", "plugins", "components", "projects", "cmd", "internal"]);
const SKIP = new Set(["node_modules", "dist", "build", "out", "vendor", "target", "coverage", "third_party", "assets", "public", "static"]);
/** They serve the other folders, so they do not make a second area of work by themselves. */
const HELPERS = new Set(["tests", "test", "__tests__", "spec", "specs", "e2e", "scripts", "docs", "examples", "example", "benchmarks", "fixtures", "hack", "ci"]);
const MAX_SEATS = 4;
const MIN_FILES = 2;
const MIN_HELPER_FILES = 3;

export type SeatSuggestion = { name: string; owns: string[]; files: number; why: string };

function listFiles(root: string): string[] {
  const git = spawnSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (git.status === 0) return git.stdout.split("\0").filter(Boolean);
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (e.name.startsWith(".") || SKIP.has(e.name) || out.length > 20_000) continue;
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory() && depth < 6) walk(path, depth + 1);
      else if (e.isFile()) out.push(path);
    }
  };
  walk("", 0);
  return out;
}

const seatName = (folder: string) => {
  const name = basename(folder).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 40);
  return name === "src" ? "app" : name.length < 2 ? "seat" : name;
};

const helper = (folder: string) => HELPERS.has(basename(folder).toLowerCase());
const enough = (folder: string, n: number) => n >= (helper(folder) ? MIN_HELPER_FILES : MIN_FILES);

export function suggestSeats(files: readonly string[]): { seats: SeatSuggestion[]; unowned: string[] } {
  const code = files.filter((f) => CODE.test(f) && !f.split("/").some((p) => p.startsWith(".") || SKIP.has(p)));
  /** Code files per folder directly below `parent`. */
  const below = (parent: string) => {
    const start = parent ? `${parent}/` : "", groups = new Map<string, number>();
    for (const f of code) {
      const rest = f.startsWith(start) ? f.slice(start.length).split("/") : [];
      if (rest.length > 1) groups.set(start + rest[0], (groups.get(start + rest[0]) ?? 0) + 1);
    }
    return groups;
  };
  const folders = new Map<string, number>();
  for (const [dir, n] of below("")) {
    const parts = CONTAINERS.has(dir) ? [...below(dir)].filter(([d, k]) => enough(d, k)) : [];
    for (const [d, k] of parts.length ? parts : [[dir, n] as const]) folders.set(d, k);
  }
  // A folder is split into its own subfolders only when it is the only code folder, apart from helpers such as tests and scripts.
  // Next to other code it stays whole, however large it is: the repo's own top level says better where the seams are.
  const main = [...folders].filter(([d]) => !helper(d));
  if (main.length === 1) {
    const parts = [...below(main[0][0])].filter(([d, k]) => enough(d, k));
    if (parts.length >= 2) {
      folders.delete(main[0][0]);
      for (const [d, k] of parts) folders.set(d, k);
    }
  }
  const bySize = [...folders].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const large = bySize.filter(([d, n]) => enough(d, n)).slice(0, MAX_SEATS);
  const chosen = large.length ? large : bySize.slice(0, 2); // a repo too small to rank still gets its code folders
  if (!chosen.length) return { seats: [{ name: "app", owns: ["**"], files: code.length, why: code.length ? "All code is in the top folder" : "No code yet; one seat owns everything" }], unowned: [] };

  const names = new Set<string>();
  const seats = chosen.map(([folder, n]) => {
    let name = seatName(folder);
    if (names.has(name)) name = seatName(folder.split("/").slice(-2).join("-"));
    while (names.has(name)) name += "-2";
    names.add(name);
    return { name, owns: [folder], files: n, why: `${n} code file${n === 1 ? "" : "s"} in ${folder}/` };
  });
  // Every code file is in a seat or under something named here: the highest folder that no seat owns part of.
  const owned = chosen.map(([f]) => f);
  const unowned = new Set<string>();
  for (const f of code) {
    if (owned.some((o) => f.startsWith(`${o}/`))) continue;
    const parts = f.split("/");
    let depth = 1;
    while (depth < parts.length && owned.some((o) => o.startsWith(`${parts.slice(0, depth).join("/")}/`))) depth++;
    unowned.add(parts.slice(0, depth).join("/"));
  }
  return { seats, unowned: [...unowned].sort() };
}

export const suggestFor = (root: string) => suggestSeats(listFiles(root));
