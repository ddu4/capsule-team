import assert from "node:assert/strict";
import { test } from "node:test";
import { suggestSeats } from "../server/suggest.ts";

const many = (dir: string, n: number, ext = "ts") => Array.from({ length: n }, (_, i) => `${dir}/f${i}.${ext}`);
const owns = (files: string[]) => suggestSeats(files).seats.map((s) => `${s.name}: ${s.owns}`);

test("a monorepo gets one seat per large package, and names the rest", () => {
  const files = [...many("packages/core/src", 20), ...many("packages/ui", 12), ...many("apps/web", 9), ...many("tools", 5), ...many("packages/tiny", 1), ...many("scripts", 4), "README.md"];
  const r = suggestSeats(files);
  assert.deepEqual(r.seats.map((s) => s.name), ["core", "ui", "web", "tools"]);
  assert.deepEqual(r.seats[0].owns, ["packages/core"]);
  assert.deepEqual(r.unowned, ["packages/tiny", "scripts"]);
});

test("a folder with most of the code stays whole next to another code folder", () => {
  const r = suggestSeats([...many("games/quiz/src", 7), ...many("games/typo/src", 7), ...many("games/word-sort/src", 8), "games/test/a.mjs", "pipeline/pipeline.py", "pipeline/build_games.py", "pipeline/test/a.mjs", "scripts/serve.mjs", "package.json", "README.md"]);
  assert.deepEqual(r.seats.map((s) => `${s.name}: ${s.owns}`), ["games: games", "pipeline: pipeline"]);
  assert.deepEqual(r.unowned, ["scripts"]);
});

test("every code file belongs to a seat or is under something listed as not covered", () => {
  const files = [...many("src/server", 10), ...many("src/client", 8), "src/index.ts", "src/util/one.ts", "vite.config.ts", ...many("packages/a", 5), ...many("packages/b", 4), ...many("packages/c", 3), ...many("libs/d", 9), ...many("libs/e", 1), "packages/index.ts"];
  for (const list of [files, files.filter((f) => f.startsWith("src/")), files.filter((f) => !f.startsWith("src/"))]) {
    const r = suggestSeats(list);
    const named = [...r.seats.flatMap((s) => s.owns), ...r.unowned];
    for (const f of list) assert.ok(named.some((n) => f === n || f.startsWith(`${n}/`)), `${f} in ${named}`);
  }
  assert.deepEqual(suggestSeats(files.filter((f) => f.startsWith("src/"))).unowned, ["src/index.ts", "src/util"]);
});

test("one dominant source folder is split by its subfolders", () => {
  assert.deepEqual(owns([...many("src/server", 10), ...many("src/client", 8), ...many("tests", 3)]), ["server: src/server", "client: src/client", "tests: tests"]);
});

test("small, flat and empty repos still get a usable seat", () => {
  assert.deepEqual(owns(["src/a.ts", "test/a.ts"]), ["app: src", "test: test"]);
  assert.deepEqual(owns(["main.py", "util.py"]), ["app: **"]);
  assert.deepEqual(owns([]), ["app: **"]);
});

test("names stay unique and skip vendored code", () => {
  const seats = suggestSeats([...many("apps/api", 5), ...many("services/api", 4), ...many("vendor/x", 50), ...many("node_modules/y", 50)]).seats;
  assert.deepEqual(seats.map((s) => s.name), ["api", "services-api"]);
});
