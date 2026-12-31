// The backlog is the supervisor's: items tagged `backlog` in its knowledge, and nothing else says what waits.
// Board rows are history. What only they say (a row with no backlog item, a finding just settled) is taken over here.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isClosedStatus, type Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { kn, leaks, noSums, type Item } from "./knowledge.ts";

const SEAT = "supervisor";
/** How many the supervisor is shown at once. */
export const SHOWN = 5;
export type Stored = Item & { status: string; retire_reason?: string };

/** Every item the supervisor ever saved, also finished and replaced ones. A line that cannot be read is skipped. */
export const everything = (board: Board): Stored[] => ["knowledge.jsonl", "knowledge.archive.jsonl"].flatMap((name) => {
  const file = join(board.team, "seats", SEAT, name);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l) as Stored] : []; } catch { return []; } }) : [];
});

const unbroken = (s: string) => s.replace(/[\x85\u2028\u2029]/g, " ");
/** The supervisor's rows of the Decisions table. A character that ends a line would hide a row's text, or make its entry unreadable. */
const ownRows = (board: Board) => board.decisions().filter((d) => d.by === "supervisor").map((d) => ({ at: d.at, decision: unbroken(d.decision), why: unbroken(d.why) }));

/** The backlog and accepted risks on the board, with the backlog entries that were done left out. */
export function putOff(board: Board): { kind: "backlog" | "risk"; key: string; text: string; why: string; at: string }[] {
  const all = ownRows(board);
  const done = new Set(all.flatMap((d) => /^Backlog done: (\S+)/.exec(d.decision)?.[1] ?? []));
  return all.flatMap((d) => {
    const m = /^(Backlog|Accepted risk): (\S+)\s*(.*)$/.exec(d.decision);
    return !m || (m[1] === "Backlog" && done.has(m[2])) ? [] : [{ kind: m[1] === "Backlog" ? "backlog" as const : "risk" as const, key: m[2], text: m[3], why: d.why, at: d.at }];
  });
}

const tagged = (i: Item, start: string) => i.tags?.find((t) => t.startsWith(start))?.slice(start.length);
export const isBacklog = (i: Item) => !!i.tags?.includes("backlog");
/** The assignment that was named to do it. */
export const doneBy = (i: Item) => tagged(i, "in:");

/** An entry in a few words: for one taken over and not reworded since, its row on the board without the reason. */
export function shortOf(i: Item): string {
  const [first, ...more] = i.citations ?? [];
  return !more.length && first?.ref.startsWith("Backlog: ") ? first.ref.slice("Backlog: ".length).split(" | Why: ")[0] : i.statement;
}

/** An entry for the user: one taken over and not reworded since is its whole row, without the id it has on the board. */
export function wholeOf(i: Item): string {
  const [first, ...more] = i.citations ?? [];
  const key = tagged(i, "ref:");
  if (!key || more.length) return i.statement;
  const row = first?.ref.startsWith("Backlog: ") ? first.ref.slice("Backlog: ".length).replace(/ \| Why: ([\s\S]*)$/, " ($1)") : i.statement;
  return row.startsWith(`${key} `) ? row.slice(key.length + 1) : row;
}

export const retire = (board: Board, id: string, reason: string) => { kn(board, ["retire", "--seat", SEAT, "--id", id, "--reason", reason]); };

const cut = (text: string) => ([...text].length > 200 ? `${[...text].slice(0, 199).join("")}…` : text);
/** An item holds 200 characters; the whole row is in its source. */
function taken(key: string, text: string, why: string) {
  const full = `${key} ${text}`.trim(), reason = why.trim();
  const whole = reason ? `${full} | Why: ${reason}` : full;
  // Only after the check for secrets, which knows a whole checksum: the row on the board keeps it.
  const [statement, ref] = leaks(whole).length ? Array<string>(2).fill(`${key} (its text looks like it holds a secret: see the Decisions table of the board)`) : [cut(noSums(reason ? `${full} (${reason})` : full)), `Backlog: ${noSums(whole)}`];
  return { kind: "open_question", statement, tags: ["backlog", `ref:${key}`], citations: [{ type: "doc", ref }], confidence: "observed" };
}

/** Takes over from the board what the knowledge does not say yet. Safe to run at any time, also after it was cut off. */
export function syncBacklog(board: Board) {
  const closed = new Set(board.rows().filter((r) => /^(done|closed)/.test(r.status)).map((r) => r.id));
  for (const i of everything(board)) if (i.status === "active" && isBacklog(i) && closed.has(doneBy(i) ?? "")) retire(board, i.id, `done in ${doneBy(i)}`);
  const open = putOff(board).filter((p) => p.kind === "backlog");
  const done = new Map(ownRows(board).flatMap((d) => {
    const m = /^Backlog done: (\S+)\s*(.*)$/.exec(d.decision);
    const how = m && `${m[2]} ${d.why}`.trim();
    return m ? [[m[1], leaks(how!).length ? "see the Decisions table of the board" : noSums(how!)] as const] : [];
  }));
  const items = everything(board);
  for (const i of items) {
    const how = i.status === "active" ? done.get(tagged(i, "ref:") ?? "") : undefined;
    if (how !== undefined) retire(board, i.id, `done: ${how || "on the board"}`);
  }
  const add = new Map<string, ReturnType<typeof taken>>();
  for (const p of open) {
    const own = items.filter((i) => tagged(i, "ref:") === p.key);
    if (!own.length) add.set(p.key, taken(p.key, p.text, p.why));
    // Finished or dropped here: the board says so too, for a reader that looks only there.
    else if (own.every((i) => i.status !== "active")) board.decision(`Backlog done: ${p.key} (off the backlog)`, own.at(-1)!.retire_reason ?? "");
  }
  if (!add.size) return;
  mkdirSync(join(board.team, "seats", SEAT), { recursive: true });
  kn(board, ["add", "--seat", SEAT, "--json", JSON.stringify([...add.values()])]);
}

const number = (i: Item) => Number(/\d+$/.exec(i.id)?.[0] ?? 0);
/** What waits, and what an assignment that is still open was named to do. */
export function split(board: Board, items: readonly Item[]) {
  const open = new Set(board.rows().filter((r) => !isClosedStatus(r.status)).map((r) => r.id));
  const all = items.filter(isBacklog).sort((a, b) => number(b) - number(a));
  const started = all.filter((i) => open.has(doneBy(i) ?? ""));
  return { waiting: all.filter((i) => !started.includes(i)), started };
}

/** Five of what waits for the supervisor to look at: first those it was never shown, newest first, then those shown longest ago. */
export function nextShown(board: Board, waiting: readonly Item[]): Item[] {
  const file = join(board.team, "run", "backlog.json");
  const seen = readJson<{ turn?: number; shown?: Record<string, number> }>(file, {});
  const turn = (seen.turn ?? 0) + 1, shown = seen.shown ?? {};
  const five = [...waiting].sort((a, b) => (shown[a.id] ?? 0) - (shown[b.id] ?? 0) || number(b) - number(a)).slice(0, SHOWN);
  for (const i of five) shown[i.id] = turn;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeTextAtomic(file, JSON.stringify({ turn, shown }));
  } catch (e) { console.error("[capsule] could not record which backlog entries were shown:", e); }
  return five;
}
