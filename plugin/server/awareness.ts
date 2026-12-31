// "Team now": what an assignment message tells a seat about the others. Made from the board, git and the reports; no model, no questions.
// The only state is .team/run/awareness.json, by seat. Without it nothing is compared and the first message just sets the mark.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isWaiting } from "../shared/team.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { ownsMatch } from "./core/owns.ts";
import { readJson } from "./files.ts";
import { gitIn, markedCommits } from "./git.ts";
import { extraFiles } from "./team.ts";

/** `k`: a stable id of the queue entry, so a delivery removes exactly what it showed. */
type Impact = { k: string; from: string; id: string; text: string };
type Owed = { file: string; who: string };
/** `head`: HEAD when the seat last got an assignment message. `shown`: uncommitted files it was already told about. `owed`: committed files that did not fit in its last block. */
type State = Record<string, { head?: string; shown?: string[]; impact?: Impact[]; owed?: Owed[] }>;
const file = (board: Board) => join(board.team, "run", "awareness.json");
const str = (v: unknown) => typeof v === "string";
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
/** Parsed JSON is not trusted: a damaged entry is dropped, good ones stay, and nothing here can throw. */
function clean(raw: unknown): State {
  const out: State = {};
  if (!obj(raw) || Array.isArray(raw)) return out;
  for (const [seat, v] of Object.entries(raw)) {
    if (!obj(v)) continue;
    out[seat] = {
      ...(str(v.head) ? { head: v.head as string } : {}),
      shown: Array.isArray(v.shown) ? v.shown.filter(str) : [],
      // An entry from before `k` gets one from its place; it is written back with the next change.
      impact: Array.isArray(v.impact) ? v.impact.filter((i) => obj(i) && str(i.from) && str(i.id) && str(i.text)).map((i, n) => ({ k: str(i.k) ? (i.k as string) : `old${n}`, from: i.from as string, id: i.id as string, text: i.text as string })) : [],
      owed: Array.isArray(v.owed) ? v.owed.filter((o) => obj(o) && str(o.file) && str(o.who)).map((o) => ({ file: o.file as string, who: o.who as string })) : [],
    };
  }
  return out;
}
const read = (board: Board) => clean(readJson<unknown>(file(board), {}));
const write = (board: Board, state: State) => { mkdirSync(dirname(file(board)), { recursive: true }); writeTextAtomic(file(board), JSON.stringify(state, null, 1)); };
let counter = 0;
const newKey = () => `${Date.now().toString(36)}-${process.pid}-${counter++}`;

const NOTHING = /^\W*(none|nothing|n\/?a)?\W*$/i;
/** The whole block, "Team now:" included, never exceeds BLOCK characters. */
const FILES = 5, WORKING = 4, IMPACTS = 3, LINE = 140, PATH = 60, BLOCK = 1_300, OWED = 40;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** One line, at most PATH characters, the end of the path kept. Git paths may hold a newline. */
const shown = (p: string) => { const one = p.replace(/[\x00-\x1f\x7f]+/g, " "); return one.length > PATH ? `…${one.slice(1 - PATH)}` : one; };

/** A seat's waiting impacts and Capsule's own notes are cut separately, so neither pushes the other out. */
const newest = (list: Impact[]) => { const of = (mine: boolean) => list.filter((i) => (i.from === "capsule") === mine).slice(-IMPACTS), kept = new Set([...of(false), ...of(true)]); return list.filter((i) => kept.has(i)); };

/** A seat that reports a contract impact naming other seats: they get it with their next assignment message. */
export function noteImpact(board: Board, from: string, id: string, text: string) {
  if (NOTHING.test(text)) return;
  const state = read(board);
  let any = false;
  for (const s of board.members()) {
    if (s.name === from || !new RegExp(`(?<![\\w-])${s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text)) continue;
    const mine = (state[s.name] ??= {});
    mine.impact = newest([...(mine.impact ?? []), { k: newKey(), from, id, text: cut(text.replace(/\s+/g, " ").trim(), LINE) }]);
    any = true;
  }
  if (any) write(board, state);
}

/** One line from Capsule that `seat` reads with its next assignment message, so it costs no turn of its own. */
export function noteForSeat(board: Board, seat: string, id: string, text: string) {
  try {
    const state = read(board), mine = (state[seat] ??= {});
    mine.impact = newest([...(mine.impact ?? []), { k: newKey(), from: "capsule", id, text }]);
    write(board, state);
  } catch (e) { console.error("[capsule] could not leave a note for the seat:", e); }
}

type Change = { file: string; who: string; open?: true; label: string };
/** Git's output, not trimmed: a trim cuts the leading space of the first status entry. */
const raw = (root: string, ...args: string[]) => { const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 26 }); return r.status === 0 ? r.stdout : undefined; };

/** Files changed since `head`, committed or not. A commit is credited by its reflog mark; a file not committed yet, to the seat that owns it. Paths come NUL-delimited from both git calls, so they are never quoted. */
function changes(board: Board, root: string, head: string): Change[] {
  const marks = markedCommits(root), found: Change[] = [];
  const log = raw(root, "log", "-z", "--reverse", "--format=%x01%H", "--name-only", `${head}..HEAD`);
  if (log === undefined) return found;
  let who = "unknown";
  for (const tok of log.split("\0")) {
    if (tok.startsWith("\x01")) { who = marks.get(tok.slice(1)) ?? "unknown"; continue; }
    const f = tok.replace(/^\n/, "");
    if (f) found.push({ file: f, who, label: who });
  }
  const parts = (raw(root, "status", "--porcelain=v1", "-z", "--untracked-files=all") ?? "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const [flags, path] = [parts[i].slice(0, 2), parts[i].slice(3)];
    if (/[RC]/.test(flags)) i++;
    if (!path) continue;
    const owner = board.seats().find((s) => ownsMatch(path, s.owns ?? []))?.name;
    const prior = found.findLast((c) => c.file === path && !c.open);
    found.push(prior ? { file: path, who: prior.who, open: true, label: `${prior.who}, then edited, not committed` } : { file: path, who: owner ?? "unknown", open: true, label: owner ? `in ${owner}'s folders, not committed` : "not committed" });
  }
  return found;
}

/** The files of `seat`'s folders, and its `extra` ones, that have changes nobody committed. */
export function uncommitted(board: Board, root: string, seat: string, extra: readonly string[]): string[] {
  const owns = board.seats().find((s) => s.name === seat)?.owns ?? [], parts = (raw(root, "status", "--porcelain=v1", "-z", "--untracked-files=all") ?? "").split("\0"), found: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const [flags, path] = [parts[i].slice(0, 2), parts[i].slice(3)];
    if (/[RC]/.test(flags)) i++;
    if (path && !path.startsWith(".team/") && (ownsMatch(path, owns) || extra.includes(path))) found.push(path);
  }
  return found;
}

/** The block that ends an assignment message to `seat`, or an empty text. Call `sent` once the message went out, so a failed one is made up for by the next. What does not fit in BLOCK characters is left for the next one (impacts, files) or counted ("and N more"). */
export function teamNow(board: Board, root: string, seat: string, current: string): { text: string; sent: () => void } {
  const state = read(board), mine = state[seat] ?? {};
  const owns = board.seats().find((s) => s.name === seat)?.owns ?? [];
  const mayEdit = new Set(extraFiles(board, seat));
  const head = gitIn(root, "rev-parse", "--verify", "HEAD");
  let left = BLOCK - "Team now:".length;
  const take = (line: string) => { if (line.length + 1 > left) return false; left -= line.length + 1; return true; };

  // Waiting impacts first: they are not repeated anywhere else.
  const delivered: Impact[] = [], impactLines: string[] = [];
  for (const i of [...(mine.impact ?? [])].sort((a, b) => Number(a.from === "capsule") - Number(b.from === "capsule"))) { const l = `- from ${i.from} (${i.id}): ${i.text}`; if (take(l)) { delivered.push(i); impactLines.push(l); } }

  const told = new Set(mine.shown), now: string[] = [];
  const outside = mine.head && head ? [...(mine.owed ?? []).map((o) => ({ file: o.file, who: o.who, label: o.who } as Change)), ...changes(board, root, mine.head)]
    .filter((c) => !c.file.startsWith(".team/") && c.who !== seat && !ownsMatch(c.file, owns) && !(c.open && mayEdit.has(c.file) && c.who === "unknown")) : [];
  const fresh = [...new Map(outside.filter((c) => !(c.open && told.has(c.file))).map((c) => [c.file, c])).values()];
  const fileLine = (k: number) => `- changed outside your folders: ${fresh.slice(0, k).map((c) => `${shown(c.file)} (${c.label})`).join(", ")}${fresh.length > k ? `${k ? " and" : ""} ${fresh.length - k} more` : ""}`;
  let k = 0;
  if (fresh.length) { for (let n = Math.min(FILES, fresh.length); n >= 0; n--) if (fileLine(n).length + 1 <= left || n === 0) { k = n; break; } take(fileLine(k)); }
  const listed = fresh.slice(0, k);
  // Only a file that was named, or was named before and is still open, counts as told; a committed one not named is owed to the next block.
  for (const c of outside) if (c.open && (told.has(c.file) || listed.includes(c))) now.push(c.file);
  const owed = fresh.filter((c) => !c.open && !listed.includes(c)).slice(0, OWED).map((c) => ({ file: c.file, who: c.who }));

  const busy = board.open().filter((r) => r.seat !== seat && r.id !== current && r.type !== "fyi" && !isWaiting(r.status));
  const rows: string[] = [];
  const MORE = (n: number) => `- and ${n} more open: see the board`;
  for (const [n, r] of busy.slice(0, WORKING).entries()) {
    const l = `- ${r.seat}: ${r.id} ${cut(r.summary, 60)}`, rest = busy.length - n - 1;
    if (l.length + 1 + (rest ? MORE(rest).length + 1 : 0) > left) break;
    take(l);
    rows.push(l);
  }
  if (busy.length > rows.length && take(MORE(busy.length - rows.length))) rows.push(MORE(busy.length - rows.length));

  const lines = [...rows, ...(fresh.length ? [fileLine(k)] : []), ...impactLines];
  return {
    text: lines.length ? `Team now:\n${lines.join("\n")}` : "",
    sent: () => {
      try {
        const latest = read(board), gone = new Set(delivered.map((i) => i.k));
        latest[seat] = { head, shown: now, owed, impact: (latest[seat]?.impact ?? []).filter((i) => !gone.has(i.k)) };
        write(board, latest);
      } catch (e) { console.error("[capsule] could not record what the seat was told about the team:", e); }
    },
  };
}
