// The supervisor's own knowledge: what is true now about the goal, the members, the work and the user's decisions, in .team/seats/supervisor/knowledge.jsonl.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { summaryOf, type Knows, type Tracked } from "../shared/team.ts";
import { doneBy, isBacklog, putOff, retire, SHOWN, split, syncBacklog, wholeOf } from "./backlog.ts";
import { isClosedStatus, type Board } from "./core/board.ts";
import { storeValid, writeTextAtomic } from "./core/kn.ts";
import { kn, leaks, noLogins, type Item } from "./knowledge.ts";
import { readRules } from "./team-rules.ts";

const SEAT = "supervisor";
export const PARTS = ["goal", "member", "work", "decision", "backlog"] as const;
export type Part = (typeof PARTS)[number];
const KIND: Record<Part, string> = { goal: "fact", member: "fact", work: "dependency", decision: "decision", backlog: "open_question" };
/** What is loaded at most, in characters. */
export const LOADED = 4000;

const AT_BREAK = /[\x85\u2028\u2029]/g;
/**
 * A saved line with one of these characters in it, which the reader takes for the end of the line: they become spaces, as `kn` does on saving.
 * Only if that is all that is wrong: the store, its archive included, is then one that `kn` accepts.
 */
function mend(board: Board) {
  const paths = ["knowledge.jsonl", "knowledge.archive.jsonl"].map((name) => join(board.team, "seats", SEAT, name));
  const texts = paths.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : ""));
  // Bytes that are not UTF-8 would not be written back as they are.
  if (!texts.some((t) => t.search(AT_BREAK) >= 0) || texts.some((t) => t.includes("\uFFFD"))) return;
  const [active, archive] = texts.map((t) => t.replace(AT_BREAK, " "));
  if (!storeValid({ teamDir: board.team, env: {}, cwd: board.team, stdin: "" }, SEAT, active, archive)) return;
  [active, archive].forEach((text, i) => { if (text !== texts[i]) writeTextAtomic(paths[i], text); });
}

export function stored(board: Board): Item[] {
  const read = () => (existsSync(join(board.team, "seats", SEAT, "knowledge.jsonl"))
    ? kn(board, ["query", "--json", "--seat", SEAT, "--status", "active"]).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Item)
    : []);
  mend(board);
  // An unreadable file fails here and stays as it is: what is taken over from the board would go by half of it.
  read();
  try { syncBacklog(board); } catch (e) { console.error("[capsule] the backlog could not be brought up to date:", e); }
  return read();
}

/** The items, or why there are none: for what has to go on when the file cannot be read. */
export function readStore(board: Board): { items: Item[]; problem?: string } {
  try { return { items: stored(board) }; }
  catch (e) {
    console.error("[capsule] the supervisor's knowledge could not be read:", e);
    const line = /\.jsonl:(\d+):/.exec((e as Error).message)?.[1];
    return { items: [], problem: `The supervisor's knowledge could not be read (.team/seats/supervisor/knowledge.jsonl${line ? `, line ${line}` : ""}).` };
  }
}

export type Remember = { part?: Part; text?: string; member?: string; id?: string; /** Whole sentences the user wrote, already checked. A decision is these words; `text` is then only the supervisor's note on them. */ userSaid?: string;
  /** For a backlog entry: why it is dropped, or the assignment that does it. */ drop?: string; doneBy?: string };
const QUOTE = 'the user: "';
const one = (s: string | undefined) => s?.replace(/[\s\x85]+/g, " ").trim();

/** Adds an item, replaces the one with `id`, or finishes it when there is nothing new to say. Returns the line that says what was done. */
export function remember(board: Board, r: Remember): string {
  const note = one(r.text), said = one(r.userSaid), id = r.id?.trim().toUpperCase();
  const { items, problem } = readStore(board), old = id ? items.find((i) => i.id === id) : undefined;
  if (problem) throw new Error(`Not saved: ${problem} Nothing was changed; that line has to be repaired or taken out by hand.`);
  if (id && !old) throw new Error(`Not saved: you have no current item ${id}.`);
  const part = old ? undefined : r.part;
  const kind = old?.kind ?? (part && KIND[part]);
  const waits = !!old && isBacklog(old);
  if ((r.drop !== undefined || r.doneBy !== undefined) && !waits) throw new Error("Not saved: drop and done_by are for a backlog entry. Give its id.");
  if (r.drop !== undefined) {
    const why = one(r.drop);
    if (!why) throw new Error("Not dropped: say why.");
    const leak = leaks(why)[0];
    if (leak) throw new Error(`Not saved: it looks like it contains a secret (${leak[0]}).`);
    retire(board, old!.id, `dropped: ${why}`);
    syncBacklog(board);
    return `Dropped ${old!.id}. It is kept: lookup its id.`;
  }
  if (r.doneBy !== undefined) return start(board, old!, r.doneBy.trim().toUpperCase());
  if (waits && !note) throw new Error("Not saved: a backlog entry leaves with drop (why) or done_by (the assignment that does it).");
  if (!note && !(said && kind === "decision")) {
    if (!old) throw new Error("Nothing to do: give text to save, or the id of an item that is finished.");
    kn(board, ["retire", "--seat", SEAT, "--id", old.id, "--reason", "finished"]);
    return `Finished ${old.id}: it is no longer loaded.`;
  }
  if (!kind) throw new Error(`Not saved: say which part it is: ${PARTS.join(", ")}.`);
  if (kind === "decision" && !said) throw new Error("Not saved: a decision here is the user's. Give user_said, their words for it. Your own decisions are on the board.");
  const text = kind === "decision" ? `"${said}"${note ? ` Supervisor's note: ${note}` : ""}` : note!;
  if ([...text].length > 200) throw new Error(`Not saved: an item has at most 200 characters, this one has ${[...text].length}. ${kind === "decision" ? "Quote only the sentences that decide it, and keep the note short." : "Shorten it, or save two."}`);
  const leak = leaks(text)[0];
  if (leak) throw new Error(`Not saved: it looks like it contains a secret (${leak[0]}).`);
  const name = r.member?.trim();
  if (part === "member" && !board.members().some((s) => s.name === name)) throw new Error(`Not saved: give member, one of ${board.members().map((s) => s.name).join(", ") || "none yet"}.`);
  const tags = old ? old.tags ?? [] : part === "member" ? [`member:${name}`] : part === "goal" || part === "backlog" ? [part] : [];
  const same = items.find((i) => i.statement === text && i.kind === kind && String(i.tags ?? []) === String(tags));
  if (same) {
    if (!old || same.id === old.id) return `Already saved as ${same.id}.`;
    kn(board, ["retire", "--seat", SEAT, "--id", old.id, "--reason", `replaced by ${same.id}`]);
    return `Already saved as ${same.id}; ${old.id} is no longer loaded.`;
  }
  const cite = kind === "decision" ? { type: "human", ref: `${QUOTE}${said}"` }
    : { type: "turn", ref: `supervisor ${new Date().toISOString()}` };
  mkdirSync(join(board.team, "seats", SEAT), { recursive: true });
  // A reworded backlog entry keeps its source, which may say more than the statement can.
  const out = kn(board, ["add", "--seat", SEAT, "--json", JSON.stringify([{ kind, statement: text, tags, citations: [...(waits ? old!.citations ?? [] : []), cite], confidence: "observed", ...(old ? { supersedes: old.id } : {}) }])]);
  const added = /^added \d+: (\S+)/m.exec(out)?.[1];
  return old ? `Saved ${added} in place of ${old.id}.` : `Saved ${added}.`;
}

/** An assignment does the entry: it leaves the backlog when that closes as done, and is waiting again if it is cancelled. */
function start(board: Board, item: Item, assignment: string) {
  const row = board.rows().find((x) => x.id === assignment);
  if (!row || /^cancelled/.test(row.status)) throw new Error(`Not saved: there is no assignment ${assignment || "of that name"} that is open or done.`);
  if (isClosedStatus(row.status)) {
    retire(board, item.id, `done in ${assignment}`);
    syncBacklog(board);
    return `${item.id} is off the backlog: done in ${assignment}.`;
  }
  const tags = [...(item.tags ?? []).filter((t) => !t.startsWith("in:")), `in:${assignment}`];
  kn(board, ["update", "--seat", SEAT, "--json", JSON.stringify([{ id: item.id, tags, _replace: ["tags"] }])]);
  return `${item.id} is being done in ${assignment}: it leaves the backlog when that closes as done.`;
}

/** Those of the entries the supervisor names as decided that are not, as a whole, a saved decision or a rule. */
export function unsaved(board: Board, decided: readonly string[]): string[] {
  const key = (s: string) => one(s)!.toLowerCase();
  const saved = new Set([...readStore(board).items.filter(byUser).map((i) => {
    const ref = i.citations![0].ref ?? "";
    return ref.startsWith(QUOTE) ? ref.slice(QUOTE.length, -1) : i.statement;
  }), ...readRules(board)].map(key));
  return decided.map((d) => d.trim()).filter((d) => d && !saved.has(key(d)));
}
const byUser = (i: Item) => i.kind === "decision" && i.citations?.[0]?.type === "human";
const tag = (i: Item, start: string) => i.tags?.find((t) => t.startsWith(start));
// What the marks above leave untagged.
const SECTIONS: [string, (i: Item) => boolean][] = [
  ["Goal", (i) => !!tag(i, "goal")], ["The user's decisions", byUser], ["How the work fits together", (i) => i.kind === "dependency"],
  ["Members", (i) => !!tag(i, "member:")], ["Backlog", (i) => !!tag(i, "backlog")], ["Other", () => true],
];
const number = (i: Item) => Number(/\d+$/.exec(i.id)?.[0] ?? 0);
const more = (n: number) => `(${n} more)`;
const REST = 'The rest: lookup with seat "supervisor" and a higher limit.';

/** What a message can always carry, also when the file cannot be read. */
export function loaded(board: Board): string {
  try { return knownText(board); }
  catch (e) {
    console.error("[capsule] the supervisor's knowledge could not be read:", e);
    return "It could not be read: see .team/seats/supervisor/knowledge.jsonl.";
  }
}

/** By part, each item in the first that takes it, newest first. */
function parted(items: readonly Item[]) {
  let left = [...items];
  return SECTIONS.map(([title, holds]) => {
    const own = left.filter(holds).sort((a, b) => number(b) - number(a));
    left = left.filter((i) => !own.includes(i));
    return { title, own };
  });
}
const memberOf = (i: Item) => (tag(i, "member:") ? `${tag(i, "member:")!.slice(7)}: ` : "");

const VIEW_ORDER = ["Backlog", "Your decisions", "Accepted risks", "How the work fits together", "Members", "Goal", "Other"];
/** Where a saved item comes from, for the user: every citation, a line of code with its commit. */
function sourceOf(i: Item) {
  const cites = i.citations ?? [];
  // Exactly the shape `remember` writes; a document or a chat turn may be named alike.
  const saved = (c: (typeof cites)[number]) => (c.type === "turn" ? /^supervisor (\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d\.\d{3}Z$/.exec(c.ref)?.[1] : undefined);
  const on = cites.map(saved).filter(Boolean).at(-1);
  const board = isBacklog(i) && cites[0]?.ref.startsWith("Backlog: ") ? tag(i, "ref:")?.slice(4) : undefined;
  const from = cites.flatMap((c, n) => {
    if (saved(c)) return [];
    if (board && n === 0) return [`From the team board, finding ${board}${on ? `, reworded by the supervisor on ${on}` : ""}`];
    if (c.type === "human" && c.ref.startsWith(QUOTE)) return [`Your words: “${c.ref.slice(QUOTE.length, -1)}”`];
    return [`${c.type}: ${c.ref}${c.sha && !c.ref.endsWith(`@${c.sha}`) ? `@${c.sha}` : ""}`];
  });
  if (on && !board) from.push(`Saved by the supervisor on ${on}`);
  return [...from, i.id].join(" · ");
}

const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const word = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));
const listed = (v: unknown) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
/** An item with every part of the shape the page counts on. What has another shape is kept, written out. */
const readable = (i: Record<string, unknown>): Item => ({
  id: word(i.id), kind: word(i.kind), statement: word(i.statement) || JSON.stringify(i), tags: listed(i.tags).map(word),
  citations: listed(i.citations).flatMap((c) => (c === null ? [] : [obj(c) && typeof c.ref === "string" ? { type: word(c.type), ref: c.ref, sha: word(c.sha) || undefined } : { type: "unreadable", ref: word(c) }])),
});

/** The current items line by line, for a store that `kn` refuses: the lines that are no item are given as they stand. */
function lineByLine(board: Board) {
  const items: Item[] = [], bad: string[] = [];
  const file = join(board.team, "seats", SEAT, "knowledge.jsonl");
  for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { value = undefined; }
    if (!obj(value)) bad.push(line);
    else if (value.status === undefined || value.status === "active") items.push(readable(value));
    else if (value.status !== "superseded" && value.status !== "retired") bad.push(line);
  }
  return { items, bad };
}

/** For the Tracking page: everything saved, whole and with its source, and the accepted risks from the board. */
export function knownView(board: Board): Knows {
  let items: Item[] = [], bad: string[] = [], problem: string | undefined;
  try {
    items = stored(board).map((i) => readable(i as unknown as Record<string, unknown>));
    // A mistyped status is no error to the query: the line is just not among the active ones.
    bad = lineByLine(board).bad;
  } catch (e) {
    console.error("[capsule] the supervisor's knowledge could not be read:", e);
    const file = /knowledge\.archive\.jsonl/.test((e as Error).message) ? "knowledge.archive.jsonl" : "knowledge.jsonl";
    problem = `The saved knowledge could not be read: see .team/seats/supervisor/${file}.`;
    try { ({ items, bad } = lineByLine(board)); } catch (again) { console.error("[capsule] nor line by line:", again); }
  }
  const { waiting, started } = split(board, items);
  const shown = (text: string) => (leaks(text).length ? "(left out: it looks like it holds a secret)" : noLogins(text));
  const entry = (i: Item, text: string) => ({ text: shown(text), source: shown(sourceOf(i)) });
  const entries = new Map(parted(items).map(({ title, own }) => [title === "The user's decisions" ? "Your decisions" : title, title === "Backlog"
    ? [...waiting, ...started].filter((i) => own.includes(i)).map((i) => entry(i, `${wholeOf(i)}${started.includes(i) ? ` (being done in ${doneBy(i)})` : ""}`))
    : own.map((i) => entry(i, `${memberOf(i)}${i.statement}`))]));
  if (bad.length) entries.set("Other", [...(entries.get("Other") ?? []), ...bad.map((line) => ({ text: shown(`Unreadable line: ${line}`), source: "knowledge.jsonl" }))]);
  entries.set("Accepted risks", putOff(board).filter((p) => p.kind === "risk").reverse().map((p) => ({
    text: shown([p.text, p.why && `(${p.why})`].filter(Boolean).join(" ") || p.key),
    source: shown(`Team board${p.at ? `, ${p.at.slice(0, 10)}` : ""} · finding ${p.key}`),
  })));
  const groups = VIEW_ORDER.flatMap((title) => {
    const own = entries.get(title) ?? [];
    return own.length ? [{ title, lines: own.map((e) => e.text), sources: own.map((e) => e.source) }] : [];
  });
  return { groups, problem };
}

/** `knownView`, which also answers when something unforeseen is wrong. */
export function trackingOf(board: Board): Knows {
  try { return knownView(board); }
  catch (e) {
    console.error("[capsule] what is tracked could not be shown:", e);
    return { groups: [], problem: "What is tracked could not be read." };
  }
}

/** What goes with every refresh of the Team view in its place: the counts, and a mark that changes with any of it. */
export const trackedOf = (knows: Knows): Tracked => ({ version: createHash("sha1").update(JSON.stringify(knows)).digest("hex").slice(0, 16), ...summaryOf(knows) });

/** All of it, by part. Beyond `most` characters: the newest of each part in turn, and how many more there are. Empty without any item. */
export function knownText(board: Board, most = LOADED): string {
  const items = stored(board);
  const { waiting, started } = split(board, items);
  const parts = parted(items).map(({ title, own }) => {
    if (title === "Backlog") own = [...waiting, ...started].filter((i) => own.includes(i));
    const lines = own.map((i) => `- ${i.id} ${memberOf(i)}${i.statement}${started.includes(i) ? ` (${doneBy(i)} does it)` : ""}`);
    // Of what waits, five: close goes through the rest in turn.
    return { title, lines, most: title === "Backlog" ? Math.min(SHOWN, lines.length) : lines.length, shown: 0 };
  }).filter((p) => p.lines.length);
  const render = () => [...parts.map((p) => [p.title + ":", ...p.lines.slice(0, p.shown), ...(p.shown < p.lines.length ? [more(p.lines.length - p.shown)] : [])].join("\n")),
    ...(parts.some((p) => p.shown < p.lines.length) ? [REST] : [])].join("\n");
  // Checked first: the counts and the closing line take room that the last items would not need.
  for (const p of parts) p.shown = p.most;
  const all = render();
  if (all.length <= most) return all;
  for (const p of parts) p.shown = 0;
  const full = new Set<(typeof parts)[number]>();
  // The backlog comes last: its entries get only the room that the rest leaves.
  for (const group of [parts.filter((p) => p.title !== "Backlog"), parts.filter((p) => p.title === "Backlog")]) {
    while (group.some((p) => !full.has(p))) {
      for (const p of group) {
        if (full.has(p)) continue;
        if (p.shown === p.most) { full.add(p); continue; }
        p.shown++;
        if (render().length > most) { p.shown--; full.add(p); }
      }
    }
  }
  return render();
}
