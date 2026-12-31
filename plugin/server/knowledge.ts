// Seat knowledge through Capsule's kn store: saving what a report teaches, and finding it again.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { everything, isBacklog } from "./backlog.ts";
import type { Board } from "./core/board.ts";
import { findLeaks, knMain } from "./core/kn.ts";
import { readStore } from "./supervisor.ts";
import { mayWrite } from "./write-gate.ts";

export type Learned = { decisions: { choice: string; why: string }[]; rejected: { approach: string; why: string }[]; limits: { limit: string; learned_from: string }[] };
export type Item = { id: string; kind: string; statement: string; status?: string; superseded_by?: string; retire_reason?: string; tags?: string[]; citations?: { type: string; ref: string; sha?: string }[] };

/** Likely secrets in a text. A package checksum (sha512-...) is not one. */
export function leaks(text: string): [string, string][] {
  const all = findLeaks(text), blob = (h: [string, string]) => h[0] === "long base64 blob";
  // Only the generic blob finding is waived, and only as often as valid sha512 integrity tokens explain it; named detectors see the original text.
  let waived = all.filter(blob).length - findLeaks(text.replace(/\bsha512-[A-Za-z0-9+/]{86}==/g, " ")).filter(blob).length;
  return all.filter((h) => !(blob(h) && waived-- > 0));
}

/** A checksum, such as sha512-..., is long base64, which kn takes for a secret. */
export const noSums = (text: string) => text.replace(/\bsha(\d{1,3})-[A-Za-z0-9+/]{20,}={0,2}/g, "sha$1-…");

/** A login written into an address, as in scheme://name:secret@host, is not for a page. Also what is left of one that was cut short. */
export const noLogins = (text: string) => text
  .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>]*@/gi, "$1…@")
  // A password with "/", "?" or "#" left as it is. Digits there are a port, with an "@" further on in the path.
  .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#:@"'<>]*:(?!\d*(?:[/?#]|$))[^\s@"'<>]*@/gi, "$1…@")
  .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#:@"'<>]*:(?!\d*(?:[/?#…]|$))[^\s@"'<>]*…/gi, "$1…");

export const kn = (board: Board, args: string[]) => {
  // Every write to a store goes through here. These three end a line for its reader, and JSON leaves them as they are.
  const r = knMain(args.map((a) => a.replace(/[\x85\u2028\u2029]/g, " ")), { teamDir: board.team, env: {}, cwd: board.team, stdin: "" });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `kn ${args[0]} failed`);
  return r.stdout;
};
const LIMIT = 200; // kn's longest statement; the full text stays in the report file it cites
const sentence = (text: string) => text.trim().replace(/[.\s]+$/, "");
const line = (text: string) => {
  const flat = noSums(text).replace(/\s+/g, " ").trim();
  return flat.length <= LIMIT ? flat : `${flat.slice(0, LIMIT - 1).replace(/\s+\S*$/, "")}…`;
};

const ID = /[A-Z]+-(?:DEC|CON|GOT|[A-Z]{3})-\d+/;
type Outdated = { id: string; by?: string; now?: string; why?: string; /** What the member wrote for this note. */ text: string } | { unread: string; text: string };
const SEP = "(?::|->|=>|→|—|-(?=\\s))";
// A reason says why the note is wrong, not what holds now, so it must not become a note of its own.
const REASON = /^\(?\s*(?:(?:wrong|outdated|obsolete|stale|no longer (?:true|valid|so|the case|holds|applies))(?=\s*(?:$|[,.;:()—]|- |since\b|as of\b))|fixed(?=\W*$| (?:in|since|by)\b))/i;
/** Ids alone, `ID: what is true now` or `ID: the id of the note that replaces it`. What cannot be read so changes nothing. */
function outdatedNotes(entry: string): Outdated[] {
  const all = new RegExp(ID.source, "gi");
  // Several notes in one text: a new line or ";" before an id that stands alone or has its own separator.
  return entry.split(new RegExp(`(?:\\n|;)(?=\\W*${ID.source}\\b[\\])]*\\s*(?:${SEP}|[;\\n]|$))`, "i")).map((part) => part.trim()).filter(Boolean).flatMap((part): Outdated[] => {
    if (new RegExp(`^\\W*${ID.source}(?:(?:[\\s,;&+()\\[\\]]|\\band\\b)+${ID.source})*[\\s,;.\\])]*$`, "i").test(part)) { const ids = part.match(all)!; return ids.map((id) => ({ id: id.toUpperCase(), text: ids.length > 1 ? id : part })); }
    const m = new RegExp(`^\\W*(${ID.source})\\b[\\])*\`'"]*\\s*(${SEP})?\\s*([\\s\\S]*)$`, "i").exec(part);
    if (!m) return [{ unread: part, text: part }];
    const [, found, sep, rest] = m, id = found.toUpperCase();
    const by = new RegExp(`^(?:(?:replaced by|see|now)\\s+)?(${ID.source})\\W*$`, "i").exec(rest)?.[1];
    if (by) return [{ id, by: by.toUpperCase(), text: part }];
    if (REASON.test(rest)) return [{ id, why: rest, text: part }];
    return sep && !new RegExp(`${ID.source}\\s*(?::|->)`, "i").test(rest) ? [{ id, now: rest, text: part }] : [{ unread: part, text: part }];
  });
}

/**
 * Keeps the notes that a member found wrong or outdated, marked as the original format does: replaced (superseded_by) or retired.
 * Only the member's own store, which holds none of the user's decisions. `listed` and `left` are what the report says was marked and was not.
 */
function mark(board: Board, store: string, entries: readonly string[], assignment: string, file: string): { marked: string[]; ids: string[]; not: string[]; listed: string[]; left: string[] } {
  const done = { marked: [] as string[], ids: [] as string[], not: [] as string[], listed: [] as string[], left: [] as string[] };
  for (const entry of entries) {
    const fine: string[] = [], before = done.left.length;
    for (const note of outdatedNotes(entry)) {
      const skip = (said: string, why = said) => { done.not.push(said); done.left.push(`${note.text} (not marked: ${why})`); };
      if ("unread" in note) { const why = `write an id, or "id: what holds now"`; skip(`"${note.unread.slice(0, 60)}" was not read: ${why}`, `not read; ${why}`); continue; }
      const active = new Map(kn(board, ["query", "--json", "--seat", store]).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Item).map((i) => [i.id, i]));
      const old = active.get(note.id);
      if (!old) { skip(`${note.id} is no current note of yours`); continue; }
      if (note.by && (note.by === note.id || !active.has(note.by))) { skip(`${note.id}: ${note.by} is no other current note of yours`); continue; }
      const at = ["--seat", store, "--id", note.id];
      if (note.by) kn(board, ["supersede", ...at, "--by", note.by]);
      else if (note.now) {
        const tags = [assignment, ...(old.tags ?? []).filter((t) => !/^A-\d+$/.test(t))];
        const out = kn(board, ["supersede", ...at, `--statement=${line(note.now)}`, "--confidence", "observed", "--cite", `doc:${file}`, "--replace", "tags", ...tags.flatMap((t) => ["--tag", t])]);
        done.ids.push(...(/superseded by (\S+)/.exec(out)?.slice(1, 2) ?? []));
      } else kn(board, ["retire", ...at, `--reason=${noSums(`wrong or outdated (${assignment})${note.why ? `: ${note.why}` : ""}`).replace(/\s+/g, " ")}`]); // no limit in the format, unlike a statement
      done.marked.push(note.id);
      fine.push(note.text);
    }
    // An entry of which all was marked stays as it was written.
    done.listed.push(...(done.left.length === before ? [entry] : fine));
  }
  return done;
}

/** A list in a report. A list inside an entry is indented, so that the entries can be told apart again (`uncut`). */
export const section = (title: string, items: readonly string[]) => (items.length ? `\n${title}\n${items.map((i) => `- ${i.replace(/\n/g, "\n  ")}`).join("\n")}\n` : "");

/** Writes the full report to .team/out/ and one knowledge item per lesson. Returns the new item ids. */
export function saveReport(board: Board, seat: string, assignment: string, report: string, learned: Learned, outdated: readonly string[] = []): { file: string; ids: string[]; marked: string[]; not: string[] } {
  const leak = leaks([report, ...outdated].join("\n"))[0];
  if (leak) throw new Error(`The report looks like it contains a secret (${leak[0]}). Remove it and report again.`);
  const file = `out/${assignment}-${seat}.md`;
  const cite = [{ type: "doc", ref: `.team/${file}` }];
  const tags = [assignment];
  // What a copy learned is kept with its member, and says where it is from.
  const of = board.copies()[seat]?.of;
  const items = [
    ...learned.decisions.map((d) => ({ kind: "decision", statement: line(`${sentence(d.choice)}. Why: ${d.why}`), tags, citations: cite })),
    ...learned.rejected.map((d) => ({ kind: "gotcha", statement: line(`Rejected: ${sentence(d.approach)}. Why: ${d.why}`), tags: [...tags, "rejected"], citations: cite })),
    ...learned.limits.map((d) => ({ kind: "constraint", statement: line(`${sentence(d.limit)} (seen: ${sentence(d.learned_from)})`), tags, citations: cite })),
  ].map((i) => ({ ...i, confidence: "observed", ...(of ? { tags: [...i.tags, "from-copy"] } : {}) }));
  const out = items.length ? kn(board, ["add", "--seat", of ?? seat, "--json", JSON.stringify(items)]) : "";
  mkdirSync(join(board.team, "out"), { recursive: true });
  mayWrite();
  writeFileSync(join(board.team, file), report, { flag: "a" });
  const gone = mark(board, of ?? seat, outdated, assignment, `.team/${file}`);
  writeFileSync(join(board.team, file), `${section(MARKED, gone.listed)}${section(NOT_MARKED, gone.left)}\n`, { flag: "a" });
  return { file: `.team/${file}`, ids: [...(/^added \d+: (.*)$/m.exec(out)?.[1].split(" ") ?? []), ...gone.ids], marked: gone.marked, not: gone.not };
}

const SECTIONS: Record<string, string> = { decision: "Decisions", rejected: "Tried and rejected", limit: "Limits" };
const MARKED = "Marked wrong or outdated", NOT_MARKED = "Not marked as outdated";

/** The whole text of a statement that was cut to fit, from the report it cites. `lost`: why it cannot be had here. */
function uncut(board: Board, i: Item): { text: string } | { lost: string } | undefined {
  const ref = i.citations?.[0]?.ref ?? "";
  if (!i.statement.endsWith("…") || !/^\.team\/out\/[^/]+\.md$/.test(ref)) return;
  const path = join(board.team, ref.slice(".team/".length));
  if (!existsSync(path)) return { lost: "the rest is lost: its report is gone" };
  const cut = i.statement.slice(0, -1), own = SECTIONS[kindOf(i)];
  const found = new Map<string, boolean>();
  for (const report of readFileSync(path, "utf8").split(/\n(?=# A-\d+ r\d)/)) {
    const heads = [...report.matchAll(new RegExp(`\\n\\n(${[...Object.values(SECTIONS), MARKED, NOT_MARKED].join("|")})\\n(?=- )`, "g"))];
    heads.forEach((head, h) => {
      const title = head[1];
      // A note that replaced another one stands in the marked section, whatever its kind.
      if (title === NOT_MARKED || (own && title !== own && title !== MARKED)) return;
      const chunks = report.slice(head.index + head[0].length, heads[h + 1]?.index).trimEnd().split(/\n(?=- )/);
      // The words that end an entry. Older reports did not indent a list that one entry held, so its lines look like entries of their own.
      const ends = (t: string) => (title === SECTIONS.limit ? /\(seen: [\s\S]*\)$/.test(t) : title === MARKED || t.includes("Why: "));
      const begins = (t: string) => (title === SECTIONS.limit ? t.includes("(seen: ") : title === MARKED ? new RegExp(`^- \\W*${ID.source}`).test(t) : t.includes("Why: "));
      for (let k = 0; k < chunks.length; k++) {
        let entry = chunks[k], j = k + 1;
        // A line without the ending words belongs to the entry before it if that one is not complete or opens a list, or if nothing after it ends an entry.
        for (let list = false; j < chunks.length; entry += `\n${chunks[j++]}`) {
          list ||= entry.endsWith(":") && ends(entry);
          // A cut entry is longer than what was stored of it.
          if (ends(entry) && entry.replace(/\s+/g, " ").length > cut.length && (begins(chunks[j]) || (!list && chunks.slice(j).some(begins)))) break;
        }
        if (!ends(entry)) continue;
        const open = j < chunks.length && !begins(chunks[j]);
        const texts = title === MARKED ? outdatedNotes(entry.slice(2)).flatMap((n) => ("now" in n && n.now ? [n.now] : [])) : [entry.slice(2)];
        for (const t of texts) {
          const flat = noSums(t).replace(/\s+/g, " ").trim();
          // The statement was written without the full stop that the report may have before these.
          const short = flat.replace(/[.\s]+ Why: /, ". Why: ").replace(/[.\s]+ \(seen: /, " (seen: ").replace(/[.\s]+\)$/, ")");
          const full = [short, flat].flatMap((x) => [x, `Rejected: ${x}`]).find((x) => x.startsWith(cut));
          if (full) found.set(full, open);
        }
      }
    });
  }
  const [first, other] = found;
  if (other) return { lost: `several entries begin so: read ${ref}` };
  if (!first) return { lost: `the rest was not found: read ${ref}` };
  return { text: first[1] ? `${first[0]} [it may go on: read ${ref}]` : first[0] };
}

/** Crude word stems, no model: close forms such as shortcut/shortcuts or keep/keeping meet at one stem. Words of three letters or less stay as they are. */
export const stem = (w: string) => {
  if (w.length <= 3 || /\d/.test(w)) return w;
  let s = w.replace(/ies$/, "y").replace(/(ss|us|is)$/, "$1").replace(/(?<![su])s$/, "");
  s = s.replace(/(ing|ed|er|ly|ment|ion|ness)$/, (m, _a, at) => (at >= 3 ? "" : m)).replace(/e$/, "");
  return s.replace(/([^aeiouls])\1$/, "$1");
};
const STOP = new Set("a an and are as at be by for from how in is it no not of on or that the this to was what when which why with".split(" ").map(stem));
const split = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const wordsOf = (text: string) => split(text).map(stem);
/** Below this share of the best score, an item only shares a side word with the query. Tuned on recorded queries. */
const WEAK = 0.2;

/** The kinds by the words of the report tool. */
export const KINDS = ["decision", "rejected", "limit"] as const;
export type Kind = (typeof KINDS)[number];
const kindOf = (i: Item) => (i.kind === "constraint" ? "limit" : i.kind === "gotcha" && i.tags?.includes("rejected") ? "rejected" : i.kind);

/** `max`: how long the whole reply may be, for a query that does not name what it wants. */
export type Found = { items: string[]; total: number; note?: string; max?: number };
/** The start and the end of a source say which one it is; the store keeps all of it. */
const source = (ref: string) => (ref.length <= 90 ? ref : `${ref.slice(0, 44)}…${ref.slice(-45)}`);
/**
 * Knowledge ids return exactly those items. An assignment id alone returns that assignment's items. Anything else is a search in statements and tags:
 * "quoted text" must be there as it is written, other words and file paths match as whole words, and rare ones count most.
 */
export function search(board: Board, query: string, o: { seat?: string; limit?: number; kinds?: readonly Kind[] } = {}): Found {
  const { seat, limit = 5, kinds } = o;
  // Before the read: what the board holds of the supervisor's backlog is taken over first.
  const { items: own, problem } = readStore(board);
  // A backlog entry that was finished or dropped is still found, with what became of it.
  const gone = problem ? [] : everything(board).filter((i) => i.status === "retired" && isBacklog(i)).map((i) => ({ ...i, statement: `${i.statement} [off the backlog: ${i.retire_reason}]` }));
  // With the supervisor's store unreadable, the others are read one by one.
  const stores = seat ? [seat] : problem ? readdirSync(join(board.team, "seats")).filter((s) => existsSync(join(board.team, "seats", s, "knowledge.jsonl"))).sort() : [undefined];
  const read = stores.filter((s) => !problem || s !== "supervisor").flatMap((s) => kn(board, ["query", "--json", ...(s ? ["--seat", s] : [])]).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Item));
  const every = [...read, ...(seat === "supervisor" ? gone : [])];
  // The supervisor's own items are loaded for it, and only shown here when asked for by seat or id.
  const theirs = new Set(seat ? [] : own.map((i) => i.id));
  const members = every.filter((i) => !theirs.has(i.id));
  const items = kinds?.length ? members.filter((i) => (kinds as readonly string[]).includes(kindOf(i))) : members;
  // Asked for by id, a note that was cut shows its whole text, and a backlog entry its whole source: its statement holds only 200 characters.
  const show = (list: Item[], max = list.length, note?: string, whole = false): Found => {
    const shown = list.slice(0, max);
    const items = shown.map((i) => {
      const ref = i.citations?.[0]?.ref ?? "no source", full = whole && !isBacklog(i) ? uncut(board, i) : undefined;
      const state = i.status === "superseded" ? ` [outdated, replaced by ${i.superseded_by}]` : i.status === "retired" && !isBacklog(i) ? ` [outdated: ${i.retire_reason}]` : "";
      return `[${i.id}] ${kindOf(i)}${i.tags?.includes("from-copy") ? " (from a clone)" : ""}: ${full && "text" in full ? full.text : i.statement}${full && "lost" in full ? ` [${full.lost}]` : ""}${state} (${whole && isBacklog(i) ? ref : source(ref)})`;
    });
    const cut = !whole && shown.some((i) => i.statement.endsWith("…")) && "Cut (…)? Look up the id.";
    return { total: list.length, note: [note, cut, problem && `${problem} It was left out.`].filter(Boolean).join(" ") || undefined, items };
  };
  const bounded = (f: Found): Found => ({ ...f, max: 600 + 400 * Math.max(limit, 5) });
  const assignment = (i: Item) => Number((i.tags ?? []).find((t) => /^A-\d+$/.test(t))?.slice(2) ?? 0);

  const phrases = [...query.matchAll(/["“]([^"“”]+)["”]/g)].map((m) => m[1].toLowerCase().replace(/\s+/g, " ").trim()).filter(Boolean);
  const asked = query.replace(/["“][^"“”]+["”]/g, " ").split(/[\s,;]+/).filter(Boolean);
  const bare = asked.map((t) => t.replace(/^\W+|\W+$/g, "").toUpperCase());
  const ids = [...new Set(bare.filter((t) => /^[A-Z]+-(DEC|CON|GOT|[A-Z]{3})-\d+$/.test(t)))];
  if (ids.length) {
    const known = [...every, ...(seat ? [] : gone)];
    // An id also finds a note that is outdated, and with it what replaced it.
    const all = (wanted: string[]) => stores.filter((s) => !problem || s !== "supervisor").flatMap((s) => kn(board, ["query", "--json", "--include-archive", ...(s ? ["--seat", s] : []), ...wanted.flatMap((id) => ["--id", id])]).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Item));
    const found: Item[] = [];
    for (const queue = [...ids], seen = new Set<string>(); queue.length;) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const here = known.filter((i) => i.id === id), hits = here.length ? here : all([id]);
      found.push(...hits);
      queue.unshift(...hits.flatMap((i) => (i.status === "superseded" && i.superseded_by ? [i.superseded_by] : [])));
    }
    const missing = ids.filter((id) => !found.some((i) => i.id === id));
    const rest = phrases.length || asked.some((_, n) => !ids.includes(bare[n]) && !/^A-\d+$/.test(bare[n]));
    return show(found, undefined, [missing.length ? `Not found: ${missing.join(", ")}.` : "", rest ? "Only the ids were looked up. Search for the words in a query of their own." : ""].filter(Boolean).join(" ") || undefined, true);
  }
  // Each word is kept as written and as a stem: a literal match counts a quarter more than a stem-only one, so a literal match (src/route.ts, not src/routes.ts) comes first.
  const terms = [...new Map(asked.filter((_, n) => !/^A-\d+$/.test(bare[n])).map((t) => {
    // A path also matches by its file name alone.
    const raw = [split(t), ...(t.includes("/") ? [split(t.replace(/\/+$/, "").split("/").pop()!)] : [])]
      .filter((w) => w.length && !(w.length === 1 && (STOP.has(stem(w[0])) || w[0].length < 2)));
    const stems = raw.map((w) => ` ${w.map(stem).join(" ")} `);
    return [stems.join("|"), { stems, literal: raw.map((w) => ` ${w.join(" ")} `) }] as const;
  }).filter(([, forms]) => forms.stems.length)).values()];
  // Limits and rejected approaches come before decisions, newest first, as what a request most often runs into. One slot stays for the newest other item (a decision or fact).
  const lessons = (): Found => {
    const newest = (a: Item, b: Item) => assignment(b) - assignment(a);
    const isHard = (i: Item) => kindOf(i) === "limit" || kindOf(i) === "rejected";
    const hard = items.filter(isHard).sort(newest), soft = items.filter((i) => !isHard(i)).sort(newest);
    const keep = Math.min(soft.length, limit > 2 ? 1 : 0);
    return bounded(show([...hard.slice(0, limit - keep), ...soft, ...hard.slice(limit - keep)], limit, "No words to search: limits and rejected approaches first."));
  };
  const wanted = bare.filter((t) => /^A-\d+$/.test(t));
  if (!terms.length && !phrases.length) {
    if (wanted.length) return show(items.filter((i) => (i.tags ?? []).some((t) => wanted.includes(t))), Math.max(limit, 10));
    return lessons();
  }

  const texts = items.map((i) => {
    const flat = `${i.statement} | ${(i.tags ?? []).join(" | ")}`;
    return { i, text: ` ${wordsOf(flat).join(" ")} `, literal: ` ${split(flat).join(" ")} `, exact: `${i.statement} ${(i.tags ?? []).join(" ")}`.toLowerCase().replace(/\s+/g, " ") };
  }).filter((t) => phrases.every((p) => t.exact.includes(p)));
  const weights = terms.map(({ stems }) => {
    const n = texts.filter((t) => stems.some((f) => t.text.includes(f))).length;
    // Counted as at least two, so that one item with a chance word does not push out all others. Names such as audio-cache or a path are no chance, unless they are found in many items: then they only name the area.
    return n ? Math.log((texts.length + 2) / Math.max(n, 2)) * (n <= 3 && stems[0].trim().includes(" ") ? 1.5 : 1) : 0;
  });
  const scored = texts.map(({ i, text, literal }) => ({ i, score: terms.reduce((sum, { stems, literal: as }, n) => sum + (stems.some((f) => text.includes(f)) ? weights[n] * (as.some((f) => literal.includes(f)) ? 1.25 : 1) : 0), 0) }));
  const best = Math.max(0, ...scored.map((s) => s.score));
  return bounded(show(scored.filter((s) => phrases.length > 0 || (s.score > 0 && s.score >= WEAK * best)).sort((a, b) => b.score - a.score || assignment(b.i) - assignment(a.i)).map((s) => s.i), limit));
}
