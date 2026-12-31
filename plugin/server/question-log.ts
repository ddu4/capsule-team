// What members asked each other, per assignment, in .team/out: readable after the assignment is closed, and what the Team view shows.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Exchange } from "../shared/team.ts";
import type { Board } from "./core/board.ts";
import { readJson } from "./files.ts";
import { mayWrite } from "./write-gate.ts";

type Asked = { id: string; of: string; round: string; from: string; to: string; at: number; question: string };
export type Event = "asked" | "answered" | "to the supervisor" | "withdrawn";

const file = (board: Board, of: string) => join(board.team, "out", `${of}.questions.md`);
const HEAD = /^## (Q-\d+) (asked: (\S+) → (\S+), (A-\d+ r\d+)|answered|to the supervisor|withdrawn) \(.*\)$/;
type Entry = Exchange & { round: string };

/** Only Capsule's headings start with "##": every line of a member's text is marked as quoted. */
function parse(text: string): Entry[] {
  const all: Entry[] = [];
  let add: ((line: string) => void) | undefined;
  for (const line of text.split("\n")) {
    const head = HEAD.exec(line);
    if (!head) {
      if (line.startsWith(">")) add?.(line.replace(/^> ?/, ""));
      continue;
    }
    const [, id, event, from, to, round] = head;
    add = undefined;
    if (from) {
      const made: Entry = { id, from, to, round, question: "", state: "waiting" };
      all.push(made);
      add = (l) => { made.question += (made.question ? "\n" : "") + l; };
      continue;
    }
    const e = all.findLast((x) => x.id === id);
    if (!e) continue;
    // Why it went to the supervisor stays when it is taken back from there.
    if (event === "withdrawn") { if (e.state !== "answered") e.state = "withdrawn"; continue; }
    e.state = event === "answered" ? "answered" : "supervisor";
    const key = event === "answered" ? "answer" : "why";
    add = (l) => { e[key] = e[key] === undefined ? l : `${e[key]}\n${l}`; };
  }
  return all;
}

const load = (board: Board, of: string) => (existsSync(file(board, of)) ? parse(readFileSync(file(board, of), "utf8")) : []);
const quote = (text: string) => text.split(/\r\n|\r|\n/).map((l) => `> ${l}`).join("\n");

const SHOWN: Record<Exclude<Event, "asked">, Exchange["state"]> = { answered: "answered", "to the supervisor": "supervisor", withdrawn: "withdrawn" };

/**
 * Adds what happened to a question; how it was asked is written first if it is not there yet.
 * Without a `text`, nothing is added to what already says as much. A failure is logged: a question never depends on its record.
 */
export function record(board: Board, q: Asked, event: Event, text?: string) {
  try {
    const last = load(board, q.of).findLast((e) => e.id === q.id && e.from === q.from && e.to === q.to && e.round === q.round && e.question === q.question.split(/\r\n|\r|\n/).join("\n"));
    const lines: string[] = [];
    if (!last) lines.push(`## ${q.id} asked: ${q.from} → ${q.to}, ${q.round} (${new Date(q.at).toISOString()})`, quote(q.question));
    // An answer is kept once: whoever delivers it records it, and more than one may.
    const said = !!last && ((event === "answered" && last.answer !== undefined) || (!text && (event === "withdrawn" ? last.state === "answered" || last.state === "withdrawn" : event !== "asked" && last.state === SHOWN[event])));
    if (event !== "asked" && !said) lines.push(`## ${q.id} ${event} (${new Date().toISOString()})`, ...(text ? [quote(text)] : []));
    if (!lines.length) return;
    mkdirSync(join(board.team, "out"), { recursive: true });
    mayWrite();
    appendFileSync(file(board, q.of), `${lines.join("\n")}\n`);
  } catch (e) {
    console.error("[capsule] a question was not recorded:", e);
  }
}

/** By the states that run/questions.json can hold. A Map, so that no other word of a damaged file passes for one. */
const STATES = new Map<unknown, Exchange["state"]>([["open", "waiting"], ["answered", "answered"], ["escalated", "supervisor"], ["withdrawn", "withdrawn"]]);

/**
 * By assignment, what was asked for each row that has any. A question from before the record was kept is taken from run/questions.json.
 * `closed`: nothing is waited for any more.
 */
export function exchanges(board: Board, rows: readonly { id: string; closed: boolean }[]): Map<string, Exchange[]> {
  const out = new Map<string, Exchange[]>();
  try {
    const raw: any = readJson(join(board.team, "run", "questions.json"), {});
    const unrecorded: any[] = Array.isArray(raw?.items) ? raw.items : [];
    for (const { id, closed } of rows) {
      const list = load(board, id);
      for (const q of unrecorded) {
        const state = STATES.get(q?.state);
        if (q?.of !== id || !state || ![q.id, q.from, q.to, q.question].every((v) => typeof v === "string") || list.some((e) => e.id === q.id)) continue;
        list.push({ id: q.id, from: q.from, to: q.to, round: String(q.round), question: q.question, state });
      }
      if (list.length) out.set(id, list.map(({ round: _, ...e }) => (closed && e.state !== "answered" ? { ...e, state: "withdrawn" } : e)));
    }
  } catch (e) {
    console.error("[capsule] the questions could not be shown:", e);
  }
  return out;
}
