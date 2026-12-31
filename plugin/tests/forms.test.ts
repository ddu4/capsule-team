// The plugin must work for teams without code. A report is never refused for its form; only a real reason refuses it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { seatPrompt, supervisorPrompt } from "../server/instructions.ts";
import { setUp } from "./paseo.ts";

const started = async (t: Parameters<typeof setUp>[0]) => {
  const x = setUp(t);
  await x.create();
  const sup = x.seat("supervisor");
  await x.call(sup, "assign", { seat: "api", summary: "Look", ask: "Which port?" });
  return { ...x, sup, api: x.seat("api") };
};

test("a report with only the result goes through, and what is missing is shown as not given", async (t) => {
  const x = await started(t);
  assert.match(await x.call(x.api, "report", { result: "3000" }), /Reported A-001 r1/);
  assert.equal(x.sent.at(-1)!.text, ["[assignment: A-001 r1] [api → supervisor] status: done", "Result: 3000", "Checks: not given", "Sources: not given · Links: .team/out/A-001-api.md",
    "base: unborn · commits: none · Knowledge: unchanged: not given · Contract impact: not given"].join("\n"));
  assert.match(await x.call(x.sup, "close", { assignment: "A-001" }), /A-001 closed/, "closed without outcome, note or reason");
});

test("plain text where a list is expected, and a free status", async (t) => {
  const x = await started(t);
  await x.call(x.api, "report", { assignment: "A-001", status: "finished", result: "3000", sources: "docs/ports.md:3", decisions: "Port 3000 because the docs say so", rejected: "Asking the user", limits: "Ports below 1024 need root" });
  const sent = x.sent.at(-1)!.text;
  assert.match(sent, /status: done\n/);
  assert.match(sent, /Sources: docs\/ports\.md:3 · /);
  const saved = readFileSync(join(x.root, ".team/out/A-001-api.md"), "utf8");
  assert.match(saved, /Port 3000 because the docs say so\. Why: not given/);
  assert.match(saved, /Ports below 1024 need root \(seen: not given\)/);
  assert.match(await x.call(x.sup, "lookup", { query: "root ports" }), /Ports below 1024 need root/);
});

test("a question without a status is needs_input", async (t) => {
  const x = await started(t);
  await x.call(x.api, "report", { result: "Half", question: "May I?" });
  assert.match(x.sent.at(-1)!.text, /status: needs_input/);
});

test("still refused: another seat's assignment, an unread newer message, a secret", async (t) => {
  const x = await started(t);
  await x.call(x.sup, "assign", { seat: "web", summary: "Other", ask: "Look" });
  await assert.rejects(x.call(x.seat("web"), "report", { assignment: "A-001", result: "mine now" }), /not your assignment/);
  await assert.rejects(x.call(x.api, "report", { result: `token ghp_${"a1B2".repeat(9)}` }), /secret/);
  await x.call(x.sup, "assign", { seat: "api", summary: "Look", ask: "And the host?", follow_up: "A-001" });
  x.api.queue = [{ id: "q", state: "queued", enqueuedAt: new Date().toISOString(), text: x.sent.at(-1)!.text }];
  await assert.rejects(x.call(x.api, "report", { assignment: "A-001", result: "3000" }), /have not read it yet/);
});

test("a seat with two open assignments names which one", async (t) => {
  const x = await started(t);
  await x.call(x.sup, "assign", { seat: "api", summary: "Two", ask: "Also" });
  await assert.rejects(x.call(x.api, "report", { result: "3000" }), /Say which assignment: A-001, A-002/);
});

test("recorded refused reports go through, and the real reasons still refuse", async (t) => {
  const replay = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/refused-reports.json"), "utf8")) as { refused: string; args: Record<string, unknown> }[];
  assert.ok(replay.length >= 10 && replay.some((r) => /no assignment/.test(r.refused)) && replay.some((r) => /Record at least/.test(r.refused)));
  for (const [i, one] of replay.entries()) {
    const x = await started(t);
    const done = await x.call(x.api, "report", { ...one.args, findings: undefined }).catch((e: Error) => e.message);
    assert.match(done, /^Reported A-001/, `${i}: ${one.refused}`);
  }
});

test("assign works without a summary, a cause or a reason, and close without an outcome", async (t) => {
  const x = await started(t);
  const again = (more: object) => x.call(x.sup, "assign", { seat: "api", ask: "Also the host?", follow_up: "A-001", ...more });
  assert.match(await again({}), /sent to api/);
  assert.match(await again({ cause: "other_seat" }), /sent to api/);
  assert.match(await again({ cause: "other_seat", other_seat: "api" }), /sent to api/);
  assert.match(x.sent.at(-1)!.text, /Ask: Also the host\?/);
  assert.match(x.sup && await x.call(x.sup, "assign", { seat: "web", ask: "Long ".repeat(100) }), /started web/);
  assert.ok(x.sent.at(-1)!.text.includes("Long Long"));
});

test("the role texts fit work without code, and the supervisor names a reviewer", () => {
  const seats = [{ name: "api", owns: ["api/**"], model: "m" }, { name: "web", owns: [], model: "m" }];
  const seat = seatPrompt("shop", seats[0], [seats[1]]), supervisor = supervisorPrompt("shop", "Ship it", seats);
  assert.match(seat, /check it, name the files you changed, or give the answer/);
  assert.match(seatPrompt("shop", seats[0], [seats[1]], { git: true }), /commit your files by name if they are in git[^]*else name them or give the answer/);
  assert.match(supervisor, /Check what nobody reviewed/);
});

test("a seat can have no folder", async (t) => {
  const x = setUp(t);
  const { createTeam } = await import("../server/team.ts");
  await createTeam(x.paseo, { workspaceId: "w1", name: "papers", goal: "Write", supervisorModel: "copilot/s", seats: [{ name: "writer", owns: [], model: "copilot/m" }] });
  await x.call(x.seat("supervisor"), "assign", { seat: "writer", ask: "Draft the intro" });
  assert.match(await x.call(x.seat("writer"), "report", { result: "docs/intro.md" }), /Reported A-001/);
});

test("the create screen does not ask for a folder", () => {
  const screen = readFileSync(join(import.meta.dirname, "../client/create.tsx"), "utf8");
  assert.doesNotMatch(screen, /needs a folder/);
});

const checkOf = (r: unknown) => JSON.stringify(r);
test("a claimed approval is sent with a hint; a quote may differ in case, spaces and final punctuation", async (t) => {
  const x = await started(t);
  const told = checkOf(await x.call(x.sup, "assign", { seat: "api", summary: "Banner", ask: "Add a consent banner", context: "The user approved the wording" }));
  assert.match(told, /sent to api|started api|queued/);
  assert.match(told, /Note: The text says that the user approved something/);
  assert.doesNotMatch(checkOf(await x.call(x.sup, "assign", { seat: "api", summary: "Plain", ask: "Add a page" })), /Note:/);
  assert.match(checkOf(await x.call(x.sup, "assign", { seat: "api", summary: "Quote", ask: "Go", context: "The user approved it", user_quote: "  SHIP   it.  " })), /api/);
  await assert.rejects(x.call(x.sup, "assign", { seat: "api", summary: "Quote", ask: "Go", user_quote: "Do not ship it" }), /not in the goal/);
});

test("verified sources accept links, a file with a page, a command with its time and nothing found", async (t) => {
  const x = setUp(t);
  await x.create();
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(x.root, "spec.md"), "one\ntwo\n");
  await x.call(x.seat("supervisor"), "assign", { seat: "api", summary: "Look", ask: "Which port?", depth: "verified" });
  await x.call(x.seat("api"), "report", { result: "3000", sources: ["https://example.com/ports", "spec.md p. 3", "spec.md:2", "`npm test` at 10:32", "nothing found: grep -r port docs", "gone.md p. 3", "unexplained"] });
  const line = x.sent.at(-1)!.text.match(/Sources: ([^\n]*?) · /)![1];
  assert.equal(line, "https://example.com/ports, spec.md p. 3, spec.md:2, `npm test` at 10:32, nothing found: grep -r port docs, gone.md p. 3 (not found), unexplained (not found)");
});

test("long texts and lists are shortened and the reply says so; sha512 checksums are no secret; secrets still are", async (t) => {
  const x = await started(t);
  const sum = `sha512-${"AbCd+/0123".repeat(8)}QwErTy==`;
  const lessons = Array.from({ length: 14 }, (_, i) => `Choice ${i}`);
  const told = await x.call(x.api, "report", { result: `${"long ".repeat(1200)} package-lock has ${sum}`, decisions: lessons });
  assert.match(told, /Shortened: the result is cut to 4000 characters in the message; the report file has all of it; decisions: the first 10 of 14 kept/);
  assert.ok(x.sent.at(-1)!.text.length < 6_000);
  assert.match(readFileSync(join(x.root, ".team/out/A-001-api.md"), "utf8"), /sha512-AbCd/, "the file keeps the whole text");
  await x.call(x.sup, "assign", { seat: "api", summary: "Again", ask: "More", follow_up: "A-001" });
  await assert.rejects(x.call(x.api, "report", { result: `token ghp_${"a1B2".repeat(9)}` }), /secret/);
  const many = checkOf(await x.call(x.sup, "assign", { seat: "api", summary: "Many", ask: "Lots", acceptance: Array.from({ length: 11 }, (_, i) => `check ${i}`), extra_files: Array.from({ length: 14 }, (_, i) => `docs/f${i}.md`) }));
  assert.match(many, /acceptance had more than 8 checks: the last ones are joined into check 8/);
  assert.match(many, /only the first 12 of 14 extra_files/);
  assert.match(x.sent.at(-1)!.text, /check 7; check 8; check 9; check 10/, "no check is lost");
});

test("a seat added by hand in team.toml gets its folder in .team/seats", async (t) => {
  const x = await started(t);
  const { appendFileSync, existsSync } = await import("node:fs");
  appendFileSync(join(x.root, ".team/team.toml"), '\n[[seat]]\nname = "docs"\nrole = "repo"\nprefix = "dc"\nstaffing = "lazy"\nowns = ["docs/**"]\nmodel = "copilot/m"\n');
  assert.equal(existsSync(join(x.root, ".team/seats/docs")), false);
  await x.call(x.sup, "lookup", {});
  assert.equal(existsSync(join(x.root, ".team/seats/docs")), true);
});

test("the text in summary or details is the result; the seat is told to write nothing after it", async (t) => {
  const x = await started(t);
  const told = await x.call(x.api, "report", { summary: "Port 3000" });
  assert.match(x.sent.at(-1)!.text, /Result: Port 3000/);
  assert.match(told, /Write nothing more: the supervisor has it\./);
  assert.match(seatPrompt("shop", { name: "api", owns: [] }, []), /call report once and write nothing after it/);
});

test("a quote with no letters or digits is not the user's words", async (t) => {
  const x = await started(t);
  await assert.rejects(x.call(x.sup, "assign", { seat: "api", summary: "Quote", ask: "Go", context: "The user approved it", user_quote: "?!?!?" }), /not in the goal/);
  await assert.rejects(x.call(x.sup, "assign", { seat: "api", summary: "Quote", ask: "Go", user_quote: " ..... " }), /not in the goal/);
});

test("a decorated foreign assignment id still refuses", async (t) => {
  const x = await started(t);
  await x.call(x.sup, "assign", { seat: "web", summary: "Other", ask: "Look" });
  await assert.rejects(x.call(x.seat("web"), "report", { assignment: "A-001 (r1)", result: "mine now" }), /not your assignment/);
  await assert.rejects(x.call(x.seat("web"), "report", { assignment: "assignment A-001, r1.", result: "mine now" }), /not your assignment/);
});

test("only valid sha512 tokens are exempt from the generic blob finding; named detectors see the original", async (t) => {
  const x = await started(t);
  const bad = `sha512-${"AbCd+/0123".repeat(8)}QwErTy== and xoxb-1234567890-abcdefghij`;
  await assert.rejects(x.call(x.api, "report", { result: `lock has ${bad}` }), /secret \(Slack token\)/);
  await assert.rejects(x.call(x.api, "report", { result: `lock has sha512-${"AbCd+/0123".repeat(7)}` }), /secret \(long base64 blob\)/);
  assert.match(await x.call(x.api, "report", { result: `lock has sha512-${"AbCd+/0123".repeat(8)}QwErTy==` }), /Reported/);
});

test("compact, spaced and parenthesized spellings of a foreign id all refuse", async (t) => {
  const x = await started(t);
  await x.call(x.sup, "assign", { seat: "web", summary: "Other", ask: "Look" });
  for (const a of ["A-001r1", "A-001 r1", "A-001 (r1)", "a-001R1"]) await assert.rejects(x.call(x.seat("web"), "report", { assignment: a, result: "mine now" }), /not your assignment/, a);
});
