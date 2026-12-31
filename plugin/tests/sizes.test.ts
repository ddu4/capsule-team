// What the plugin's own text costs, in characters (about four to a token). Every limit sits a little above the current size.
// If one fails, cut the text; raise the limit only for words that a live run showed to be needed. `SIZES=1 npm test` prints the sizes.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { Approvals } from "../server/approvals.ts";
import type { Compactor } from "../server/compaction.ts";
import { Board } from "../server/core/board.ts";
import { envelope, newInstructions, reminder, restartNotice, restartSupervisor, reportMessage, seatPrompt, silentNotice, supervisorPrompt } from "../server/instructions.ts";
import { saveReport, search } from "../server/knowledge.ts";
import { lookupText, teamTools } from "../server/tools.ts";
import { tmpdir, write } from "./core/helpers/teamkit.ts";

const within = (what: string, text: string, limit: number) => {
  if (process.env.SIZES) console.log(`${what}: ${text.length} of ${limit}`);
  assert.ok(text.length <= limit, `${what} is ${text.length} characters, the limit is ${limit}`);
};
const seats = [{ name: "api", role: "repo", owns: ["api/**"] }, { name: "web", role: "repo", owns: ["web/**"] }];

test("first messages", () => {
  within("supervisor's first message", supervisorPrompt("shop", "", seats), 2_210);
  within("seat's first message", seatPrompt("shop", seats[0], [seats[1]]), 1_350);
});

test("first messages with a purpose line on every other seat", () => {
  // `about` is optional and at most 80 characters (+3 for " — "); a team that sets none pays nothing, so the limits above stay as they are.
  const about = "x".repeat(200), withAbout = seats.map((s) => ({ ...s, about }));
  within("supervisor's first message, 2 seats with about", supervisorPrompt("shop", "", withAbout), 2_210 + 2 * 83);
  within("seat's first message, 1 other seat with about", seatPrompt("shop", withAbout[0], [withAbout[1]]), 1_350 + 83);
  // The budget counts UTF-16 units: 80 emoji must not cost more than 80 letters.
  const astral = seats.map((s) => ({ ...s, about: "🚀".repeat(200) }));
  within("supervisor's first message, 2 seats with 80-emoji about", supervisorPrompt("shop", "", astral), 2_210 + 2 * 83);
  within("seat's first message, 1 other seat with 80-emoji about", seatPrompt("shop", astral[0], [astral[1]]), 1_350 + 83);
});

test("the plugin's own text in messages", () => {
  const base = { id: "A-001", revision: 1, type: "task", depth: "quick", seat: "api", ask: "", acceptance: [] } as const;
  within("assignment", envelope(base), 170);
  within("assignment, longest", envelope({ ...base, revision: 12, type: "contract-change", depth: "verified", context: "", acceptance: [""], extraFiles: [""], userQuote: "" }), 390);
  within("report", reportMessage({ id: "A-001", revision: 1, seat: "api", status: "done", result: "", checks: "", sources: [], links: ".team/out/A-001-api.md", base: "c71a387", commits: "b0ee688", knowledge: "updated (API-DEC-001)", contractImpact: "none" }), 240);
  within("reminder", reminder("api", ["A-001"]), 245);
  within("restart, seat", restartNotice("api", ["A-001"]), 420);
  within("restart, supervisor", restartSupervisor(true, ["A-001"]), 340);
  within("notice to the supervisor", silentNotice("api", ["A-001"]), 315);
  within("around changed instructions, once per update", newInstructions("supervisor", ""), 215);
});

test("a lookup result with the longest items", (t) => {
  const root = tmpdir(t, "sizes-");
  mkdirSync(join(root, ".team/seats/api"), { recursive: true });
  write(join(root, ".team/team.toml"), '[team]\nname = "shop"\n\n[[seat]]\nname = "api"\nrole = "repo"\nprefix = "API"\nowns = ["api/**"]\n');
  write(join(root, ".team/board.md"), "# Team board: shop\n\n## Assignments\n| id | type | seat | summary | status | links |\n|---|---|---|---|---|---|\n\n## Decisions\n| date | decision | why | by |\n|---|---|---|---|\n");
  const board = new Board(root);
  for (let i = 0; i < 3; i++) board.assign({ type: "task", seat: "api", summary: "s".repeat(120) });
  saveReport(board, "api", "A-001", "r", { decisions: Array.from({ length: 9 }, (_, n) => ({ choice: `Choice ${n}`, why: "because ".repeat(60) })), rejected: [], limits: [] });
  within("lookup, 5 of 9 items and 3 open assignments", lookupText(board, "", search(board, "", {})), 1_830);
});

test("tool descriptions, sent with every session", () => {
  const tools = teamTools({} as Approvals, {} as Compactor);
  const size = (list: AgentToolDefinition[]) => list.map((x) => JSON.stringify({ name: x.name, description: x.description, input: z.toJSONSchema(x.input as z.ZodType, { io: "input" }) })).join("\n");
  within("supervisor's tools", size(tools.supervisor), 10_730);
  within("seat's tools", size(tools.seat), 4_230);
});

// The plugin must work for teams without code, so the total of what a team reads is limited too.
// bring is apart, as only a member that may bring in work has it.
test("tool texts plus the two role texts stay within their total limit", () => {
  const tools = teamTools({} as Approvals, {} as Compactor);
  const size = (list: AgentToolDefinition[]) => list.map((x) => JSON.stringify({ name: x.name, description: x.description, input: z.toJSONSchema(x.input as z.ZodType, { io: "input" }) })).join("\n").length;
  const total = supervisorPrompt("shop", "", seats).length + seatPrompt("shop", seats[0], [seats[1]]).length + size(tools.supervisor) + size(tools.seat);
  if (process.env.SIZES) console.log(`tool and role texts: ${total} of 18345`);
  assert.ok(total <= 18345, `tool and role texts are ${total} characters, the limit is 18345`);
  // The tool of a member that may bring in work, and of no other.
  const bring = size([tools.bringer]);
  if (process.env.SIZES) console.log(`bring: ${bring} of 1340`);
  assert.ok(bring <= 1_340, `bring is ${bring} characters, the limit is 1340`);
});
