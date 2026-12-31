// One color for each member: who has which, how it is kept, and that it can be told and read.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lettersOf, PALETTE, paletteFor, whoOf } from "../client/colors.ts";
import { contrast } from "../client/states.ts";
import { memberColors } from "../server/colors.ts";

function team(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "capsule-colors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".team"));
  writeFileSync(join(root, ".team", "team.toml"), "# the user's\n");
  return root;
}

test("a color is given once, stays when others come and go, and a freed one is used last", (t) => {
  const root = team(t), file = join(root, ".team", "run", "colors.json");
  assert.deepEqual(memberColors(root, ["builder", "reviewer", "livetest"]), { builder: 1, reviewer: 2, livetest: 3 });
  assert.equal(readFileSync(join(root, ".team", "team.toml"), "utf8"), "# the user's\n");
  // Another screen asks at the same time: the same answer, whatever its order.
  assert.deepEqual(memberColors(root, ["livetest", "builder", "reviewer"]), { builder: 1, reviewer: 2, livetest: 3 });
  // reviewer leaves; a new member gets an unused color, and reviewer's own is waiting when it comes back.
  assert.equal(memberColors(root, ["builder", "livetest", "writer"]).writer, 4);
  assert.equal(memberColors(root, ["builder", "livetest", "writer", "reviewer"]).reviewer, 2);
  const eight = ["builder", "livetest", "writer", "a", "b", "c", "d", "e"];
  const full = memberColors(root, eight);
  // Nothing unused was left, so e takes reviewer's, who keeps the record of it.
  assert.deepEqual([full.e, full.reviewer], [2, 2]);
  assert.equal(new Set(eight.map((n) => full[n])).size, 8);
  const ninth = memberColors(root, [...eight, "f"]);
  assert.equal(ninth.f, undefined);
  assert.deepEqual(ninth, full);
  // e holds it now, so reviewer comes back with another once one is free, and e keeps its own.
  const back = memberColors(root, ["reviewer", ...eight.filter((n) => n !== "writer")]);
  assert.deepEqual([back.e, back.reviewer], [2, 4]);
  assert.equal(memberColors(root, ["reviewer", ...eight])["reviewer"], 4);
  assert.equal(memberColors(root, [...eight, "reviewer"])["writer"], undefined);

  writeFileSync(file, "{ damaged");
  assert.deepEqual(memberColors(root, ["builder"]), { builder: 1 });
  writeFileSync(file, JSON.stringify({ colors: { a: 1, b: 1, c: 42 } }));
  assert.deepEqual(memberColors(root, ["a", "b", "c"]), { a: 1, b: 2, c: 3 });

  const none = mkdtempSync(join(tmpdir(), "capsule-colors-"));
  t.after(() => rmSync(none, { recursive: true, force: true }));
  memberColors(none, ["a"]);
  assert.equal(existsSync(join(none, ".team")), false);
});

test("letters and clones: two letters where the first is shared, a clone has its member's", () => {
  const names = ["supervisor", "writer", "api", "data", "docs", "auditor", "security"];
  assert.deepEqual(names.map((n) => lettersOf(n, names)), ["Su", "W", "Ap", "Da", "Do", "Au", "Se"]);
  const close = ["abba", "abbc", "abda", "acbc", "ab", "ab2"];
  assert.equal(new Set(close.map((n) => lettersOf(n, close))).size, close.length);
  assert.equal(lettersOf("abba", close.slice(0, 3)), lettersOf("abba", close)); // who joins later changes nobody's before it
  const team = { members: [{ name: "supervisor" }, { name: "builder" }, { name: "builder-copy1", copy: { of: "builder", chat: "c" } }] as never, colors: { builder: 1, supervisor: 5 } };
  assert.deepEqual(whoOf("builder", team), { color: 1, letters: "B", clone: false });
  assert.deepEqual(whoOf("builder-copy1", team), { color: 1, letters: "B", clone: true });
  assert.deepEqual(whoOf("builder-copy7", team), { color: 1, letters: "B", clone: true }); // gone
  assert.deepEqual([whoOf("supervisor", team).color, whoOf("stranger", team).color, whoOf("constructor", team).color], [0, 0, 0]);
});

test("bars are at least 3.0 against Paseo's light and dark backgrounds, letters 4.5 against their tile", () => {
  // The lightest and darkest surfaces of Paseo's own themes.
  for (const [palette, backgrounds] of [[PALETTE.light, ["#ffffff"]], [PALETTE.dark, ["#181b1a", "#000000"]]] as const) {
    assert.equal(palette.length, 9);
    for (const [color, letters] of palette) {
      for (const bg of backgrounds) assert.ok(contrast(color, bg)! >= 3, `${color} on ${bg}`);
      assert.ok(contrast(letters, color)! >= 4.5, `${letters} on ${color}`);
    }
  }
  assert.equal(paletteFor("#ffffff"), PALETTE.light);
  assert.equal(paletteFor("#181b1a"), PALETTE.dark);
});
