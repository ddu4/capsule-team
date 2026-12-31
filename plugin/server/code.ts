// Reads inline Python and JavaScript as far as it can be seen: which texts an expression can stand for, what is written or deleted, and what is started.
import { homedir } from "node:os";
import { dirname } from "node:path";
import { step } from "./bound.ts";

const HOME = homedir();
/** How code finds the home folder. */
const HOMES = { python: /^(?:pathlib\.)?Path\.home\(\)|^(?:os\.)?(?:environ(?:\.get\(|\[)|getenv\()\s*['"]HOME['"][^)\]]*[)\]]/, js: /^(?:require\(\s*['"](?:node:)?os['"]\s*\)\.|os\.)?(?:homedir\(\)|userInfo\(\)\.homedir)|^(?:process|Bun)\.env(?:\.HOME\b|\[\s*['"]HOME['"]\s*\])|^Deno\.env\.get\(\s*['"]HOME['"]\s*\)/ };
export const findsHome = (line: string, python: boolean) => new RegExp((python ? HOMES.python : HOMES.js).source.replaceAll("^", "") + "|expanduser").test(line);

/** The arguments of a call in code, from just after its bracket, and where it closes. */
export function argsAt(code: string, from: number) {
  step();
  const parts = [""];
  let depth = 1, i = from;
  for (; i < code.length && depth; i++) {
    const ch = code[i];
    if (/['"`]/.test(ch)) { const start = i; while (++i < code.length && code[i] !== ch) if (code[i] === "\\") i++; parts[parts.length - 1] += code.slice(start, i + 1); continue; }
    depth += /[([{]/.test(ch) ? 1 : /[)\]}]/.test(ch) ? -1 : 0;
    if (ch === "," && depth === 1) parts.push(""); else if (depth) parts[parts.length - 1] += ch;
  }
  return { parts: parts.map((p) => p.trim()).filter(Boolean), end: i };
}
/** An argument given by name: `file=x`. */
const plainArg = (arg: string) => arg.replace(/^\w+\s*=(?![=>])\s*/, "");

/** `open`: something follows that cannot be seen. */
export type Known = { text: string; open: boolean };
const JOINS = /^(?:require\([^)]*\)\.|[A-Za-z_][\w.]*\.)?(?:posix\.)?(join|resolve|normalize|normpath|abspath|realpath|fspath|str|String|Path|PurePath|PosixPath|expanduser|expandvars|joinpath|fileURLToPath|URL|dirname)\(/;
const glue = (a: Known, b: Known, how: "" | "/"): Known => (a.open ? a : how && b.text.startsWith("/") ? b : { text: a.text + (how && a.text && !a.text.endsWith("/") ? "/" : "") + b.text, open: b.open });
const each = (a: Known[], b: Known[], how: "" | "/") => a.flatMap((x) => b.map((y) => glue(x, y, how))).slice(0, 20);
const tilde = (k: Known) => ({ ...k, text: k.text.replace(/^~(?=\/|$)/, HOME) }), vars = (k: Known) => ({ ...k, text: k.text.replace(/\$(HOME\b|\{HOME\})/g, HOME) });

/** The texts an expression can stand for: literal texts, names set earlier in the code, the home folder, joins and templates. Undefined if its beginning is unknown. */
export function valuesOf(expr: string, code: string, python: boolean, depth = 0): Known[] | undefined {
  step();
  let rest = expr.trim(), out: Known[] | undefined, how: "" | "/" = "";
  const inner = (e: string, before = code) => (depth < 6 ? valuesOf(e, before, python, depth + 1) : undefined), unknown = () => out?.map((k) => ({ ...k, open: true }));
  const filled = (text: string, hole: RegExp, values: (string | undefined)[]) => {
    let all: Known[] = [{ text: "", open: false }], last = 0, n = 0;
    for (const m of text.matchAll(hole)) {
      const source = m[1]?.trim() && !/^\d+$/.test(m[1]) ? m[1].replace(/![rsa]$|:[^:]*$/, "") : values[m[1]?.trim() ? Number(m[1]) : n];
      n++;
      all = each(each(all, [{ text: text.slice(last, m.index), open: false }], ""), (source && inner(source)) || [{ text: "", open: true }], "");
      last = m.index + m[0].length;
    }
    return each(all, [{ text: text.slice(last), open: false }], "");
  };
  while (rest) {
    let piece: Known[] | undefined, used = 0;
    const quote = /^([rbufRBUF]{0,2})('''|"""|['"`])/.exec(rest), home = (python ? HOMES.python : HOMES.js).exec(rest), call = JOINS.exec(rest);
    if (/^(await|new)\s/.test(rest)) { rest = rest.replace(/^\w+\s+/, ""); continue; }
    if (quote) {
      let end = quote[0].length;
      while (end < rest.length && !rest.startsWith(quote[2], end)) end += rest[end] === "\\" ? 2 : 1;
      const text = rest.slice(quote[0].length, end);
      used = end + quote[2].length;
      const after = rest.slice(used), format = /^\.format\(/.exec(after), percent = python ? /^\s*%\s*(\()?/.exec(after) : null;
      if (quote[2] === "`") piece = filled(text, /\$\{([^}]*)\}/g, []);
      else if (/f/i.test(quote[1])) piece = filled(text, /\{([^{}]*)\}/g, []);
      else if (format) { const { parts, end: close } = argsAt(after, format[0].length); piece = filled(text, /\{(\w*)[^{}]*\}/g, parts); used += close; }
      else if (percent) { const { parts, end: close } = percent[1] ? argsAt(after, percent[0].length) : { parts: [after.slice(percent[0].length)], end: after.length }; piece = filled(text, /%[sdr]()/g, parts); used += close; }
      else piece = [{ text, open: false }];
    } else if (home) { piece = [{ text: HOME, open: false }]; used = home[0].length; }
    else if (/^(?:os\.getcwd|Path\.cwd|pathlib\.Path\.cwd|process\.cwd)\(\)/.test(rest)) { piece = [{ text: ".", open: false }]; used = rest.indexOf(")") + 1; }
    else if (call) {
      const { parts, end } = argsAt(rest, call[0].length), all = parts.map(plainArg).map((p) => inner(p));
      used = end;
      const known = all.findIndex((a) => !a), given = known < 0 ? all : all.slice(0, known);
      piece = given.length ? given.reduce<Known[]>((a, b, i) => (i ? each(a, b!, "/") : b!), []) : undefined;
      if (piece && known >= 0) piece = piece.map((k) => ({ ...k, open: true }));
      piece = piece?.map(call[1] === "expanduser" ? tilde : call[1] === "expandvars" ? vars : call[1] === "dirname" ? (k) => ({ ...k, text: dirname(k.text) }) : (k) => ({ ...k, text: k.text.replace(/^file:\/\//, "") }));
    } else if (rest[0] === "(") { const { parts, end } = argsAt(rest, 1); piece = parts.length === 1 ? inner(parts[0]) : undefined; used = end; }
    else {
      const name = /^[A-Za-z_$][\w$]*/.exec(rest)?.[0];
      if (name && !/^\s*\(/.test(rest.slice(name.length))) {
        used = name.length;
        const safe = name.replace(/\$/g, "\\$"), set = [...code.matchAll(new RegExp(`(?:^|[;\\n{(,]|\\b(?:const|let|var)\\s)\\s*${safe}\\s*(?::\\s*\\w+\\s*)?=(?![=>])\\s*([^;\\n]+)`, "g"))].at(-1), loop = [...code.matchAll(new RegExp(`\\bfor\\s*\\(?\\s*(?:const|let|var)?\\s*${safe}\\s+(?:in|of)\\s*([[(])`, "g"))].at(-1);
        piece = loop && loop.index > (set?.index ?? -1) ? argsAt(code, loop.index + loop[0].length).parts.flatMap((p) => inner(p, code.slice(0, loop.index)) ?? []) : set ? inner(set[1], code.slice(0, set.index)) : undefined;
        if (!piece?.length) piece = undefined;
      }
    }
    if (!piece) return unknown();
    rest = rest.slice(used);
    // What is called on it.
    for (let m; (m = /^\s*\.(\w+)(\()?/.exec(rest));) {
      const { parts, end } = m[2] ? argsAt(rest, m[0].length) : { parts: [], end: m[0].length };
      if (m[1] === "expanduser") piece = piece!.map(tilde);
      else if (m[1] === "joinpath") for (const p of parts) piece = each(piece!, inner(p) ?? [{ text: "", open: true }], "/");
      else if (m[1] === "parent") piece = piece!.map((k) => ({ ...k, text: dirname(k.text) }));
      else if (!/^(resolve|absolute|as_posix|toString|strip|trim|href|pathname|encode|decode)$/.test(m[1])) return each(out ?? [{ text: "", open: false }], piece!.map((k) => ({ ...k, open: true })), how);
      rest = rest.slice(end);
    }
    out = out ? each(out, piece!, how) : piece;
    rest = rest.trimStart();
    const next = /^(\+|\/)(?![/=])/.exec(rest)?.[1];
    if (!next) return /^(\|\||\?\?|or\b|if\b|\)|$)/.test(rest) ? out : unknown();
    how = next === "/" ? "/" : "";
    rest = rest.slice(1).trimStart();
  }
  return out;
}

/** Calls that write or delete, and which of their arguments is the place: -1 is what the call is made on. */
const PY: readonly (readonly [RegExp, readonly number[]])[] = [[/(?<![\w.])(?:os\.)?(?:remove|unlink|rmdir|removedirs|truncate)\s*\(/g, [0]], [/(?<![\w.])(?:os\.)?(?:rename|replace|renames)\s*\(/g, [0, 1]], [/(?<![\w.])(?:shutil\.)?rmtree\s*\(/g, [0]], [/(?<![\w.])shutil\.move\s*\(/g, [0, 1]],
  [/(?<![\w.])(?:shutil\.)?copy(?:file|tree|2|mode|stat)?\s*\(/g, [1]], [/(?<![\w.])os\.(?:symlink|link)\s*\(/g, [1]], [/(?<![\w.])os\.(?:chmod|chown)\s*\(/g, [0]], [/\.\s*(?:write_text|write_bytes|unlink|rmdir|touch|rename|symlink_to|chmod)\s*\(/g, [-1]]];
const JS: typeof PY = [[/\b(?:writeFile|appendFile|createWriteStream|unlink|rm|rmdir|truncate|chmod|writeTextFile|remove)(?:Sync)?\s*\(/g, [0]], [/\bBun\.write\s*\(/g, [0]], [/\brename(?:Sync)?\s*\(/g, [0, 1]], [/\b(?:cp|copyFile|symlink|link)(?:Sync)?\s*\(/g, [1]]];

/** The places that code writes to or deletes, as far as they can be seen. */
export function written(code: string, python: boolean): Known[] {
  const found: Known[] = [], add = (expr: string | undefined, before: string) => { if (expr) found.push(...(valuesOf(plainArg(expr), before, python) ?? valuesOf(plainArg(expr), code, python) ?? [])); };
  for (const m of code.matchAll(/\bopen(?:Sync)?\s*\(/g)) {
    const { parts } = argsAt(code, m.index + m[0].length), front = code.slice(Math.max(0, m.index - 80), m.index), method = python && /\.\s*$/.test(front) && !/(^|[^\w.])(\w+\.)*(io|codecs|gzip|os|bz2|lzma)\.$/.test(front), mode = parts.slice(method ? 0 : 1).map(plainArg).find((a) => /^['"][rwaxbt+]+['"]$/.test(a));
    if (mode && /[wax+]/.test(mode)) add(method ? receiver(code, m.index) : parts[0], code.slice(0, m.index));
  }
  for (const [call, which] of python ? PY : JS) for (const m of code.matchAll(call)) {
    const { parts } = argsAt(code, m.index + m[0].length);
    for (const i of which) add(i < 0 ? receiver(code, m.index) : parts[i], code.slice(0, m.index));
  }
  return found;
}
/** What a method is called on, for `Path("x").joinpath("y").write_text(…)` and `p.unlink()`. */
function receiver(code: string, dot: number): string {
  const before = code.slice(0, dot).trimEnd().replace(/\s*\.$/, "");
  let i = before.length;
  for (;;) {
    if (before[i - 1] === ")") { let depth = 0; do { i--; if (before[i] === ")") depth++; else if (before[i] === "(") depth--; } while (i > 0 && depth); }
    const end = i;
    while (i > 0 && /[\w.]/.test(before[i - 1])) i--;
    const word = before.slice(i, end);
    if (!word.startsWith(".") || before[i - 1] !== ")") return before.slice(i);
  }
}

const PY_STARTS = /(?<![\w.])(?:subprocess\.\w+|os\.(?:system|popen|exec\w+|spawn\w+)|run|call|check_call|check_output|Popen|system|popen)\s*\(/g, JS_STARTS = /(?<!\/[gimsuy]*\.)\b(?:exec|spawn|execFile|fork|execa|execaCommand|system)(?:Sync)?\s*\(/g;
/** The commands that code starts, as words or as shell text. What cannot be seen in them is left as `$UNKNOWN`. */
export function started(code: string, python: boolean): (string[] | string)[] {
  const known = (all: Known[] | undefined) => (all?.length ? all.map((k) => k.text + (k.open ? "$UNKNOWN" : "")) : undefined);
  return [...code.matchAll(python ? PY_STARTS : JS_STARTS)].flatMap((m): (string[] | string)[] => {
    const before = code.slice(0, m.index), parts = argsAt(code, m.index + m[0].length).parts.map(plainArg), first = parts[0] ?? "", value = (e: string) => known(valuesOf(e, before, python))?.[0] ?? "$UNKNOWN";
    const named = /^\w+$/.test(first) ? [...before.matchAll(new RegExp(`\\b${first}\\s*=\\s*\\[`, "g"))].at(-1) : undefined;
    const items = first.startsWith("[") ? argsAt(first, 1).parts : named ? argsAt(before, named.index + named[0].length).parts : undefined;
    if (items) return [items.map(value)];
    if (parts[1]?.startsWith("[")) return [[value(first), ...argsAt(parts[1], 1).parts.map(value)]];
    return known(valuesOf(first, before, python)) ?? [];
  }).concat(python ? [] : [...code.matchAll(/(?<![\w$])\$`((?:\\.|[^`\\])*)`/g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, "$UNKNOWN")));
}
