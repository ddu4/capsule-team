// Edits one seat's `about` in team.toml as text, so every other key, comment and blank line stays as it was.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { parse } from "smol-toml";
import { aboutText } from "../shared/team.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";

const stringify = JSON.stringify; // a JSON string is a valid TOML string

/** The text of team.toml with the seat's `about` set, or removed when empty. Throws if the result would not read back as the same team plus that one change. */
export function withAbout(text: string, seat: string, about: string): string {
  const clean = aboutText(about);
  const before = parse(text) as { seat?: Record<string, unknown>[] };
  const index = (before.seat ?? []).findIndex((s) => s.name === seat);
  if (index < 0) throw new Error(`team.toml has no seat '${seat}'.`);
  const lines = text.split("\n");
  const headers = lines.flatMap((l, i) => (/^\s*\[\[\s*seat\s*\]\]\s*(#.*)?\r?$/.test(l) ? [i] : []));
  if (headers.length !== (before.seat ?? []).length) throw new Error("team.toml writes its seats in a form that Capsule does not edit; change `about` there by hand.");
  const start = headers[index], end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  const block = lines.slice(start, end < 0 ? lines.length : end);
  const eol = text.includes("\r\n") ? "\r" : "";
  const at = block.findIndex((l) => /^\s*about\s*=/.test(l));
  const hand = "team.toml has an `about` that Capsule does not edit; change it there by hand.";
  if (at < 0 && clean) {
    const name = block.findIndex((l) => /^\s*name\s*=/.test(l));
    block.splice(name < 0 ? 1 : name + 1, 0, `about = ${stringify(clean)}${eol}`);
  } else if (at >= 0) {
    // Only the value is replaced: what follows it on its last line (a comment) stays.
    const head = /^(\s*about\s*=\s*)([^]*)$/.exec(block[at])!;
    const open = /^("""|''')/.exec(head[2]);
    let last = at, tail: string;
    // The closing delimiter may be followed by one or two more quotes of the same kind, which belong to the value.
    const after = (l: string, from: number) => {
      const i = l.indexOf(open![1], from);
      if (i < 0) return null;
      let n = i + 3;
      while (l[n] === open![1][0] && n < i + 5) n++;
      return l.slice(n);
    };
    if (open) {
      const same = after(head[2], 3);
      if (same !== null) tail = same;
      else {
        last = block.findIndex((l, i) => i > at && l.includes(open[1]));
        if (last < 0) throw new Error(hand);
        tail = after(block[last], 0)!;
      }
    } else {
      const one = /^("(?:[^"\\]|\\.)*"|'[^']*')([^]*)$/.exec(head[2]);
      if (!one) throw new Error(hand);
      tail = one[2];
    }
    if (!/^\s*(#[^]*)?$/.test(tail)) throw new Error(hand);
    const indent = /^\s*/.exec(block[at])![0];
    const comment = tail.trimStart().startsWith("#") ? `${indent}${tail.trimStart()}` : null;
    block.splice(at, last - at + 1, ...(clean ? [`${head[1]}${stringify(clean)}${tail}`] : comment ? [comment] : []));
  }
  const result = [...lines.slice(0, start), ...block, ...(end < 0 ? [] : lines.slice(end))].join("\n");
  let after: unknown;
  try { after = parse(result); } catch { throw new Error("Capsule could not change `about` in team.toml; change it there by hand."); }
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)); // the parser makes objects without a prototype
  const want = plain(before);
  const mine = want.seat![index];
  if (clean) mine.about = clean; else delete mine.about;
  if (!isDeepStrictEqual(plain(after), want)) throw new Error("Capsule could not change `about` in team.toml without changing something else; change it there by hand.");
  return result;
}

/** Stores the line and answers with what was stored. */
export function setSeatAbout(board: Board, seat: string, about: string): string {
  const file = join(board.team, "team.toml");
  const result = withAbout(readFileSync(file, "utf8"), seat, about);
  writeTextAtomic(file, result);
  return aboutText(about);
}
