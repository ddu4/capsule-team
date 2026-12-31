// Edits one value of team.toml as text, so every other key, comment and blank line stays as it was.
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";

export type Where = { seat: string } | "supervisor" | "skills" | "models" | "team" | "limits";

/** The comments of a TOML value's lines: all but the strings' own "#". */
function comments(value: string): string[] {
  const found: string[] = [];
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    if (quote) {
      if (value[i] === "\\" && quote[0] === '"') i++;
      else if (value.startsWith(quote, i)) { i += quote.length - 1; quote = ""; }
    } else if (value[i] === '"' || value[i] === "'") {
      quote = value.startsWith(value[i].repeat(3), i) ? value[i].repeat(3) : value[i];
      i += quote.length - 1;
    } else if (value[i] === "#") {
      const end = value.indexOf("\n", i);
      found.push(value.slice(i, end < 0 ? value.length : end).trimEnd());
      i = end < 0 ? value.length : end;
    }
  }
  return found;
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v)); // the parser makes objects without a prototype

/** A one-line inline table with `written` (`key = value`) in place of what it says for that key; undefined if it cannot be told where the old value ends. */
function inlineSet(line: string, key: string, written: string): string | undefined {
  const old = new RegExp(`([{,]\\s*)${key}\\s*=\\s*`).exec(line);
  if (!old) {
    const open = line.indexOf("{") + 1, rest = line.slice(open).trimStart();
    return `${line.slice(0, open)} ${written}${rest.startsWith("}") ? " " : ", "}${rest}`;
  }
  const value = old.index + old[0].length;
  for (let end = value + 1; end < line.length; end++) {
    if (!/^\s*[,}]/.test(line.slice(end))) continue;
    try { parse(`v = ${line.slice(value, end)}`); } catch { continue; }
    return `${line.slice(0, old.index)}${old[1]}${written}${line.slice(end).replace(/^\s*\}/, " }")}`;
  }
}

/** The text of team.toml with `key` set in that table, or removed when `value` is undefined. Throws if the result would not read back as the same team plus that one change. */
export function withValue(text: string, where: Where, key: string, value: string | number | readonly string[] | boolean | undefined): string {
  const hand = () => new Error(`Capsule could not change \`${key}\` in team.toml without changing something else; change it there by hand.`);
  const want = plain(parse(text)) as Record<string, any>;
  const table = typeof where === "string" ? (want[where] ??= {}) : (want.seat ?? []).find((s: { name?: unknown }) => s.name === where.seat);
  if (!table) throw new Error(`team.toml has no seat '${(where as { seat: string }).seat}'.`);
  if (value === undefined && !(key in table)) return text;
  if (value === undefined) delete table[key];
  else table[key] = value;

  const eol = text.includes("\r\n") ? "\r" : "";
  const lines = text.split("\n");
  const spelled = (k: string) => `(?:${k}|"${k}"|'${k}')`;
  const header = typeof where === "string" ? new RegExp(`^\\s*\\[\\s*${spelled(where)}\\s*\\]\\s*(#.*)?\\r?$`) : /^\s*\[\[\s*seat\s*\]\]\s*(#.*)?\r?$/;
  const headers = lines.flatMap((l, i) => (header.test(l) ? [i] : []));
  let start = headers[typeof where === "string" ? 0 : (want.seat as { name?: unknown }[]).findIndex((s) => s.name === where.seat)];
  let written = value === undefined ? undefined : `${JSON.stringify(key).slice(1, -1)} = ${Array.isArray(value) ? `[${value.map((v) => JSON.stringify(v)).join(", ")}]` : JSON.stringify(value)}`;
  // Without its own header a table may be written above the first one, as `limits = { … }` or as `limits.copies = 2`.
  const first = lines.findIndex((l) => /^\s*\[/.test(l));
  const top = start === undefined && typeof where === "string" ? lines.slice(0, first < 0 ? lines.length : first) : [];
  const inline = top.findIndex((l) => new RegExp(`^\\s*${spelled(where as string)}\\s*=\\s*\\{`).test(l));
  const dotted = top.findIndex((l) => new RegExp(`^\\s*${spelled(where as string)}\\s*\\.`).test(l));
  let mine = new RegExp(`^(\\s*)${spelled(key)}\\s*=`);
  let end: number | undefined;
  if (dotted >= 0) {
    start = dotted - 1;
    end = top.length;
    mine = new RegExp(`^(\\s*)${spelled(where as string)}\\s*\\.\\s*${spelled(key)}\\s*=`);
    if (written !== undefined) written = `${where}.${written}`;
  }
  if (inline >= 0) {
    if (written === undefined) throw hand();
    lines[inline] = inlineSet(lines[inline], spelled(key), written) ?? lines[inline];
  } else if (start === undefined) {
    if (typeof where !== "string") throw hand();
    const body = text.replace(/(\r?\n)*$/, "");
    lines.splice(0, lines.length, ...`${body}${eol}\n${eol}\n[${where}]${eol}\n${written}${eol}\n`.split("\n"));
  } else {
    const next = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
    end ??= next < 0 ? lines.length : next;
    const at = lines.findIndex((l, i) => i > start && i < end! && mine.test(l));
    if (at < 0) {
      if (written === undefined) throw hand();
      const name = typeof where === "string" ? -1 : lines.findIndex((l, i) => i > start && i < end! && /^\s*name\s*=/.test(l));
      lines.splice((name < 0 ? start : name) + 1, 0, `${written}${eol}`);
    } else {
      // The value may go over several lines: it ends where the lines from its key first read as TOML.
      let last = at;
      for (; last < lines.length; last++) {
        try { parse(lines.slice(at, last + 1).join("\n")); break; } catch {}
      }
      if (last === lines.length) throw hand();
      const indent = mine.exec(lines[at])![1];
      const notes = comments(lines.slice(at, last + 1).join("\n"));
      const after = notes.length && lines[last].trimEnd().endsWith(notes.at(-1)!) ? notes.pop()! : "";
      lines.splice(at, last - at + 1, ...notes.map((n) => `${indent}${n}${eol}`),
        ...(written !== undefined ? [`${indent}${written}${after ? ` ${after}` : ""}${eol}`] : after ? [`${indent}${after}${eol}`] : []));
    }
  }
  const result = lines.join("\n");
  let got: unknown;
  try { got = plain(parse(result)); } catch { throw hand(); }
  if (!isDeepStrictEqual(got, want)) throw hand();
  return result;
}
