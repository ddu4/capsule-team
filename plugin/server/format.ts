// The format of a team's files (.team/), and the one way to change it. The number is `paseo.format` in team.local.json; a team without one has format 1.
// `paseo.format` and `paseo.workspace_id` must stay where they are in every later format, or another version of Capsule cannot tell what it has in front of it.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Board, Local } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";

/** Gets the files as the step before left them, by their path in .team, and returns the new text of those it changes or adds. It writes nothing itself. */
export type Conversion = (read: (path: string) => string | undefined) => Record<string, string>;
/** The first turns format 1 into 2, and so on. New optional fields need none. */
export const CONVERSIONS: Conversion[] = [];
export const currentFormat = () => CONVERSIONS.length + 1;

const LOCAL = "team.local.json";
/** There while files are being replaced, so that a crash in between is undone. */
const MARKER = "converting.json";
type Marker = { backup: string; to: number; changed: string[]; added: string[] };

const formatOf = (local: Local) => {
  const { format = 1 } = local.paseo as { format?: unknown };
  if (!Number.isInteger(format)) throw new Error(`${LOCAL}: paseo.format is not a number`);
  return format as number;
};
/** The latest backup that this version can read, as a path in the workspace. */
export function backupOf(board: Board, format?: number): string | null {
  const dir = join(board.team, "backup");
  const all = existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith(format ? `format-${format}-` : "format-")) : [];
  return all.length ? `.team/backup/${all.sort((a, b) => a.replace(/^format-\d+-/, "").localeCompare(b.replace(/^format-\d+-/, ""))).at(-1)}/RESTORE.txt` : null;
}

/** Conversions that failed since the plugin started: each is tried once, not at every look. */
const failed = new Map<string, string>();

/** Makes sure that this version can read and write the team. Throws a text for the user if not, and then nothing has changed. */
export function bringUpToDate(board: Board) {
  const now = currentFormat(), marker = join(board.team, MARKER);
  if (existsSync(marker)) board.withLock(() => { if (existsSync(marker)) finishOrUndo(board, marker); });
  const format = formatOf(board.local());
  if (format > now) {
    const backup = backupOf(board, now);
    throw new Error(`This team was last used with a newer version of Capsule: its files have format ${format}, and this version knows formats up to ${now}. Nothing was changed. To go on, install the newer version again.`
      + (backup ? ` To stay on this version, put back the team's files from before the change. How: ${backup}` : ""));
  }
  if (format === now) return;
  if (!failed.has(board.team)) {
    try {
      board.withLock(() => { if (formatOf(board.local()) < now) convert(board, marker); });
      return;
    } catch (e) {
      console.error(`[capsule] ${board.team} could not be converted:`, e);
      failed.set(board.team, (e as Error).message);
    }
  }
  throw new Error(`This team's files have format ${format} and could not be converted to ${now}: ${failed.get(board.team)}. ${existsSync(marker) ? "Its files are put back at the next try." : "Its files are as they were."} `
    + "To go on working with it, install the version of Capsule you had before. Reloading the plugin tries again.");
}

function convert(board: Board, marker: string) {
  const at = (path: string) => join(board.team, path);
  const from = formatOf(board.local()), to = currentFormat();
  // All steps are worked out before anything is written.
  const next = new Map<string, string>();
  const read = (path: string) => next.get(path) ?? (existsSync(at(path)) ? readFileSync(at(path), "utf8") : undefined);
  for (const step of CONVERSIONS.slice(from - 1)) for (const [path, text] of Object.entries(step(read))) next.set(path, text);
  const local = JSON.parse(read(LOCAL)!) as Local;
  next.delete(LOCAL);
  next.set(LOCAL, `${JSON.stringify({ ...local, paseo: { ...(local.paseo as object), format: to } }, null, 1)}\n`); // the last one written: its number says that all others are new

  const paths = [...next.keys()], changed = paths.filter((p) => existsSync(at(p))), added = paths.filter((p) => !changed.includes(p));
  const backup = `backup/format-${from}-${new Date().toISOString().replace(/\D/g, "").slice(0, 17)}`;
  try {
    for (const p of changed) copy(at(p), join(at(backup), "files", p));
    writeFileSync(join(at(backup), "RESTORE.txt"), restoreText(backup, from, to, added));
    writeTextAtomic(marker, JSON.stringify({ backup, to, changed, added } satisfies Marker));
    for (const [p, text] of next) { mkdirSync(dirname(at(p)), { recursive: true }); writeTextAtomic(at(p), text); }
    rmSync(marker);
  } catch (e) {
    if (existsSync(marker)) finishOrUndo(board, marker);
    else rmSync(at(backup), { recursive: true, force: true });
    if (formatOf(board.local()) !== to) throw e;
  }
}

function finishOrUndo(board: Board, marker: string) {
  const at = (path: string) => join(board.team, path);
  const { backup, to, changed, added } = JSON.parse(readFileSync(marker, "utf8")) as Marker;
  const done = formatOf(board.local()) === to;
  if (!done) {
    for (const p of changed) writeTextAtomic(at(p), readFileSync(join(at(backup), "files", p), "utf8"));
    for (const p of added) if (existsSync(at(p))) rmSync(at(p));
  }
  rmSync(marker);
  if (!done) rmSync(at(backup), { recursive: true, force: true });
}

function copy(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

const restoreText = (backup: string, from: number, to: number, added: string[]) => `Capsule changed this team's files from format ${from} to ${to} on ${new Date().toISOString().slice(0, 10)}.
"files" next to this text has every file it changed, as it was before. Agents, chats and your own files were not touched.

To go back:
1. Install the version of Capsule you had before. A newer one would convert the files again.
2. In the workspace folder, keep today's files and put the old ones back:

   cp -R .team ../team-before-restore
   cp -R .team/${backup}/files/. .team/
${added.length ? `   rm ${added.map((p) => `'.team/${p}'`).join(" ")}\n` : ""}
What the team wrote to these files after the change is then only in ../team-before-restore.
`;
