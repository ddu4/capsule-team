// Reads shell commands: which programs a command starts, where, and with what, as the shell would see it. It decides nothing.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { step } from "./bound.ts";
import { closing, fill, literal, startEnv, type Filled } from "./places.ts";
import { operands } from "./cli.ts";
import { RUNTIMES, SHELLS } from "./programs.ts";
import { canonical, isStream, within, type Context } from "./scope.ts";

// ---------- reading a command line ----------
const SAFE_REDIRECT = /(?:^|(?<=[\s;|&]))2>&1(?=$|[\s;|&)])|[12&]?>\s*\/dev\/null(?=$|[\s;|&)])/g;
/** `data`: quoted text with spaces, such as a commit message or inline code. `plain`: some of it is not quoted, so the shell expands patterns in it. */
type Word = { s: string; data: boolean; plain: boolean; /** The same text, in which only what the shell fills in still has its `$`. */ live: string; /** It has a `{` that is not quoted, so the shell writes out `{a,b}` in it. */ braced: boolean; /** The shell may make several words of it, or none: it fills in something without quotes, or a whole list. */ loose: boolean; /** It has a pattern of file names that is not quoted. */ glob: boolean };

/** Where the quoted text that starts at `from` ends. In `$'…'` a backslash also protects a quote. */
function quoteEnd(text: string, from: number): number {
  const ch = text[from], escapes = ch === '"' || text[from - 1] === "$";
  let j = from + 1;
  while (j < text.length && text[j] !== ch) j += escapes && text[j] === "\\" ? 2 : 1;
  return j;
}
const COMMENT = /^#[^\n]*/;
/** A `#` starts a comment only at the beginning of a word. */
const comment = (text: string, i: number) => (text[i] === "#" && (i === 0 || /[\s;|&()]/.test(text[i - 1])) ? COMMENT.exec(text.slice(i))![0] : "");

/** `pipe`: its input is what the segment before prints. `inner`: it is from a substitution. `sets`: variables that a `((…))` starting here sets. */
type Segment = Word[] & { pipe?: boolean; inner?: boolean; sets?: string[] };
/** The variables that a sum such as `m=1` or `m++` changes. */
const setBySum = (sum: string) => [...sum.matchAll(/(?:\+\+|--)\s*([A-Za-z_]\w*)|([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*(?:\+\+|--|(?:<<|>>|[-+*/%&^|])?=(?!=))/g)].map((m) => m[1] ?? m[2]);
/** Splits a command line into segments of words. Substitutions become segments of their own, also inside double quotes. `torn`: a quote has no end, so the parts may be wrong. */
function segments(text: string, state: { torn: boolean } = { torn: false }): Segment[] {
  step();
  const out: Segment[] = [[]];
  let word: Word | undefined;
  const end = () => { if (word) out.at(-1)!.push(word); word = undefined; };
  const add = (s: string, data = false, plain = true, live = s) => { word = { s: (word?.s ?? "") + s, data: data || !!word?.data, plain: plain || !!word?.plain, live: (word?.live ?? "") + live, braced: (plain && s === "{" && live === s) || !!word?.braced, loose: (plain ? /[$`]/ : /\$\{?[@!]|\[@\]/).test(live) || !!word?.loose, glob: (plain && live === s && /[*?[]/.test(s)) || !!word?.glob }; };
  /** Runs before the command it is part of, and after those in front of it. */
  const before = (inner: Segment[]) => { for (const s of inner) s.inner = true; out.splice(out.length - 1, 0, ...inner); };
  const src = text.replace(SAFE_REDIRECT, " ").replace(/\\\n/g, " ");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const j = quoteEnd(src, i), inner = src.slice(i + 1, j);
      if (j >= src.length) state.torn = true;
      if (ch === '"' && /\$\(|`/.test(inner)) before(segments(inner.replace(/^[^$`]*(?=\$\(|`)/, "").replace(/\$\(|[`)]/g, ";")));
      add(inner, /\s/.test(inner), false, ch === "'" ? literal(inner) : inner.replace(/\\([$`"\\])/g, (_, x) => literal(x)));
      i = j;
    } else if (ch === "\\") add(src[++i] ?? "", false, true, literal(src[i] ?? ""));
    else if (ch === "$" && /['"]/.test(src[i + 1] ?? "")) continue;
    else if (!word && comment(src, i)) i += comment(src, i).length - 1;
    else if ((ch === "$" && src[i + 1] === "(") || (ch === "`" && src.includes("`", i + 1))) {
      // Its commands are judged like any other, and the word goes on with whatever they print.
      const close = ch === "$" ? closing(src, i) : src.indexOf("`", i + 1);
      if (close < 0) continue;
      before(segments(src.slice(i + (ch === "$" ? 2 : 1), close)));
      add("$…", false, true, src.slice(i, close + 1));
      i = close;
    }
    else if (ch === "|" && src[i - 1] === ">") add(ch);
    else if (/[;|&\n()`]/.test(ch)) {
      end();
      if (out.at(-1)!.length) out.push([]);
      const sum = ch === "(" ? /^\(\(([\s\S]*?)\)\)/.exec(src.slice(i)) : null;
      if (sum) out.at(-1)!.sets = setBySum(sum[1]);
      if (ch === ";" || ch === "&" || (ch === "|" && src[i + 1] === "|")) out.at(-1)!.pipe = false;
      else if (ch === "|") out.at(-1)!.pipe = true;
      // `||` is no pipe, and `|&` is one.
      if (ch === "|" && /[|&]/.test(src[i + 1] ?? "")) i++;
    }
    else if (/\s/.test(ch)) end();
    else add(ch);
  }
  end();
  return out.filter((w) => w.length);
}

/**
 * Takes here-documents out of a command: their text is input, not commands. Returns undefined for an unfinished one, so that the text is
 * then read as commands.
 */
export function takeHeredocs(text: string): { head: string; bodies: string[] } | undefined {
  let head = "";
  const bodies: string[] = [], tags: { tag: string; quoted: boolean; tabs: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const j = quoteEnd(text, i);
      head += text.slice(i, j + 1);
      i = j;
    } else if (ch === "\\") head += ch + (text[++i] ?? "");
    else if (comment(text, i)) i += comment(text, i).length - 1;
    else if (text.startsWith("<<<", i)) { head += " <<< "; i += 2; }
    else if (text.startsWith("<<", i)) {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([\w.-]+))/.exec(text.slice(i));
      if (!m) return;
      tags.push({ tag: m[2] ?? m[3] ?? m[4], quoted: m[4] === undefined, tabs: m[1] === "-" });
      head += " ";
      i += m[0].length - 1;
    } else if (ch === "\n" && tags.length) {
      for (const { tag, quoted, tabs } of tags.splice(0)) {
        const lines = text.slice(i + 1).split("\n");
        const end = lines.findIndex((l) => (tabs ? l.replace(/^\t+/, "") : l) === tag);
        const body = lines.slice(0, end).join("\n");
        if (end < 0) return;
        bodies.push(body);
        // The text is input, but the shell runs the substitutions in it.
        if (!quoted) head += `\n${substitutions(body).join("\n")}`;
        i += lines.slice(0, end + 1).join("\n").length + 1;
      }
      head += "\n";
    } else head += ch;
  }
  return tags.length ? undefined : { head, bodies };
}

function substitutions(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text.startsWith("$(", i) && !text.startsWith("$((", i)) { const end = closing(text, i); if (end < 0) return out; out.push(text.slice(i + 2, end)); i = end; }
    else if (text[i] === "`") { const end = text.indexOf("`", i + 1); if (end < 0) return out; out.push(text.slice(i + 1, end)); i = end; }
  }
  return out;
}

const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "time", "command", "builtin", "exec", "nohup", "env", "xargs", "nice", "timeout", "gtimeout", "caffeinate"]);
/** Whether the options of `command`, which end at the first other word, ask where a name is found. */
function looksUp(words: Word[]): boolean {
  const end = words.findIndex((w) => !w.s.startsWith("-") || w.s === "--");
  return words.slice(0, end < 0 ? words.length : end).some((w) => /^-p*[vV][pvV]*$/.test(w.s));
}

/** The program a segment runs and its arguments, past keywords, assignments and wrappers. */
function unwrap(all: Word[]): { program: string; args: Word[]; piped: boolean; assigns: string[] } {
  let i = 0, piped = false;
  const assigns: string[] = [];
  for (; i < all.length; i++) {
    const s = all[i].s;
    if (/^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(s)) assigns.push(s);
    // `command -v NAME...` only looks the names up, so none of them is a program that runs.
    else if (s === "command" && looksUp(all.slice(i + 1))) break;
    else if (KEYWORDS.has(s)) {
      if (s === "env" && i === all.length - 1) return { program: "printenv", args: [], piped, assigns };
      if (s === "xargs") piped = true;
      if (/^(env|xargs|nice|g?timeout|exec|command|time)$/.test(s)) {
        // Options of the wrapper, with the value of those that take one.
        while (all[i + 1]?.s.startsWith("-")) i += /^-[nIPLsuck]$/.test(all[i + 1].s) ? 2 : 1;
        if (/timeout$/.test(s)) i++;
      }
    } else break;
  }
  return { program: all[i]?.s ?? "", args: all.slice(i + 1), piped, assigns };
}

// ---------- code in a command ----------
/** The file a runtime runs, unless its code comes from elsewhere: after "-" there are only arguments for it. */
export const scriptOf = (plain: readonly string[]) => { const at = plain.indexOf("-"); return operands(at < 0 ? plain : plain.slice(0, at), SCRIPT_TAKES)[0]?.text; };
const SCRIPT_TAKES = /^(--(import|require|loader|experimental-loader|env-file|test-name-pattern|test-reporter|conditions|config|project|cwd)|-[rCcWX])$/;
/** The code that a call of a runtime runs: undefined for a script file, null if it comes from elsewhere, such as a here-document. */
function sourceOf(program: string, plain: readonly string[]): string | null | undefined {
  const at = plain.findIndex((a) => (program.startsWith("python") ? a === "-c" : program === "php" ? a === "-r" : /^-([lnpaw0]*e|p|-eval|-print)$/.test(a) || (program === "deno" && a === "eval")));
  return at >= 0 ? plain[at + 1] ?? "" : scriptOf(plain) ? undefined : null;
}

/**
 * Which argument of grep or rg is the text to look for, so no place: the first one that is no option.
 * -1 where that is not certain: an option that may take a value or change the mode, or a variable that may hold one, anywhere in the call;
 * braces up to the pattern or with an option in them, a pattern of names as a place, or arguments that come from xargs.
 */
function searchWord(program: string, args: Word[], piped: boolean): number {
  const flags = /^([ef]?grep)$/.test(program) ? /^(-[nirRlLIwoscvhHEFPqxabzZ]+|-[ABCm]\d+|--(recursive|ignore-case|line-number|fixed-strings|extended-regexp)|--(include|exclude|exclude-dir)=.*)$/ : /^(rg|ag)$/.test(program) ? /^(-[nilwoscvHxSFPqN]+|-[ABCm]\d+|--(hidden|no-ignore|no-heading|line-number|ignore-case|fixed-strings))$/ : undefined;
  const at = flags ? args.findIndex((a) => !flags.test(a.s)) : -1;
  // A word that begins with - is read as an option, in quotes or not.
  if (at < 0 || args[at].s.startsWith("-") || piped || args.some((a, i) => (a.braced && (i <= at || /(^|[{,])-/.test(a.s))) || (i !== at && a.plain && /[*?[]/.test(a.s) && !flags!.test(a.s)))) return -1;
  return args.every((a, i) => i === at || flags!.test(a.s) || !/^-|[$`]/.test(a.s)) ? at : -1;
}

// ---------- text that is decoded and run ----------
/** A program that turns unreadable text back into what it says, and prints it. */
function isDecoder(words: Word[]): boolean {
  const { program, args } = unwrap(words), name = program.split("/").pop()!, plain = args.map((a) => a.s);
  if (words.some((w) => w.plain && /^1?>(?!&|\/dev\/stdout$)/.test(w.s)) || plain.some((a) => a === "-out" || (name === "base64" && a === "-o"))) return false;
  if (/^g?base(32|64)$/.test(name)) return plain.some((a) => /^(-[a-zA-Z]*[dD][a-zA-Z]*|--decode)$/.test(a));
  if (name === "xxd") return plain.some((a) => /^-[a-z]*r/.test(a));
  return name === "openssl" && plain.includes("-d");
}
/** Whether a program runs as code what it reads from its input: `piped` through xargs, it takes it as arguments. */
function runsInput(words: Word[]): boolean {
  let { program, args, piped } = unwrap(words);
  if (/^(sudo|doas)$/.test(program)) ({ program, args } = unwrap(args.slice(args.findIndex((a) => !a.s.startsWith("-")))));
  const name = program.split("/").pop()!, plain = args.map((a) => a.s), stdin = plain.some((a) => a === "-" || a === "/dev/stdin");
  if (SHELLS.has(name) || /^\$\{?SHELL\b/.test(name)) return piped || stdin || (!plain.some((a) => /^-[a-zA-Z]*c$/.test(a)) && (plain.includes("-s") || !operands(plain, /^-[a-zA-Z]*[oO]$|^--(rcfile|init-file)$/).length));
  if (/^(source|\.)$/.test(name)) return stdin;
  if (name === "eval") return piped;
  if (!RUNTIMES.has(name)) return false;
  return piped || sourceOf(name, plain) === null || (stdin && sourceOf(name, plain) === undefined);
}
/** The commands of the substitutions in a word. */
const inside = (w: Word) => substitutions(w.live);
/** Whether what a command prints has been decoded on the way. */
const decodes = (text: string): boolean => segments(text).some((s) => isDecoder(s) || s.some((w) => inside(w).some(decodes)));
/** Where a program takes the code it runs from, if a substitution is there. */
function codeWords(words: Word[]): Word[] {
  const { program, args } = unwrap(words), name = program.split("/").pop()!, plain = args.map((a) => a.s);
  const command = words.slice(0, words.length - args.length).filter((w) => !/^[A-Za-z_]\w*\+?=/.test(w.s)), input = args.filter((a, i) => /^\d*<(<<)?/.test(a.s) || /^\d*<(<<)?$/.test(plain[i - 1] ?? ""));
  if (name === "eval") return [...command, ...args];
  if (!(SHELLS.has(name) || RUNTIMES.has(name) || /^(source|\.)$/.test(name))) return command;
  const at = plain.findIndex((a) => (SHELLS.has(name) ? /^-[a-zA-Z]*c$/ : /^-([lnpaw0]*e|c|r|p|-eval|-print)$/).test(a));
  return [...command, ...input, ...(at >= 0 ? args.slice(at + 1, at + 2) : args.filter((a) => !a.s.startsWith("-")).slice(0, 1))];
}
/** Whether a command decodes text and runs the result, so that nobody can read what it does. */
export function runsDecoded(text: string, depth = 0): boolean {
  const taken = takeHeredocs(text), shell = taken && segments(taken.head).some((s) => SHELLS.has(unwrap(s).program.split("/").pop()!));
  // `<(…)` is read like `$(…)`.
  const all = segments((!taken || shell ? text : taken.head).replace(/<\(/g, "<$("));
  let decoded = false;
  for (const words of all) {
    step();
    if (!words.inner) {
      if (decoded && words.pipe && runsInput(words)) return true;
      decoded = isDecoder(words) || words.some((w) => inside(w).some(decodes)) || (decoded && !!words.pipe) || (decoded && words[0].s === "}");
    }
    if (codeWords(words).some((w) => inside(w).some(decodes))) return true;
    if (depth < 5 && !words.inner && words.some((w) => inside(w).some((t) => runsDecoded(t, depth + 1)))) return true;
  }
  return false;
}

// ---------- the whole command ----------
const TEMP = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/dev/null"];
const PROGRAM_DIRS = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
export const isTemp = (path: string) => TEMP.some((t) => within(path, t));
/** A temp folder that anyone may use. The main folder and other worktrees are not, wherever they are. */
export const freeTemp = (c: Pick<Context, "apart">, path: string) => isTemp(path) && !c.apart?.some((a) => within(path, a));
const DECLARES = /^(export|declare|typeset|readonly|local)$/;
/** Commands after which a variable of the command line can hold anything. */
const RUNS_HERE = /^(eval|source|\.)$/;
/** What `trap` may run at any later point and change a variable with. */
const CHANGES_LATER = /=|(^|[\s;&|({])(eval|source|\.|read|mapfile|readarray|getopts|unset|let|printf\s+-v)(\s|$)/;
const FUNCTIONS = /(?:^|[;&|\n({])\s*(?:function\s+([\w-]+)|([\w-]+)\s*\(\s*\))/g;
/** Variables that a command sets in a way that is no assignment: `((m=…))`, `${m:=x}`, `$((m=…))` and `select m in`. */
function setInside(words: Segment): string[] {
  const { program, args } = unwrap(words);
  return [...(words.sets ?? []), ...(program === "select" && args[0] ? [args[0].s] : []),
    ...words.flatMap((w) => [...[...w.live.matchAll(/\$\{([A-Za-z_]\w*)(?:\[[^\]]*\])?:?=/g)].map((m) => m[1]), ...[...w.live.matchAll(/\$\(\(([\s\S]*?)\)\)/g)].flatMap((m) => setBySum(m[1]))])];
}

/** Where `for v in` starts in a command, also after `do` or `then`; -1 if it is no such loop. */
function loopAt(words: Word[]): number {
  const at = words.findIndex((w) => !/^(do|then|else|\{|!|time)$/.test(w.s));
  return words[at]?.s === "for" && words[at + 2]?.s === "in" ? at : -1;
}

/**
 * Writes out `for v in a b; do ... $v ...; done`: each command that uses the variable, once per value. A loop over patterns or other variables is left as it is.
 */
function unroll(all: Word[][]): Word[][] {
  const known: string[] = [];
  for (const loop of all.filter((w) => loopAt(w) >= 0)) {
    const at = loopAt(loop), [f, name, , ...values] = loop.slice(at);
    step();
    const changed = all.some((w) => RUNS_HERE.test(unwrap(w).program) || w.some((x, i) => x.s.startsWith(`${name.s}=`) || x.s.startsWith(`${name.s}+=`) || (x.s === name.s && w.slice(0, i).some((y) => /^(read|unset|export|declare|typeset|readonly|local|let|mapfile|readarray|getopts|printf)$/.test(y.s))) || (w.some((x) => x.s === "printf") && w.some((x) => x.s.startsWith("-v")))));
    if (changed || !values.length || values.length > 50 || !/^\w+$/.test(name.s) || values.some((v) => (v.plain ? /[$*?[{~`\s]/ : /[$`\s]/).test(v.s)) || known.includes(name.s)) continue;
    known.push(name.s);
    const uses = new RegExp(`\\$(?:${name.s}\\b|\\{${name.s}\\})`, "g");
    // Loops inside loops multiply. Past this, an inner one stays as it is, and its variable unknown.
    if (at && all.filter((w) => w.some((x) => x.s.search(uses) >= 0)).length * values.length > 500) continue;
    all = all.filter((w) => !w.includes(f)).flatMap((w) => (w.some((x) => x.s.search(uses) >= 0) ? values.map((v) => Object.assign(w.map((x) => ({ ...x, s: x.s.replace(uses, () => v.s), live: x.live.replace(uses, () => v.live) })), { sets: (w as Segment).sets })) : [w]));
  }
  return all;
}

/** One part of a command as the shell would see it. A value it cannot know stands there as it was written, and is `open`. */
/** `"$(cat <<'X' … X)"`: a text written out in the command. A quoted tag keeps the shell from filling anything into it. */
export function literalHeredoc(text: string): boolean {
  const m = /^\$\(\s*cat <<(-?)[ \t]*(['"])([\w.-]+)\2\n([\s\S]*)\n\t*\3\n?[ \t]*\)$/.exec(text);
  return !!m && !m[4].split("\n").some((l) => (m[1] ? l.replace(/^\t+/, "") : l) === m[3]);
}

export type Part = { program: string; args: { texts: string[]; open: boolean; data: boolean; braced: boolean; loose: boolean; glob: boolean; /** Written out as it is: nothing for the shell to fill in or expand. */ literal: boolean }[]; step: { base: string; plain: string[]; piped: boolean }; sub?: string; settings: { name: string; values?: string[] }[];
  /** Where output goes, and those of these places that only the shell knows. */ targets: string[]; openTargets: string[]; /** Files that it gets as input. */ inputs: string[]; /** Its input is what the command before a `|` prints. */ fed?: boolean;
  /** Places outside the workspace that it names, the one it runs in, and the one its program is in. */ refs: string[]; /** The same, without the text that grep or rg looks for. */ places: string[]; strayed?: string; from?: string; /** Its program, if it is given as a file. */ path?: string; root: string; changed?: string[]; /** The folder it runs in, if only the shell knows it. */ adrift?: string;
  /** Inline code; null if it is in `bodies`. `input`: a here-string. */ source?: string | null; bodies: readonly string[]; input?: string;
  /** `sure`: the word is used as a place, so it counts also where its top folder does not exist. */ outside: (word: string, sure?: boolean) => string | undefined; known: (name: string) => string[] | undefined; prints: boolean; /** The parts that run before this one. */ earlier: readonly { program: string; plain: string[]; targets: string[]; base: string }[] };

/** Goes through a command part by part, along its folders and variables. If a quote has no end, also line by line, with such quotes left out: better a part too many than one that nobody saw. */
export function follow(text: string, c: Context, visit: (part: Part) => void) {
  if (!walk(text, c, visit)) return;
  const odd = (line: string, quote: string) => line.replace(/\\./g, "").split(quote).length % 2 === 0;
  walk(text.split("\n").map((line) => ["'", '"'].reduce((l, q) => (odd(l, q) ? l.replaceAll(q, " ") : l), line)).join("\n"), c, visit);
}
/** Whether it was torn. */
function walk(text: string, c: Context, visit: (part: Part) => void): boolean {
  const state = { torn: false }, taken = takeHeredocs(text), heads = taken && segments(taken.head, state);
  // A shell runs the here-document it is given, so there the text is commands after all.
  const bodies = taken?.bodies.length && !heads!.some((w) => /^(ba|z|da|k|fi)?sh$|^(eval|source|ssh)$/.test(unwrap(w).program.split("/").pop()!)) ? taken.bodies : [];
  const all = unroll(bodies.length ? heads! : segments(taken && !taken.bodies.length ? taken.head : text, state));
  const env = startEnv(), set = new Set<string>(), earlier: Part["earlier"][number][] = [];
  let base: string | undefined = c.cwd, before: string | undefined, adrift: string | undefined, strayed: string | undefined = within(c.cwd, c.root) || freeTemp(c, c.cwd) ? undefined : c.cwd;
  /** From a `trap` that can change variables on, nothing is known. */
  let trapped = false;
  /** A name that is set twice can have either value: which one may depend on a condition. */
  const assign = (name: string, values: string[] | undefined) => {
    const old = env.get(name);
    env.set(name, trapped ? undefined : !set.has(name) ? values : values && old ? [...new Set([...old, ...values])] : undefined);
    set.add(name);
  };
  const functions = new Set([...text.matchAll(FUNCTIONS)].map((m) => m[1] ?? m[2]));
  const opaque = all.some((w) => RUNS_HERE.test(unwrap(w).program)) || (functions.size > 0 && /(^|[;&|({\n])\s*(eval|source|\.)\s/.test(text));
  const values = (filled: Filled[]) => (filled.some((f) => f.open) ? undefined : filled.map((f) => f.text));

  /** The place outside the workspace that a word leads to. */
  const outsideOf = (word: string, first = "", sure = false): string | undefined => {
    step();
    if (/^~[^/+-]/.test(word)) return word;
    if (word.startsWith("~")) {
      for (const h of word[1] === "+" ? [base] : word[1] === "-" ? [before] : env.get("HOME") ?? [homedir()]) { const at = h ? outsideOf(h + word.replace(/^~[+-]?/, ""), "", sure) : word; if (at) return at; }
      return;
    }
    if (!/^(\/|\.\.(\/|$))|^[^\s]*\/\.\.(\/|$)/.test(word)) return;
    const top = "/" + word.replace(/^\/+/, "").split("/")[0];
    // Elsewhere a text such as /start/,/end/ is more likely a pattern than a place, and so is one with other signs in it.
    if (word.startsWith("/") && (/^\/\/(\s|$)/.test(word) || (!(sure && /^(\/[\w.@+ -]*)+$/.test(word)) && !existsSync(top) && !/[*?[]/.test(top)))) return;
    if (isStream(word)) return;
    const path = canonical(c, resolve(base ?? c.cwd, word.replace(/^\/+/, "/")));
    // Temp folders are for full paths. Climbing out of a workspace that is itself in one still leaves the workspace.
    if (within(path, c.root) || (word.startsWith("/") && freeTemp(c, path)) || (word === first && PROGRAM_DIRS.some((d) => within(path, d)))) return;
    return path;
  };
  // Code names its paths in strings.
  const strings = (code: string) => [...code.matchAll(/(['"`])((?:~|\/|\.\.\/)[^'"`\n]*|\.\.)\1/g)].map((m) => m[2]);
  const pieces = (w: Word, t: string) => [...(w.data ? [t] : t.split(w.plain ? /[=,{}]/ : /[=,]/)), ...strings(t)];
  // echo and printf only print their arguments, unless something later takes them as names.
  const reused = all.some((w) => w.some((x) => /^(xargs|read|parallel)$/.test(x.s) || /\$\(|`/.test(x.s)));

  for (const queue = [...all]; queue.length;) {
    step();
    const words = queue.shift()!;
    for (const changed of setInside(words)) assign(changed, undefined);
    const filled = words.map((w) => fill(w.live, env, base));
    const at = words.length - unwrap(words).args.length - 1, name = unwrap(words).program ? words[at] : undefined;
    if (name && /\$|`/.test(name.live)) {
      // `$(which git) push` runs what was looked up.
      const found = /^(?:\$\(|`)\s*(?:command -p?v|which|type -[pP]) ([\w.-]+)(?: 2>\/dev\/null)?\s*(?:\)|`)$/.exec(name.live)?.[1];
      const named = found ? [found] : values(filled[at]);
      if (named) {
        // Once with each value. Without quotes, the shell splits a value into words.
        const split = (value: string) => (name.plain ? value.split(/\s+/).filter(Boolean) : [value]).map((s): Word => ({ s, data: false, plain: false, live: literal(s), braced: false, loose: false, glob: false }));
        queue.unshift(...named.map((v) => [...words.slice(0, at), ...split(v), ...words.slice(at + 1)]).filter((w) => w.length));
        continue;
      }
    }
    const { program: first, args, piped } = unwrap(words), program = first.split("/").pop()!;
    // Where input and output go is no argument.
    const skip = words.length - args.length, turns = (i: number) => (args[i]?.plain ? /^(?:\d*|&)(?:<<<|[<>]{1,2})[|&]?(.*)$/s.exec(args[i].s) : null), here = args.findIndex((_, i) => /^\d*<<</.test(turns(i)?.[0] ?? ""));
    const rest = args.map((w, i) => ({ texts: filled[skip + i].map((f) => f.text), open: filled[skip + i].some((f) => f.open), data: w.data, braced: w.braced, loose: w.loose, glob: w.glob, literal: !/[$`]/.test(w.live) && !w.braced && !w.glob })).filter((_, i) => !turns(i) && !(turns(i - 1) && !turns(i - 1)![1]));
    const plain = rest.map((a) => a.texts[0]);
    // Where output goes: `> x`, `>x` and `a>x`.
    const targets = words.flatMap((w, i) => {
      const cut = (t: string) => /^[^>]*>{1,2}[|&]?(.*)$/s.exec(t)?.[1];
      if (!w.plain || cut(w.s) === undefined) return [];
      return (cut(w.s) ? filled[i].map((f) => ({ text: cut(f.text) ?? f.text, open: f.open })) : filled[i + 1] ?? []).filter((f) => !/^&?\d*$/.test(f.text));
    });
    const prints = !reused && /^(echo|printf)$/.test(first);
    const found = (skipped: number) => (prints ? [] : words.flatMap((w, i) => (i === skipped ? [] : filled[i].flatMap((f) => pieces(w, f.text)).flatMap((t) => outsideOf(t, first) ?? []))));
    const sought = searchWord(program, args, piped), places = found(sought < 0 ? -1 : skip + sought);
    // A pattern in quotes into which the shell fills nothing is data, whatever stands in it. -o prints the pattern's own words, which a pipe can hand on.
    const refs = sought >= 0 && !args[sought].plain && !/[$`]/.test(args[sought].live) && !functions.has(program) && !new RegExp(`\\balias\\s+${program}=`).test(text) && !plain.some((a) => /^-[a-zA-Z]*o|^--only-matching$/.test(a)) ? places : found(-1);
    const settings = filled.slice(0, name ? (DECLARES.test(program) ? undefined : at) : undefined).flatMap((f) => { const m = f.map((x) => /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?)=(.*)$/s.exec(x.text)); return m[0] ? [{ name: m[0][1], values: m[0][2] || m[0][3] || f.some((x) => x.open) ? undefined : m.map((x) => x![4]) }] : []; });
    const inside = strayed;
    visit({ program, args: rest, fed: (words as Segment).pipe, step: { base: base ?? c.cwd, plain, piped }, settings, targets: targets.map((t) => t.text), openTargets: targets.filter((t) => t.open).map((t) => t.text), refs, places, strayed, adrift, bodies, prints,
      inputs: args.flatMap((_, i) => { const m = turns(i); return m && /^\d*<(?![<&])/.test(m[0]) ? (m[1] ? [m[1]] : (filled[skip + i + 1] ?? []).map((f) => f.text)) : []; }),
      sub: program === "git" ? plain.find((a, i) => !a.startsWith("-") && !/^(-C|-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source)$/.test(plain[i - 1] ?? "")) ?? "" : undefined,
      from: name && first !== program ? outsideOf(first, first) : undefined, path: first !== program ? first : undefined, root: c.root, changed: c.changed, source: RUNTIMES.has(program) ? sourceOf(program, plain) : undefined, input: here >= 0 ? turns(here)![1] || filled[skip + here + 1]?.[0].text : undefined,
      outside: (word, sure) => outsideOf(word, "", sure) ?? (inside && word && !/^[/~]/.test(word) ? resolve(inside, word) : undefined), known: (n) => env.get(n), earlier });
    earlier.push({ program, plain, targets: targets.map((t) => t.text), base: base ?? c.cwd });

    if (!name || DECLARES.test(program)) for (const s of settings) assign(s.name, s.values);
    const loop = loopAt(words);
    if (loop >= 0) { const each = filled.slice(loop + 3).map(values); assign(words[loop + 1].s, each.every((v) => v) ? each.flatMap((v) => v!) : undefined); }
    if (/^(read|unset|mapfile|readarray|getopts)$/.test(program) || (program === "printf" && plain[0]?.startsWith("-v"))) for (const a of plain) assign(a.replace(/^-v|\[.*$/g, ""), undefined);
    // Also through a name that stands for another one.
    const action = program === "trap" ? plain.find((a) => !/^-/.test(a)) ?? "" : "";
    trapped ||= CHANGES_LATER.test(action) || action.split(/[\s;&|]+/).some((w) => functions.has(w));
    // A function may hold the `eval` that is written where it is defined.
    if (trapped || RUNS_HERE.test(first) || (opaque && functions.has(first)) || first === "let" || (DECLARES.test(program) && plain.some((a) => /^-[a-zA-Z]*n/.test(a)))) for (const known of set) env.set(known, undefined);
    if (program === "cd" || program === "pushd") {
      const to = rest.find((a) => a.texts[0] === "-" || !a.texts[0].startsWith("-")), word = to?.texts[0] ?? "";
      const into: string | undefined = !to ? homedir() : word === "-" ? before : !to.open && to.texts.length === 1 ? resolve(base ?? c.cwd, word.replace(/^~(?=\/|$)/, homedir())) : undefined;
      const full = /^[/~]/.test(word), left = into && outsideOf(into, "", true);
      if (left) strayed = left; else if (full && into && existsSync(into)) strayed = undefined;
      if (!into || !(adrift && !full)) [before, base, adrift] = [base, into, into ? undefined : word];
      env.set("OLDPWD", before === undefined ? undefined : [before]);
    } else if (program === "popd") [base, adrift] = [c.cwd, undefined];
  }
  return state.torn;
}
