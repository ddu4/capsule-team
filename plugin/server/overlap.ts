// Is there a path that two folder lists both own? Exact for the patterns that core/owns.ts reads: it walks every list's patterns over all paths at once.
import { ownsMatch } from "./core/owns.ts";

/** `tail`: a plain name also owns what is below it. */
type Token = { at: "char"; char: string } | { at: "one" | "star" | "all" | "dirs" | "tail" };
type Pattern = { tokens: Token[]; negated: boolean };

function read(pattern: string): Pattern {
  let body = pattern.replace(/^!/, "").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  if (body.endsWith("/")) body += "**";
  const tokens: Token[] = (body.match(/\*\*\/|\*\*|\*|\?|[^]/gu) ?? []).map((m) => (m === "**/" ? { at: "dirs" } : m === "**" ? { at: "all" } : m === "*" ? { at: "star" } : m === "?" ? { at: "one" } : { at: "char", char: m }));
  if (!/[*?]/.test(body)) tokens.push({ at: "tail" }, { at: "all" });
  return { tokens, negated: pattern.startsWith("!") };
}

// A state is the next token's number; -n-1 is inside the folders that "**/" at n stands for.
function close(tokens: Token[], states: Iterable<number>): number[] {
  const all = new Set<number>();
  const add = (s: number) => {
    if (all.has(s)) return;
    all.add(s);
    const at = tokens[s]?.at;
    if (at === "star" || at === "all" || at === "dirs") add(s + 1);
    if (at === "tail") add(s + 2);
  };
  for (const s of states) add(s);
  return [...all].sort((a, b) => a - b);
}

function step(tokens: Token[], states: number[], c: string): number[] {
  const next: number[] = [], slash = c === "/";
  for (const s of states) {
    const n = s < 0 ? -s - 1 : s, t = tokens[n];
    if (!t) continue;
    if (t.at === "char" ? t.char === c : t.at === "one" ? !slash : false) next.push(n + 1);
    if (t.at === "star" && !slash) next.push(n);
    if (t.at === "all") next.push(n);
    if (t.at === "dirs") { next.push(-n - 1); if (slash) next.push(n + 1); }
    if (t.at === "tail" && slash) next.push(n + 1);
  }
  return close(tokens, next);
}

/** Where a path stands: at the start of a part, after ".", after "..", or in a name. Only a path ending in a name can be a file. */
const part = (at: number, c: string) => (c === "/" ? (at === 3 ? 0 : -1) : c === "." ? (at === 0 ? 1 : at === 1 ? 2 : 3) : 3);

/** A path that both lists own, or undefined. */
export function overlap(a: readonly string[], b: readonly string[]): string | undefined {
  const lists = [a, b].map((list) => list.filter((p) => p.replace(/^!/, "")));
  if (lists.some((list) => list.every((p) => p.startsWith("!")))) return undefined;
  const patterns = lists.flat().map(read);
  const used = new Set(patterns.flatMap((p) => p.tokens.flatMap((t) => (t.at === "char" ? [t.char] : []))));
  const other = [..."xyzqjkvw0123456789"].find((c) => !used.has(c)) ?? "\u0001";
  const alphabet = [other, "/", ".", ...[...used].filter((c) => c !== "/" && c !== ".")];
  type Node = { states: number[][]; at: number; path: string };
  const queue: Node[] = [{ states: patterns.map((p) => close(p.tokens, [0])), at: 0, path: "" }], met = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const { states, at, path } = queue[i];
    if (at === 3 && lists.every((list) => ownsMatch(path, list))) return path;
    for (const c of alphabet) {
      const next = part(at, c);
      if (next < 0) continue;
      const moved = patterns.map((p, n) => step(p.tokens, states[n], c));
      const alive = (from: number, to: number) => moved.slice(from, to).some((s, n) => s.length && !patterns[from + n].negated);
      if (!alive(0, lists[0].length) || !alive(lists[0].length, moved.length)) continue;
      const key = `${next} ${moved.join("|")}`;
      if (met.has(key)) continue;
      met.add(key);
      if (met.size > 20_000) throw new Error("These folder patterns are too involved to compare. Use simpler ones, such as docs/** or a file name.");
      queue.push({ states: moved, at: next, path: path + c });
    }
  }
  return undefined;
}
