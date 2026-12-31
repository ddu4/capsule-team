// Why work goes back to a seat, and whose part was in the way. It is evidence about how the team is divided: Capsule shows it and decides nothing with it.
import { join } from "node:path";
import type { Boundary } from "../shared/team.ts";
import type { Board } from "./core/board.ts";
import { addLine, readValues } from "./files.ts";

/** `answer` is not a problem: the seat asked, and gets its answer. It was four of the five follow-ups in the first real team. */
export const CAUSES = ["seat_mistake", "unclear_request", "other_seat", "new_request", "answer"] as const;
/** `first` marks a new assignment, so that older ones can be told apart: about those nothing is known. */
export type Entry = { at: string; assignment: string; revision: number; seat: string; cause: (typeof CAUSES)[number] | "first"; other: string | null; line: string; by: "supervisor" | "seat";
  /** The revision of the report this is or answers. A report and all follow-ups to it are about one problem. */
  about: number;
  /** Optional, on a `first` entry: the earlier assignment this one fixes, reviews or tests. */
  of?: string };

const file = (board: Board) => join(board.team, "run", "causes.jsonl");
const read = (board: Board) => readValues<Entry>(file(board), (e) => e.assignment);
export const causeEntries = read;
/** Never fails: what it notes down has already been sent, or is about to be. */
export function record(board: Board, e: Omit<Entry, "at" | "line"> & { line?: string }) {
  const line = (e.line ?? "").replace(/\s+/g, " ").trim();
  addLine(file(board), { at: new Date().toISOString(), ...e, line: line.length > 200 ? `${line.slice(0, 199).replace(/\s+\S*$/, "")}…` : line }, "why work went back");
}

/** The report a follow-up answers. Without a report since the last follow-up, it is the one that follow-up answered. */
export const answers = (board: Board, id: string, revision: number) =>
  board.rows().find((r) => r.id === id)?.status !== "open" ? revision : read(board).findLast((e) => e.assignment === id)?.about ?? 0;

/** A follow-up that came before a report on the request it changes. */
export const beforeReport = (e: Entry) => e.revision > 1 && typeof e.about === "number" && e.about !== e.revision - 1;

export function otherSeat(board: Board, seat: string, name: string | undefined, field: string): string | null {
  const other = name?.trim();
  if (!other) return null;
  const others = board.members().map((s) => s.name).filter((n) => n !== seat);
  if (!others.includes(other)) throw new Error(`${field} must be another member than ${seat}: ${others.join(", ") || "there is none"}. Leave it out if no other member's part is in the way.`);
  return other;
}

/** Per pair of seats: the problems between them, next to how many assignments the two had. */
export function boundaries(board: Board): Boundary[] {
  const all = read(board);
  const problems = new Map<string, Boundary["problems"][number]>();
  for (const e of all) if (e.other) {
    const key = `${e.assignment} ${e.about} ${e.other}`;
    if (!problems.has(key)) problems.set(key, { assignment: e.assignment, at: e.at, seat: e.seat, other: e.other, said: [] });
    problems.get(key)!.said.push({ by: e.by === "seat" ? e.seat : "supervisor", line: e.line });
  }
  // Where the supervisor saw it differently, both views are shown.
  for (const e of all) if (e.cause === "seat_mistake" || e.cause === "unclear_request") {
    const line = e.cause === "seat_mistake" ? `says it was ${e.seat}'s own mistake` : "says its request was unclear";
    for (const [key, p] of problems) if (key.startsWith(`${e.assignment} ${e.about} `)) p.said.push({ by: "supervisor", line });
  }
  const pairs = new Map<string, Boundary>();
  const known = new Set(all.filter((e) => e.cause === "first").map((e) => e.assignment));
  for (const p of problems.values()) {
    const seats = [p.seat, p.other].sort();
    if (!pairs.has(seats.join())) {
      const rows = board.rows().filter((r) => seats.includes(r.seat) && r.type !== "fyi");
      pairs.set(seats.join(), { seats, assignments: rows.length, unrecorded: rows.filter((r) => !known.has(r.id)).length, problems: [] });
    }
    pairs.get(seats.join())!.problems.push(p);
  }
  return [...pairs.values()];
}
