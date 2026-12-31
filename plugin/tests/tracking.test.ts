// The Tracking line and page: counts, search, filters, "n more" and what is said when there is nothing to list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countOf, emptyText, FEW, found, groupsOf, trackingCounts, trackingTitle } from "../client/tracking.ts";
import { knows } from "../shared/team.ts";

const lines = (n: number, text: string) => Array.from({ length: n }, (_, i) => `${text} ${i + 1}`);
const all = knows.parse({ groups: [
  { title: "Backlog", lines: ["A dark mode", ...lines(5, "Later")], sources: ["From the team board, finding A-128-F6 · SX-OPQ-001", ...lines(5, "src")] },
  { title: "Your decisions", lines: ['"Never push the release."'], sources: ["Your words: “Never push the release.” · SX-DEC-001"] },
  { title: "Accepted risks", lines: ["a double click sends two (rare)"], sources: ["Team board, 2026-12-25 · finding A-001-F2"] },
  { title: "Members", lines: ["api: Is careless"] },
  { title: "Goal", lines: ["Ship the release by May"] },
] });
const empty = knows.parse({ groups: [] });
const broken = knows.parse({ problem: "The saved knowledge could not be read.", groups: [{ title: "Accepted risks", lines: ["a double click"] }] });

test("the line's total and counts are what the page lists", () => {
  assert.equal(trackingTitle(all), "Tracking · 10");
  assert.equal(trackingCounts(all), "6 in the backlog · 1 decided by you · 1 accepted risk · 2 notes");
  assert.equal(groupsOf(all).reduce((n, g) => n + g.entries.length, 0), 10);
  for (const kind of ["all", "backlog", "yours", "risks", "notes"] as const) assert.equal(found(all, kind, "").count, countOf(all, kind));
  assert.deepEqual(["backlog", "yours", "risks", "notes"].map((k) => countOf(all, k as never)), [6, 1, 1, 2]);
});

test("search takes every word, in the text or the source, and a filter narrows it", () => {
  const hits = (kind: "all" | "notes", search: string) => found(all, kind, search).groups.flatMap((g) => g.entries.map((e) => e.text));
  assert.deepEqual(hits("all", "  RELEASE "), ['"Never push the release."', "Ship the release by May"]);
  assert.deepEqual(hits("all", "release push"), ['"Never push the release."']);
  assert.deepEqual(hits("all", "a-128-f6"), ["A dark mode"]);
  assert.deepEqual(hits("notes", "release"), ["Ship the release by May"]);
  assert.equal(found(all, "notes", "release").of, 2);
  assert.equal(emptyText(all, "notes", "release"), null);
});

test("no hits, an empty part and an empty team each say so", () => {
  assert.equal(emptyText(all, "all", "zebra"), "Nothing matches “zebra”.");
  assert.equal(emptyText(all, "yours", "zebra"), "Nothing in Yours matches “zebra”.");
  assert.equal(trackingTitle(empty), "Tracking · 0");
  assert.equal(trackingCounts(empty), "Nothing is tracked yet.");
  assert.equal(emptyText(empty, "all", ""), "Nothing is tracked yet.");
  assert.equal(emptyText(empty, "backlog", "x"), "Nothing in Backlog yet.");
});

test("an unreadable file is said instead of a count, and what could be read is listed", () => {
  assert.equal(trackingTitle(broken), "Tracking");
  assert.equal(trackingCounts(broken), "The saved knowledge could not be read.");
  assert.equal(found(broken, "all", "").count, 1);
  assert.equal(emptyText(broken, "all", ""), null);
  assert.equal(emptyText(knows.parse({ groups: [], problem: "x" }), "all", ""), null, "the problem line says it");
});

test("a group shows a few and has the rest to show", () => {
  const [backlog, yours] = groupsOf(all);
  assert.equal(backlog.entries.length - FEW(backlog.kind), 2);
  assert.ok(yours.entries.length <= FEW(yours.kind));
});

test("lines from an older server, without sources, are listed", () => {
  const old = knows.parse({ groups: [{ title: "The user's decisions", lines: ["x"] }] });
  assert.deepEqual(groupsOf(old), [{ title: "The user's decisions", kind: "yours", entries: [{ text: "x", source: undefined }] }]);
});
