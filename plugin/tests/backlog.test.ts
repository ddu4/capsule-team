// The supervisor's backlog: what close shows of it, how an entry leaves, and taking over the rows on the board.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { found, trackingTitle } from "../client/tracking.ts";
import { everything, syncBacklog } from "../server/backlog.ts";
import { Board } from "../server/core/board.ts";
import { kn, noLogins, search } from "../server/knowledge.ts";
import { pageText, pageView, teamPage } from "../server/page.ts";
import { knownText, knownView, remember, stored, trackedOf, trackingOf } from "../server/supervisor.ts";
import { setUp } from "./paseo.ts";

async function team(t: import("node:test").TestContext) {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor"), board = () => new Board(x.root);
  const save = (input: object) => x.call(sup, "remember", input);
  let n = 0;
  const assign = async () => { await x.call(sup, "assign", { seat: "api", summary: "Work", ask: "work" }); return `A-${String(++n).padStart(3, "0")}`; };
  const close = (assignment: string, outcome = "done") => x.call(sup, "close", { assignment, outcome, learned: "nothing new", user_decided: [] });
  const shown = (text: string) => [...text.matchAll(/^- (SX-OPQ-\d+)/gm)].map((m) => m[1]);
  const waiting = () => stored(board()).filter((i) => i.tags?.includes("backlog")).map((i) => i.statement);
  return { ...x, sup, board, save, assign, close, shown, waiting };
}

test("a request that must wait is shown at the next close and after a compaction", async (t) => {
  const x = await team(t);
  await x.save({ part: "backlog", text: "A dark mode, after the launch" });
  assert.match(knownText(x.board()), /^Backlog:\n- SX-OPQ-001 A dark mode, after the launch$/);
  assert.match(await x.close(await x.assign()), /\n1 on the backlog\..*\n- SX-OPQ-001 A dark mode, after the launch/s);
});

test("close shows the total and five, and the others come at the next close", async (t) => {
  const x = await team(t);
  for (let n = 1; n <= 8; n++) await x.save({ part: "backlog", text: `Request ${n}` });
  const first = await x.close(await x.assign()), second = await x.close(await x.assign());
  assert.match(first, /8 on the backlog\./);
  assert.deepEqual(x.shown(first), [8, 7, 6, 5, 4].map((n) => `SX-OPQ-00${n}`));
  assert.deepEqual(x.shown(second).slice(0, 3), [3, 2, 1].map((n) => `SX-OPQ-00${n}`));
  assert.equal(x.shown(second).length, 5);
});

test("an entry is started, kept or dropped with a reason, and none leaves without one of these", async (t) => {
  const x = await team(t);
  for (const text of ["Start me", "Keep me", "Drop me"]) await x.save({ part: "backlog", text });
  await assert.rejects(x.save({ id: "SX-OPQ-003" }), /leaves with drop \(why\) or done_by/);
  await assert.rejects(x.save({ id: "SX-OPQ-003", drop: " " }), /say why/);
  await assert.rejects(x.save({ id: "SX-OPQ-001", done_by: "A-009" }), /no assignment A-009/);
  assert.match(await x.save({ id: "SX-OPQ-003", drop: "the user no longer wants it" }), /^Dropped/);
  assert.match(search(x.board(), "SX-OPQ-003").items[0], /Drop me \[off the backlog: dropped: the user no longer wants it\]/);
  assert.equal(search(x.board(), "drop", { seat: "supervisor" }).total, 1);

  const cancelled = await x.assign();
  await x.save({ id: "SX-OPQ-001", done_by: cancelled });
  assert.match(knownText(x.board()), new RegExp(`Start me \\(${cancelled} does it\\)`));
  const back = await x.close(cancelled, "cancelled");
  assert.match(back, /Back on the backlog: SX-OPQ-001\./);
  assert.deepEqual(x.shown(back), ["SX-OPQ-002", "SX-OPQ-001"]);

  const work = await x.assign();
  await x.save({ id: "SX-OPQ-001", done_by: work });
  const done = await x.close(work);
  assert.match(done, new RegExp(`Off the backlog, done in ${work}: SX-OPQ-001\\.`));
  assert.deepEqual(x.shown(done), ["SX-OPQ-002"]);
  assert.deepEqual(x.waiting(), ["Keep me"]);
  assert.match(search(x.board(), "SX-OPQ-001").items[0], new RegExp(`off the backlog: done in ${work}`));
});

test("thirty entries take no room from the goal, the user's decisions and the members", async (t) => {
  const x = await team(t);
  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  for (let n = 1; n <= 9; n++) {
    remember(x.board(), { part: "decision", userSaid: `Decision ${n}: ${"keep it that way ".repeat(10)}.` });
    remember(x.board(), { part: "member", member: "api", text: `Note ${n}: ${"is careless with tests ".repeat(7)}` });
  }
  const before = knownText(x.board());
  assert.ok(before.length > 3400 && !before.includes(" more)"), `near the limit and whole: ${before.length}`);
  for (let n = 1; n <= 30; n++) remember(x.board(), { part: "backlog", text: `Request ${n}: ${"long words ".repeat(14)}` });
  const text = knownText(x.board());
  assert.ok(text.startsWith(`${before}\nBacklog:\n`), text);
  const entries = text.match(/^- SX-OPQ-/gm)?.length ?? 0;
  assert.ok(entries >= 1 && entries < 5 && text.includes(`\n(${30 - entries} more)\n`), text);
});

test("a row with a checksum neither hides the other backlog entries nor gets lost, waiting or done", async (t) => {
  const x = await team(t);
  const sum = `sha512-${"Ab3+/x9Q".repeat(10)}Zz4Qw1==`;
  x.board().decision("Backlog: A-001-F1 an ordinary entry", "later");
  x.board().decision(`Backlog: A-001-F2 pin the download to ${sum}`, `the file is ${sum}`);
  assert.deepEqual(x.waiting().sort(), ["A-001-F1 an ordinary entry (later)", "A-001-F2 pin the download to sha512-… (the file is sha512-…)"]);
  x.board().decision("Backlog done: A-001-F2 fixed", `pinned to ${sum}`);
  assert.deepEqual(x.waiting(), ["A-001-F1 an ordinary entry (later)"]);
  assert.match(search(x.board(), "download", { seat: "supervisor" }).items[0], /off the backlog: done: fixed pinned to sha512-…/);
});

test("every close says how many wait, also none, and also a later settle", async (t) => {
  const x = await team(t);
  const first = await x.assign();
  assert.match(await x.close(first), /\n0 on the backlog\./);
  await x.save({ part: "backlog", text: "A dark mode" });
  const second = await x.assign();
  await x.close(second);
  x.board().decision(`Backlog: ${first}-F1 a slow page`, "later");
  const later = await x.call(x.sup, "close", { assignment: first, settle: [`F1: fixed ${second}, done there`] });
  assert.match(later, /Off the backlog: .*F1[\s\S]*\n1 on the backlog\..*\n- SX-OPQ-001 A dark mode/);
});

test("the Tracking page has by part: backlog, decisions, risks, how the work fits, members, then the rest, each entry once, whole and with its source", async (t) => {
  const x = await team(t);
  const view = async () => ({ knows: knownView(x.board()), page: pageView(await teamPage(x, x.board(), x.root)) });
  assert.deepEqual((await view()).knows, { groups: [], problem: undefined }, "nothing saved, and no file");

  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  remember(x.board(), { part: "decision", userSaid: "Use cookies." });
  remember(x.board(), { part: "member", member: "api", text: "Is careless with tests" });
  const long = `the retry runs twice when ${"the server is slow and ".repeat(12)}the user clicks again`;
  x.board().decision(`Backlog: A-001-F1 ${long}`, "needs a test server");
  x.board().decision("Accepted risk: A-001-F2 a double click sends two", "rare");
  await x.save({ part: "backlog", text: "A dark mode" });
  const work = await x.assign();
  await x.save({ id: "SX-OPQ-002", done_by: work });

  const { knows, page } = await view();
  assert.deepEqual(knows.groups.map((g) => [g.title, g.lines]), [
    ["Backlog", [`${long} (needs a test server)`, `A dark mode (being done in ${work})`]],
    ["Your decisions", ['"Use cookies."']],
    ["Accepted risks", ["a double click sends two (rare)"]],
    ["Members", ["api: Is careless with tests"]],
    ["Goal", ["Ship the shop by May"]],
  ]);
  const sources = knows.groups.flatMap((g) => g.sources!);
  assert.equal(sources.length, 6);
  assert.match(sources[0], /^From the team board, finding A-001-F1 · SX-OPQ-\d+$/);
  assert.match(sources[1], /^Saved by the supervisor on \d{4}-\d\d-\d\d · SX-OPQ-\d+$/);
  assert.match(sources[2], /^Your words: “Use cookies\.” · SX-DEC-001$/);
  assert.match(sources[3], /^Team board, \d{4}-\d\d-\d\d · finding A-001-F2$/);
  assert.match(sources[4], /^Saved by the supervisor on \d{4}-\d\d-\d\d · SX-FCT-\d+$/);
  assert.doesNotMatch(JSON.stringify(page), /Backlog|Accepted risks|dark mode|double click/, "not a second time in Worth knowing");
  assert.match(pageText(await teamPage(x, x.board(), x.root)), /Backlog: [\s\S]*Accepted risks: A-001-F2/, "the supervisor's page keeps them");
});

test("the view cuts exactly the imported id off a row, and nothing off what the supervisor worded", async (t) => {
  const x = await team(t);
  x.board().decision("Backlog: A-001-F1#2 Review the second finding", "later");
  x.board().decision("Backlog: A-001-F2 an old wording", "later");
  stored(x.board());
  await x.save({ part: "backlog", text: "A-001-F3 needs follow-up" });
  const id = stored(x.board()).find((i) => i.tags?.includes("ref:A-001-F2"))!.id;
  await x.save({ id, text: "A-001-F2 waits for the server" });
  assert.deepEqual([...knownView(x.board()).groups[0].lines].sort(), ["A-001-F2 waits for the server", "A-001-F3 needs follow-up", "Review the second finding (later)"]);
  assert.ok(knownView(x.board()).groups[0].sources!.some((s) => /^From the team board, finding A-001-F2, reworded by the supervisor on \d{4}-/.test(s)));
});

test("a source names every citation, a line of code with its commit, and search finds them", async (t) => {
  const x = await team(t);
  const sha = "bea16550123456789abcdef0123456789abcdef0";
  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  kn(x.board(), ["add", "--seat", "supervisor", "--json", JSON.stringify([{ kind: "fact", statement: "The retry is in example.ts", confidence: "verified",
    citations: [{ type: "code", ref: "plugin/server/example.ts:42", sha }, { type: "doc", ref: "supervisor 2026-12-25 handover.md:17" }, { type: "doc", ref: "docs/fallback.md:17" }] }])]);
  const sources = knownView(x.board()).groups.flatMap((g) => g.sources!);
  assert.ok(sources.includes(`code: plugin/server/example.ts:42@${sha} · doc: supervisor 2026-12-25 handover.md:17 · doc: docs/fallback.md:17 · SX-FCT-002`), sources.join("\n"));
  for (const q of ["bea1655", "handover.md", "docs/fallback.md"]) assert.equal(found(knownView(x.board()), "all", q).count, 1, q);

  kn(x.board(), ["add", "--seat", "supervisor", "--json", JSON.stringify([{ kind: "fact", statement: "Retries were agreed", confidence: "observed",
    citations: [{ type: "turn", ref: "supervisor 2026-12-25 planning chat, turn 17" }] }])]);
  const turn = knownView(x.board()).groups.flatMap((g) => g.sources!).find((s) => s.includes("planning chat"));
  assert.equal(turn, "turn: supervisor 2026-12-25 planning chat, turn 17 · SX-FCT-003");
  assert.equal(found(knownView(x.board()), "all", "planning chat").count, 1);
});

test("an archive that cannot be read is named, not the healthy file", { skip: process.getuid?.() === 0 }, async (t) => {
  const x = await team(t);
  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  const archive = join(x.root, ".team/seats/supervisor/knowledge.archive.jsonl");
  writeFileSync(archive, "");
  chmodSync(archive, 0o000);
  assert.match(knownView(x.board()).problem!, /seats\/supervisor\/knowledge\.archive\.jsonl\.$/);
});

test("a knowledge file that cannot be read is said in the section and breaks nothing else", async (t) => {
  const x = await team(t);
  await x.save({ part: "backlog", text: "A dark mode" });
  x.board().decision("Accepted risk: A-001-F2 a double click", "rare");
  writeFileSync(join(x.root, ".team/seats/supervisor/knowledge.jsonl"), "not json\n");
  const knows = knownView(x.board());
  assert.match(knows.problem!, /could not be read/);
  assert.deepEqual(knows.groups.map((g) => g.title), ["Accepted risks", "Other"]);
  assert.deepEqual(knows.groups[1].lines, ["Unreadable line: not json"]);
  const items = await teamPage(x, x.board(), x.root);
  assert.match(pageText(items), /Backlog: \(it could not be read\)/);
});

test("an entry with a mistyped status is shown as unreadable, a retired one is not", async (t) => {
  const x = await team(t);
  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  const path = join(x.root, ".team/seats/supervisor/knowledge.jsonl");
  const good = readFileSync(path, "utf8").trim();
  const item = (id: string, status: string, statement: string) => JSON.stringify({ ...JSON.parse(good), id, status, statement });
  writeFileSync(path, `${good}\n${item("SX-FCT-090", "actve", "Legible text with a typo in status")}\n${item("SX-FCT-091", "retired", "Old news")}\n`);
  const all = knownView(x.board()).groups.flatMap((g) => g.lines).join("\n");
  assert.match(all, /Ship the shop by May/);
  assert.match(all, /^Unreadable line: .*Legible text with a typo in status/m);
  assert.doesNotMatch(all, /Old news/);
});

test("one malformed entry does not hide the others, and is shown as far as it can be read", async (t) => {
  const x = await team(t);
  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  const path = join(x.root, ".team/seats/supervisor/knowledge.jsonl");
  const good = readFileSync(path, "utf8").trim();
  const item = (id: string, more: object) => JSON.stringify({ ...JSON.parse(good), id, tags: [], ...more });
  for (const citations of [[{ type: "turn" }], [null], "handover.md", [{ type: "code", ref: 7 }]]) {
    writeFileSync(path, `${good}\n${item("SX-FCT-009", { statement: "A bad citation", citations })}\n`);
    const lines = knownView(x.board()).groups.flatMap((g) => g.lines);
    assert.ok(lines.includes("Ship the shop by May") && lines.includes("A bad citation"), JSON.stringify(citations));
  }
  writeFileSync(path, `${good}\n${item("SX-FCT-010", { statement: 12, tags: [3] })}\n{"id": "SX-FCT-011", "statement": "cut off\n`);
  const view = knownView(x.board()), all = view.groups.flatMap((g) => g.lines).join("\n");
  assert.match(view.problem!, /could not be read/);
  assert.match(all, /Ship the shop by May/);
  assert.match(all, /^12$/m);
  assert.match(all, /Unreadable line: \{"id": "SX-FCT-011", "statement": "cut off$/m);
});

test("the Team view carries the counts only, and the page is read by itself", async (t) => {
  const x = await team(t);
  const long = `${"turn 3 said so ".repeat(14_000)}END`;
  await x.save({ part: "backlog", text: "A dark mode" });
  kn(x.board(), ["add", "--seat", "supervisor", "--json", JSON.stringify([{ kind: "fact", statement: "Long source", confidence: "observed", citations: [{ type: "doc", ref: long }] }])]);
  const knows = trackingOf(x.board()), small = trackedOf(knows);
  assert.ok(long.length > 200_000 && knows.groups.flatMap((g) => g.sources!).some((s) => s.includes(long)), "the page shows it whole");
  assert.ok(JSON.stringify(small).length < 300);
  assert.deepEqual([small.counts.notes, small.counts.backlog, trackingTitle(small)], [1, 1, "Tracking · 2"]);
  assert.equal(trackedOf(trackingOf(x.board())).version, small.version, "nothing changed, nothing to read again");
  remember(x.board(), { part: "goal", text: "Ship the shop by May" });
  assert.notEqual(trackedOf(trackingOf(x.board())).version, small.version);
});

test("a login in an address is in no field of the page", async (t) => {
  const x = await team(t);
  const url = "https://bob:hunter2@host.example/x";
  await x.save({ part: "goal", text: "Ship it" });
  kn(x.board(), ["add", "--seat", "supervisor", "--json", JSON.stringify([{ kind: "fact", statement: `Deploys pull ${url}`, confidence: "observed", tags: [`member:${url}`], citations: [{ type: "doc", ref: url }] }])]);
  x.board().decision(`Accepted risk: A-001-F2 ${url} is slow`, `see ${url}`);
  x.board().decision(`Backlog: A-001-F1 move off ${url}`, "later");
  const all = JSON.stringify([trackingOf(x.board()), pageView(await teamPage(x, x.board(), x.root))]);
  assert.doesNotMatch(all, /hunter2|bob:/);
  assert.match(all, /https:\/\/…@host\.example\/x/);
  for (const [text, shown] of [
    ["git+ssh://token@host/r.git", "git+ssh://…@host/r.git"], ["postgres://u:p@ss@db:5432/a", "postgres://…@db:5432/a"], ["https://u:pa/ss@host", "https://…@host"],
    ["clone https://bob:hunt…", "clone https://…"], ["http://localhost:8080/@scope/pkg", "http://localhost:8080/@scope/pkg"], ["see https://host/a?to=b@c.example", "see https://host/a?to=b@c.example"], ["mail bob@host.example", "mail bob@host.example"],
  ]) assert.equal(noLogins(text), shown, text);
});

test("a line that an unescaped U+0085, U+2028 or U+2029 broke is repaired, and only that", async (t) => {
  const x = await team(t), path = join(x.root, ".team/seats/supervisor/knowledge.jsonl");
  await x.save({ part: "backlog", text: "A dark mode" });
  await x.save({ part: "backlog", text: "A login page" });
  const before = readFileSync(path, "utf8"), [first, second] = before.split("\n");
  for (const c of ["\x85", "\u2028", "\u2029"]) {
    writeFileSync(path, `${first.replace("A dark mode", `A dark${c}mode`)}\n${second}\n`);
    await x.save({ part: "backlog", text: `After ${c.charCodeAt(0)}` });
    assert.ok(readFileSync(path, "utf8").startsWith(before), readFileSync(path, "utf8"));
    writeFileSync(path, before);
  }
  // Anything else that is wrong is left for the user, byte for byte.
  const broken = first.replace("A dark mode", "A dark\x85mode");
  for (const bad of [`${broken}\nnot json\n`, `${broken}\n{}\n`, `${first.replace("A dark mode", "A dark\nmode")}\n${second}\n`, `${first}\x85x\n`]) {
    writeFileSync(path, bad);
    await assert.rejects(x.save({ part: "backlog", text: "More" }), /could not be read|missing/, JSON.stringify(bad));
    assert.equal(readFileSync(path, "utf8"), bad);
  }
  // The same line in the archive alone, which only a write reads.
  writeFileSync(path, `${second}\n`);
  const archive = join(x.root, ".team/seats/supervisor/knowledge.archive.jsonl");
  writeFileSync(archive, `${broken}\n`);
  await x.save({ part: "backlog", text: "After the archive" });
  assert.equal(readFileSync(archive, "utf8"), `${first}\n`);
});

test("the backlog on the board is taken over once, with its full text, and follows what is written to the board later", async (t) => {
  const x = await team(t);
  const long = `the retry runs twice when ${"the server is slow and ".repeat(12)}the user clicks again`;
  const row = (decision: string, why = "later") => x.board().decision(decision, why);
  row(`Backlog: A-001-F1 ${long}`, "needs a test server");
  syncBacklog(x.board());
  row("Backlog: A-001-F2 no test for a wrong password");
  row("Backlog: A-001-F3 done already");
  row("Backlog done: A-001-F3 (fixed in A-002)");
  row("Accepted risk: A-001-F4 a double click");
  // As after a move that was cut off: the first entry is there, the second only on the board.
  assert.deepEqual(everything(x.board()).map((i) => i.tags?.[1]), ["ref:A-001-F1"]);
  remember(x.board(), { part: "backlog", text: "Something of its own" });
  syncBacklog(x.board());
  syncBacklog(x.board());
  const taken = () => x.waiting().map((s) => /^A-\d+-F\d+/.exec(s)?.[0]).filter(Boolean).sort();
  assert.deepEqual(taken(), ["A-001-F1", "A-001-F2"]);
  const id = stored(x.board()).find((i) => i.tags?.includes("ref:A-001-F1"))!.id;
  assert.ok(search(x.board(), id).items[0].includes(`Backlog: A-001-F1 ${long} | Why: needs a test server`));

  // Dropped here: the board says so too, for what reads only the board.
  remember(x.board(), { id, drop: "not worth it" });
  assert.match(x.board().decisions().at(-1)!.decision, /^Backlog done: A-001-F1 /);
  // Written to the board alone: one new entry, one finished.
  row("Backlog: A-005-F1 found by the old release");
  row("Backlog done: A-001-F2 (fixed in A-006)");
  assert.deepEqual(taken(), ["A-005-F1"]);
  assert.equal(everything(x.board()).filter((i) => i.tags?.includes("backlog")).length, 4, "nothing was added twice");
});
