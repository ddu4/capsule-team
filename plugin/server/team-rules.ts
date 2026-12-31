// The user's rules for the team, in .team/rules.md, which the user also edits by hand: members see all of it, and a save leaves the rest of it as written.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";

const file = (board: Board) => join(board.team, "rules.md");
const TITLE = "# Rules from the user", ABOUT = `What the user wants to hold for this team, in their words. Every member sees these. One rule per "- " entry.`;

function raw(board: Board): string {
  if (!existsSync(file(board))) return "";
  try { return readFileSync(file(board), "utf8"); }
  catch (e) { throw new Error(`.team/rules.md cannot be read (${(e as NodeJS.ErrnoException).code}).`); }
}
const content = (board: Board) => raw(board).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const body = (text: string) => cut(text.split("\n").filter((l) => l !== TITLE && l !== ABOUT).join("\n").trim());
/** What rules saved here stand under, when the user's last heading would otherwise take them in. */
const OWN = "# Rules the user told the supervisor";
const MOST = 12_000;
/** Members get the end of a long file: a later rule wins, and saves go to the end. */
function cut(text: string) {
  if (text.length <= MOST) return text;
  const end = text.slice(-MOST);
  // Half a rule may say the opposite: a line that does not fit is left out.
  const whole = text[text.length - MOST - 1] === "\n" ? end : end.includes("\n") ? end.slice(end.indexOf("\n") + 1) : "";
  return `(Cut: only what fits from the end of the rules is here. Read .team/rules.md for the rest.)\n${whole}`;
}
/** What members see: everything but Capsule's own title and description. */
export function rulesBody(board: Board): string {
  try { return body(content(board)); }
  catch (e) { return `${(e as Error).message} Until it can, the user's rules do not reach the team: tell the user.`; }
}

const HTML_HEADING = /<h[1-6](\s|\/?>|$)/i;

/** The "- " entries, each with the lines that go on it, indented or wrapped, and where they stand. */
function entries(lines: readonly string[]) {
  const found: { from: number; to: number; rule: string }[] = [];
  let open: (typeof found)[number] | undefined;
  lines.forEach((line, i) => {
    if (line.startsWith("- ")) found.push((open = { from: i, to: i + 1, rule: line.slice(2) }));
    else if (open && !line.trim()) open.rule += "\n";
    else if (open && (line.startsWith("  ") || (!open.rule.endsWith("\n") && !/^\s*(#|(> ?)+#|[*+-]\s|\d+[.)]\s)/.test(line) && !HTML_HEADING.test(line)))) { open.rule += `\n${line.replace(/^ {2}/, "")}`; open.to = i + 1; }
    else open = undefined;
  });
  return found.map((e) => ({ ...e, rule: e.rule.trimEnd() })).filter((e) => e.rule);
}
export const readRules = (board: Board): string[] => entries(content(board).split("\n")).map((e) => e.rule);
/**
 * Whether the line is written as `addRule` writes a "- " entry: "- " and at once the text, further lines after exactly two spaces, and no heading.
 * How Markdown reads any other indentation is not guessed.
 */
const inRule = (found: ReturnType<typeof entries>, lines: readonly string[], n: number) => found.some((e) =>
  n === e.from ? /^- \S/.test(lines[n])
    : n > e.from && n < e.to && /^ {2}(?!#{1,6}(\s|$)|(-+|=+)\s*$)\S/.test(lines[n]) && !HTML_HEADING.test(lines[n]));

/** A rule on one line, as a screen shows it. */
export const oneLine = (rule: string) => rule.replace(/\s+/g, " ").trim();
/** Whether the file has text that is no "- " entry. */
export function hasOtherText(board: Board): boolean {
  const lines = content(board).split("\n"), found = entries(lines);
  return lines.some((l, n) => l.trim() && l !== TITLE && l !== ABOUT && l.trimEnd() !== OWN && !found.some((e) => n >= e.from && n < e.to));
}
const equal = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((r, i) => r === b[i]);

/** The longest run of rules both lists hold in the same order, as [index in a, index in b]. */
function shared(a: readonly string[], b: readonly string[]) {
  const most = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) most[i][j] = a[i] === b[j] ? most[i + 1][j + 1] + 1 : Math.max(most[i + 1][j], most[i][j + 1]);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (most[i + 1][j] >= most[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

/**
 * Makes the file's rules `now`, in that order because a later rule wins, for a screen that showed `was`. Refused if the file holds other rules by then.
 * The rules both lists hold in the same order stay where they are, under their headings; so does text that is no rule.
 */
export function setRules(board: Board, was: readonly string[], now: readonly string[]) {
  const { bom, lines, found } = written(board);
  const have = found.map((e) => oneLine(e.rule)), want = now.map(oneLine).filter(Boolean);
  if (equal(have, want)) return;
  if (!equal(have, was.map(oneLine))) throw new Error("Nothing was saved: the rules changed meanwhile. Your text is still here: copy it, then close Team settings and open it again to see the new rules.");
  const before = raw(board);
  if (before.includes("\uFFFD")) throw new Error("Nothing was saved: .team/rules.md is not UTF-8 text. Save it as UTF-8 first.");
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const ended = (text: string) => (/[\r\n]$/.test(text) ? text : text + eol);
  const pairs = shared(have, want);
  const kept = new Map(pairs.map(([i, j]) => [j, i])), stays = new Set(kept.values());
  // A rule that only moved keeps its wording.
  const moved = new Map<number, number>(), gone = new Set([...have.keys()].filter((i) => !stays.has(i)));
  want.forEach((rule, j) => {
    const i = kept.has(j) ? undefined : [...gone].find((i) => have[i] === rule);
    if (i !== undefined) { moved.set(j, i); gone.delete(i); }
  });
  // Between the same two rules that stay, one gone and one new are an edit: the new one takes its place.
  const edited = new Map<number, number>();
  let i = 0, j = 0;
  for (const [toI, toJ] of [...pairs, [have.length, want.length]]) {
    const old = [...gone].filter((n) => n >= i && n < toI);
    for (; j < toJ; j++) if (!moved.has(j) && old.length) edited.set(j, old.shift()!);
    i = toI + 1;
    j = toJ + 1;
  }
  let tail = want.length;
  while (tail && !kept.has(tail - 1) && !moved.has(tail - 1) && !edited.has(tail - 1)) tail--;
  const chunk = (j: number) => {
    const e = found[moved.get(j) ?? -1];
    return e ? ended(lines.slice(e.from, e.to).join("")) : `- ${want[j]}${eol}`;
  };
  const put = new Map<number, string>();
  const add = (at: number, j: number) => put.set(at, (put.get(at) ?? "") + chunk(j));
  // Where the next rule goes: after the one before it in the list, or else before the first that stays.
  let at = found.find((_, n) => stays.has(n) || [...edited.values()].includes(n))?.from;
  for (let j = 0; j < tail; j++) {
    const here = found[kept.get(j) ?? edited.get(j) ?? -1];
    if (edited.has(j)) add(here.from, j);
    if (here) at = here.to;
    else add(at!, j);
  }
  const removed = new Set(found.filter((_, n) => !stays.has(n)).flatMap((e) => Array.from({ length: e.to - e.from }, (_, n) => e.from + n)));
  let text = "";
  for (let i = 0; i <= lines.length; i++) {
    const add = put.get(i);
    if (add) text = (text && ended(text)) + add;
    if (i < lines.length && !removed.has(i)) text += lines[i];
  }
  let result = bom + text;
  // New rules at the end of the list are appended, as `rule` adds them.
  const last = want.slice(tail).map((_, n) => chunk(tail + n)).join("");
  if (last) result = appended(result || `${TITLE}\n\n${ABOUT}\n\n`, last.replace(/[\r\n]+$/, ""));
  const got = entries(result.replace(/^\uFEFF/, "").split(/\r\n?|\n/)).map((e) => oneLine(e.rule));
  if (!equal(got, want)) throw new Error("Nothing was saved: .team/rules.md cannot take these changes without other rules changing too. Edit the file itself.");
  writeTextAtomic(file(board), result);
}

function save(board: Board, before: string, added: string) {
  writeTextAtomic(file(board), appended(before, added));
}
function appended(before: string, added: string): string {
  // Writing it again would lose the letters that are not UTF-8.
  if (before.includes("\uFFFD")) throw new Error("Not saved: .team/rules.md is not UTF-8 text. Ask the user to save it as UTF-8.");
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  let text = /[^\r\n]$/.test(before) ? before + eol : before;
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/), found = entries(lines);
  // Any line the user wrote, such as "Do not:", may turn around what stands under it, and there are too many to list.
  const other = lines.findLast((l, n) => l.trim() && l !== TITLE && l !== ABOUT && !inRule(found, lines, n));
  if (other !== undefined && other.trimEnd() !== OWN) text += `${/(\r\n|\r(?!\n)|\n)[ \t]*(\r\n|\r|\n)$/.test(text) ? "" : eol}${OWN}${eol}${eol}`;
  return `${text}${added.replace(/\r?\n/g, eol)}${eol}`;
}
export const addRule = (board: Board, words: string) =>
  asCapsule(board, () => save(board, raw(board) || `${TITLE}\n\n${ABOUT}\n\n`, `- ${words.replaceAll("\n", "\n  ")}`));

// What `rule` wrote last, so that its own write does not pass for a change by the user. Lost on a restart, which only holds more back.
const ownWrites = new Map<string, { at: number; since: number }>();
const modified = (board: Board) => (existsSync(file(board)) ? statSync(file(board)).mtimeMs : 0);
/** When someone other than `rule` last wrote the file: the only date a line written by hand has. */
export function rulesChanged(board: Board): number {
  const at = modified(board), own = ownWrites.get(file(board));
  return own?.at === at ? own.since : at;
}
function asCapsule(board: Board, write: () => void) {
  const since = rulesChanged(board);
  write();
  ownWrites.set(file(board), { at: modified(board), since });
}

/** The file's lines, each with its ending, so that a move leaves every other byte as it was. */
function written(board: Board) {
  const text = raw(board), bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = text.slice(bom.length).split(/(?<=\n|\r(?!\n))/);
  return { bom, lines, found: entries(lines.map((l) => l.replace(/[\r\n]+$/, ""))) };
}
/** Whether something not written as a "- " entry, which may be a rule, stands between the `i`th one and the end of the `to`th, or of the file. */
export function handWrittenAfter(board: Board, i: number, to?: number): boolean {
  const { lines, found } = written(board);
  const end = to !== undefined && to < found.length - 1 ? found[to].to : lines.length;
  return lines.some((l, n) => n >= found[i].to && n < end && l.trim() && l.trimEnd() !== OWN && !found.some((e) => n >= e.from && n < e.to));
}
/**
 * Moves the `i`th rule, as it is written, to stand after the `to`th, by default to the end.
 * False, and nothing is written, unless all from the rule to its new place is blank lines and "- " entries with indented further lines:
 * anything else may change what a rule under it means, and there are too many ways to write a heading to list them.
 */
export function ruleLast(board: Board, i: number, to?: number): boolean {
  const { bom, lines, found } = written(board);
  const end = to !== undefined && to < found.length - 1 ? found[to].to : lines.length;
  if (end === lines.length && lines.slice(found[i].to).every((l) => !l.trim())) return true;
  const bare = lines.map((l) => l.replace(/[\r\n]+$/, ""));
  if (bare.some((l, n) => n >= found[i].from && n < end && l.trim() && !inRule(found, bare, n))) return false;
  const eol = lines.some((l) => l.endsWith("\r\n")) ? "\r\n" : "\n";
  const ended = (l: string) => (/[\r\n]$/.test(l) ? l : l + eol);
  const moved = lines.splice(found[i].from, found[i].to - found[i].from);
  const at = end - moved.length;
  if (at) lines[at - 1] = ended(lines[at - 1]);
  lines.splice(at, 0, ended(moved.join("")));
  const text = bom + lines.join("");
  if (text.includes("\uFFFD")) throw new Error("Not saved: .team/rules.md is not UTF-8 text. Ask the user to save it as UTF-8.");
  asCapsule(board, () => writeTextAtomic(file(board), text));
  return true;
}

/** Whether the file says `words` on lines of its own that are not the whole of a "- " entry: a "*" or numbered line, or a rule with lines written under it. */
export function saidByHand(board: Board, words: string): boolean {
  const bare = (text: string) => `\n${text.split("\n").map((l) => l.replace(/^\s*(([-*+•]|\d+[.)])[ \t]+)?/, "").trimEnd()).join("\n")}\n`;
  return bare(content(board)).includes(bare(words));
}
export const rulesText = (text: string) => (text ? `\nRules from the user, for the whole team until the user changes them; a later one wins:\n${text}\n` : "");

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Where a quote may start and end. `remember` shows the message around its quote, so any line break will do there.
const STARTS = /(^|[.!?;:。！？；：]|\n)[\s"'“‘(*-]*(\d+[.)]\s+)?$/;
const ENDS = /^[ \t"'”’)*]*($|[.!?;。！？；]|\n)/;
// A rule stands alone, and there a line break alone ends no sentence: "Do not\nemail customers." is one. A blank line or a list mark does.
const RULE_STARTS = /(^|[.!?;:。！？；：]|\n[ \t\r]*\n)[\s"'“‘(*#-]*(\d+[.)]\s+)?$|(^|\n)[ \t]*([-*+•]|\d+[.)])[ \t]+["'“‘(*]*$/;
const RULE_ENDS = /^[ \t"'”’)*]*([.!?;。！？；]|\r?\n[ \t\r]*\n|\r?\n[ \t]*([-*+•]|\d+[.)])[ \t]|\s*$)/;
const ITEM = /^([ \t]*)([-*+•]|\d+[.)])[ \t]+/;
// A heading that only names the list. Any other may be "Do not:", and which it is is not guessed.
const NAMES_LIST = /^[ \t#*_]*((my|our|the|some|more|new) )?rules?[ \t*_]*[:：]?[ \t*_]*\r?$/i;
/** Whether the line at `at` is a list item that means nothing sure without the line that introduces its list. */
function needsIntro(text: string, at: number): boolean {
  const lines = text.split("\n"), n = text.slice(0, at).split("\n").length - 1, item = ITEM.exec(lines[n]);
  if (!item) return false;
  for (const line of lines.slice(0, n).reverse()) {
    const indent = /^[ \t]*/.exec(line)![0].length, heading = /^ {0,3}#{1,6}\s/.test(line);
    // A heading may be indented further than the items under it.
    if (!line.trim() || (!heading && (indent > item[1].length || (indent === item[1].length && ITEM.test(line))))) continue;
    if (NAMES_LIST.test(line)) return false;
    // A heading, or a line that is no whole sentence.
    return heading || /[:：]["'”’)*_\s]*$/.test(line) || !/[.!?;。！？；]["'”’)*_\s]*$/.test(line);
  }
  return false;
}
/**
 * The part of `text` that says `words`, as it is written there, if it is whole sentences: a cut-off "not" would turn a rule around.
 * `strict`, for a rule: also not part of a wrapped sentence, not a list item without its introduction, not what only follows a colon.
 */
export function saidIn(text: string, words: string, strict = false): string | undefined {
  const pattern = escape(words.trim().replace(/[.!?。！？]+$/, "")).replace(/["“”]/g, '["“”]').replace(/['‘’]/g, "['‘’]").replace(/\s+/g, "\\s+");
  if (!/[\p{L}\p{N}]/u.test(words)) return;
  for (const m of text.matchAll(new RegExp(pattern, "g"))) {
    const before = text.slice(0, m.index), after = text.slice(m.index + m[0].length);
    const whole = strict
      ? RULE_STARTS.test(before) && RULE_ENDS.test(after) && !needsIntro(text, m.index) && !/[:：][\s"'“‘(*]*$/.test(before)
      : STARTS.test(before) && ENDS.test(after);
    if (whole) return m[0] + (/^[.!?。！？]/.exec(after)?.[0] ?? "");
  }
}
