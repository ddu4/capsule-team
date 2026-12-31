// Whether a trigger's command only reads, so that it may run without the user's yes. Strict: all of it has to be understood, every program has to be
// on the list here, and each flag of one that can write or send has to be known to read. Whatever is not named waits.

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isStream, real, within as inside } from "./scope.ts";

/** `runs`: it starts something whose work the command line does not show. */
export type Waits = { why: string; runs: boolean };
type Word = { text: string; /** How much of the text stands bare in front of the first quote or `$`: only that can set a variable. */ plain: number; /** The shell fills part of it in. */ open: boolean; /** … outside quotes, so it can become several words. */ split: boolean; /** The shell may write it out as other words. */ pattern: boolean; quoted: boolean };

const runs = (why: string): never => { throw { why, runs: true } satisfies Waits; };
const writes = (program: string, what: string): never => { throw { why: `it runs ${program} with ${what.length > 40 ? `${what.slice(0, 39)}…` : what}, which Capsule does not know to only read`, runs: false } satisfies Waits; };
const unread = (what: string): never => runs(`it uses ${what}, which Capsule cannot read`);

/**
 * `env`: what the command will run with. `lock`: where it runs, asked for a turn that may not change things; only then
 * `which`, `pwd`, `rg`, `find`, `sed -n`, a few git commands and `cd <folder of the workspace> &&` in front count too, and git and gh only
 * in the repository of `lock.root`. A trigger's command does not get these.
 */
export function onlyReads(command: string, env: NodeJS.ProcessEnv, lock?: { cwd: string; root: string }): Waits | undefined {
  if (lock) {
    const moved = /^[ \t]*cd[ \t]+(?:'([^']+)'|"([^"$`\\]+)"|([\w./@+,][\w./@+,-]*))[ \t]*&&(?=\s*\S)/.exec(command);
    if (moved) {
      const cwd = within(lock, moved[1] ?? moved[2] ?? moved[3], env);
      if (!cwd) return { why: "it moves to a folder that is not in the workspace", runs: false };
      command = command.slice(moved[0].length);
      lock = { ...lock, cwd };
    }
  }
  const forms: Forms = lock ? {
    ...FORMS,
    git: (args) => git(args, lock!, env),
    gh: (args) => { own(lock!, env); FORMS.gh(args); },
    which: (args) => { flags("which", args, { bare: "-a -s" }); },
    pwd: (args) => { const other = args.find((a) => a !== "-P" && a !== "-L"); if (other !== undefined) writes("pwd", other); },
    rg: (args) => {
      // A configuration file can add --pre, which starts a program.
      if (env.RIPGREP_CONFIG_PATH) runs("it runs rg with a configuration file");
      flags("rg", args, RG);
    },
    find,
    sed,
  } : FORMS;
  if (process.platform === "win32") return { why: "Capsule cannot read commands of the Windows shell", runs: true };
  const set = new Set<string>(), used: string[] = [], refused: Waits[] = [];
  let at = 0;
  /** Reading goes on after a refusal: a script further on must still show in `runs`. */
  const note = (check: () => void) => {
    try { check(); } catch (e) {
      if (typeof (e as Waits).why !== "string") throw e;
      refused.push(e as Waits);
    }
  };

  /** After a `$`. True if the shell fills something in. */
  function expansion(depth: number): boolean {
    const c = command[at];
    // bash reads $[…] as arithmetic, which runs what a variable in it holds.
    if (c === "[") unread("$[…]");
    if (c === "(") {
      if (command[at + 1] === "(") unread("$((…))");
      at++;
      list(depth + 1, true);
      return true;
    }
    const found = /^(?:\{#?(\w+|[?#])\}|([A-Za-z_]\w*|[?#]))/.exec(command.slice(at));
    if (!found) return /[{\d@*!$-]/.test(c ?? "") ? unread("a variable of the shell's own") : false;
    at += found[0].length;
    used.push(found[1] ?? found[2]);
    return true;
  }

  function word(depth: number): Word {
    const w: Word = { text: "", plain: Infinity, open: false, split: false, pattern: false, quoted: false };
    while (at < command.length && !/[ \t\n;&|()<>]/.test(command[at])) {
      const c = command[at++];
      if (/["'$]/.test(c) || (c === "\\" && command[at] !== "\n")) w.plain = Math.min(w.plain, w.text.length);
      if (c === "'") {
        const end = command.indexOf("'", at);
        if (end < 0) unread("a quote without an end");
        w.text += command.slice(at, end);
        w.quoted = true;
        at = end + 1;
      } else if (c === '"') {
        w.quoted = true;
        for (;;) {
          const d = command[at++];
          if (d === undefined) unread("a quote without an end");
          if (d === '"') break;
          if (d === "`") unread("a backquote");
          if (d === "\\" && /[$`"\\\n]/.test(command[at] ?? "")) { const e = command[at++]; if (e !== "\n") w.text += e; }
          else if (d === "$" && expansion(depth)) w.open = true;
          else w.text += d;
        }
      } else if (c === "\\") {
        const e = command[at++] ?? "";
        if (e !== "\n") { w.text += e; w.quoted = true; }
      } else if (c === "`") unread("a backquote");
      else if (c === "$") {
        if (/["']/.test(command[at] ?? "")) unread("$'…'");
        if (expansion(depth)) w.open = w.split = true;
        else w.text += c;
      } else {
        if (/[*?[{]/.test(c)) w.pattern = true;
        w.text += c;
      }
    }
    return w;
  }

  /** Commands up to the end, or to the `)` of a substitution. */
  function list(depth: number, inside: boolean) {
    if (depth > 8) unread("substitutions this deep");
    let words: Word[] = [];
    const end = () => { const of = words; words = []; note(() => one(of, set, forms)); };
    while (at < command.length) {
      const c = command[at], next = command[at + 1];
      if (c === " " || c === "\t") at++;
      else if (c === "\\" && next === "\n") at += 2;
      else if (c === "#") {
        // bash 3.2 counts the quotes in such a comment and so ends the substitution elsewhere.
        if (inside) unread("a comment inside $( )");
        while (at < command.length && command[at] !== "\n") at++;
      }
      else if (c === "\n" || c === ";") { end(); at++; }
      else if (c === "&") { if (next !== "&") unread("& to run something beside"); end(); at += 2; }
      else if (c === "|") { if (next === "&") unread("|&"); end(); at += next === "|" ? 2 : 1; }
      else if (c === "(") unread("( )");
      else if (c === ")") { if (!inside) unread("( )"); at++; end(); return; }
      else if (c === "<" || c === ">") redirect(depth);
      else {
        const w = word(depth);
        // A number in front of < or > says which output it is.
        if (!(/^\d$/.test(w.text) && !w.quoted && /[<>]/.test(command[at] ?? ""))) words.push(w);
      }
    }
    if (inside) unread("$( without its end");
    end();
  }

  function redirect(depth: number) {
    const found = /^(>>|>&|>|<)(?![<>&|(])[ \t]*/.exec(command.slice(at)) ?? unread("this kind of redirection");
    at += found[0].length;
    const to = word(depth), op = found[1];
    if (to.open || to.pattern || !to.text) unread("a redirection to a place that only the shell knows");
    note(() => {
      if (op === ">&") { if (!/^[\d-]$/.test(to.text)) writes("a redirection", `>&${to.text}`); }
      else if (op !== "<") { if (!isStream(to.text)) writes("a redirection", `${op} ${to.text}`); }
      // bash opens a connection for /dev/tcp/….
      else if (to.text.startsWith("/dev/") && !isStream(to.text)) writes("a redirection", `< ${to.text}`);
    });
  }

  note(() => {
    // The shell takes these two characters out before it reads, so `$\⏎(` starts a substitution.
    if (/[^ \t]\\\n/.test(command)) unread("a line break with \\ and no blank in front of it");
    list(0, false);
    // A variable of the environment may hold a login, also one the command sets for one program only or in a branch it does not take.
    const other = used.find((n) => /^\w/.test(n) && (!set.has(n) || Object.hasOwn(env, n)));
    if (other !== undefined && !refused.length) throw { why: `it reads $${other}, which the command may not set itself`, runs: false } satisfies Waits;
  });
  return refused[0] && { why: refused[0].why, runs: refused.some((r) => r.runs) };
}

/** One command with its arguments, past the shell's own words and the variables it sets. */
function one(words: Word[], set: Set<string>, forms: Forms) {
  let i = 0;
  while (i < words.length && !words[i].quoted && !words[i].open && /^(if|then|elif|else|!)$/.test(words[i].text)) i++;
  // `'a=/x'` is no assignment: the shell runs the file x in the folder a=.
  for (let name; i < words.length && (name = /^([A-Za-z_]\w*)=/.exec(words[i].text)?.[1]) && name.length < words[i].plain; i++) {
    // Names in capitals, and these, change how programs run: PATH can put a script in a program's place.
    if (!/^[a-z_][a-z0-9_]*$/.test(name) || /_proxy$/.test(name)) runs(`it runs the shell with ${name}= set, which can change what runs`);
    set.add(name);
  }
  const [first, ...args] = words.slice(i);
  if (!first) return;
  const program = first.text;
  // `fi$x` is no `fi`: with /x in x it runs the file fi/x.
  if (program === "fi" && !first.quoted && !first.open && !args.length) return;
  if (first.open) runs("it runs a program that only the shell knows");
  if ((first.pattern && program !== "[") || program.includes("/")) runs(`it runs ${program}`);
  if (/^(echo|true|false|exit|cat|head|tail|wc|cut|tr|grep|ls)$/.test(program)) return;
  if (program === "jq") return jq(args);
  if (program === "printf") {
    // Only a `--` that stands there as such ends the options: `$x--` can become `-v PATH --`.
    const marked = args[0]?.text === "--" && !args[0].open && !args[0].pattern, format = args[marked ? 1 : 0];
    // -v sets a variable, and so does %n, also as %ln: with PATH as that variable a file of the workspace takes a program's place.
    if (format && (format.open || format.pattern || (!marked && format.text.startsWith("-")) || format.text.replace(PRINTS, "").includes("%"))) writes("printf", format.open ? "a format that is filled in" : format.text);
    return;
  }
  if (program === "test") return condition(args);
  if (program === "[") {
    const last = args.at(-1);
    if (last?.text !== "]" || last.open) writes("[", "no ] of its own at the end");
    return condition(args.slice(0, -1));
  }
  if (!Object.hasOwn(forms, program)) runs(`it runs ${program}, which is not on Capsule's list of programs that only read`);
  if (args.some((a) => a.open || a.pattern)) writes(program, "a part that only the shell fills in");
  forms[program](args.map((a) => a.text));
}

type Forms = Record<string, (args: string[]) => void>;

/** The folder that `to` names from `lock.cwd`, if it is one of the workspace. */
function within(lock: { cwd: string; root: string }, to: string, env: NodeJS.ProcessEnv): string | undefined {
  // With CDPATH set, a bare name can lead somewhere else.
  if (to.startsWith("-") || (env.CDPATH && !/^(\/|\.\.?(\/|$))/.test(to))) return;
  const path = resolve(lock.cwd, to), is = real(path);
  // A `..` behind a link leads elsewhere when links are followed first.
  if (physical(lock.cwd, to) !== physical(lock.cwd, path)) return;
  return statSync(is, { throwIfNoEntry: false })?.isDirectory() && inside(is, real(lock.root)) ? path : undefined;
}

/** `to` from the folder `from`, each link followed before what comes after it. Node's other ways drop `..` from the text first. */
function physical(from: string, to: string): string | undefined {
  try { return realpathSync.native(isAbsolute(to) ? to : `${from}/${to}`); } catch { return; }
}

/** The flags of each git command of the lock that neither write a file nor start a program. `valued` take the next word. */
const HISTORY = /^(-p|-u|-s|-w|-b|-i|-M\d*%?|-\d+|-n\d+|-U\d+|--(patch|no-patch|shortstat|numstat|name-only|name-status|oneline|graph|all|branches|tags|remotes|no-decorate|abbrev-commit|no-abbrev-commit|no-merges|merges|first-parent|follow|reverse|cached|staged|no-color|summary|raw|full-history|no-renames|ignore-all-space|ignore-space-change|check|exit-code|no-ext-diff|no-textconv|relative-date|date-order|topo-order|left-right|cherry-pick|merge-base|regexp-ignore-case)|--(stat|unified|abbrev|color|word-diff|decorate|diff-filter|date|since|until|after|before|author|grep|max-count|skip|format|pretty)=.*|--(stat|color|word-diff|decorate|abbrev))$/;
const LOG_VALUED = /^(-n|-S|-G|--since|--until|--after|--before|--author|--grep|--max-count|--skip|--date)$/;
const GIT: Record<string, { flag: RegExp; valued?: RegExp; operands?: false }> = {
  status: { flag: /^(-[sbvz]+|-u(no|normal|all)?|--(short|branch|long|verbose|show-stash|no-renames|renames|ahead-behind|no-ahead-behind|no-column|porcelain|ignored|untracked-files|find-renames)|--(porcelain|ignored|untracked-files|find-renames)=[\w%]+)$/ },
  log: { flag: HISTORY, valued: LOG_VALUED },
  show: { flag: HISTORY, valued: LOG_VALUED },
  diff: { flag: HISTORY, valued: LOG_VALUED },
  blame: { flag: /^(-[wsepMC]|-L.+|--(porcelain|line-porcelain|date=.*))$/, valued: /^-L$/ },
  "ls-files": { flag: /^(-[cmodsziv]|--(cached|modified|others|deleted|stage|exclude-standard|ignored|full-name|error-unmatch))$/ },
  "rev-parse": { flag: /^--(abbrev-ref|short(=\d+)?|show-toplevel|show-prefix|git-dir|verify|symbolic-full-name|is-inside-work-tree)$/ },
  // A name makes a branch.
  branch: { flag: /^(-a|-r|-v|-vv|--(all|remotes|verbose|list|show-current|no-color))$/, operands: false },
};

function git(args: string[], lock: { cwd: string; root: string }, env: NodeJS.ProcessEnv) {
  let i = 0;
  // In front of the command, -c sets settings that name programs, and --git-dir names another repository.
  for (; args[i]?.startsWith("-"); i++) {
    if (args[i] === "-C") {
      // git follows a link before a `..` after it, which the shell's cd does not.
      const to = args[++i], cwd = to === undefined || to.split("/").includes("..") ? undefined : within(lock, to, { ...env, CDPATH: undefined });
      if (!cwd) writes("git -C", "a folder that is not in the workspace");
      lock = { ...lock, cwd: cwd! };
    } else if (!/^(--no-pager|--no-optional-locks)$/.test(args[i])) writes("git", args[i]);
  }
  const command = args[i] ?? "";
  if (!Object.hasOwn(GIT, command)) writes("git", command || "nothing");
  const { flag, valued, operands } = GIT[command];
  for (let j = i + 1; j < args.length; j++) {
    const a = args[j];
    if (a === "--" && operands !== false) break;
    // A value that looks like a flag is refused: git could read it as one.
    if (valued?.test(a) && !args[j + 1]?.startsWith("-")) j++;
    else if (a.startsWith("-") ? !flag.test(a) : operands === false) writes(`git ${command}`, a);
    // %G checks a signature, which starts gpg.
    if (/%[-+ ]?G/.test(a)) writes(`git ${command}`, a);
  }
  own(lock, env);
}

/** git takes settings that name programs from the repository it works in, also a bare one that came as files of the project. So only the member's own. */
function own(lock: { cwd: string; root: string }, env: NodeJS.ProcessEnv) {
  const moved = Object.keys(env).some((k) => /^GIT_(DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY)$/.test(k));
  const mine = moved ? undefined : repository(lock.root);
  if (!mine || repository(lock.cwd) !== mine) throw { why: "it runs git in another repository than the member's own, or Capsule cannot tell which", runs: false } satisfies Waits;
}

/** The repository git works on from `from`, looked for as git does it. Undefined when there is none or it cannot be told. */
function repository(from: string): string | undefined {
  const has = (path: string) => !!statSync(path, { throwIfNoEntry: false });
  // git takes these two also as a link that leads nowhere.
  const named = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
  // Less than git asks for, so that no folder that git takes is passed over.
  const gitFolder = (d: string) => named(join(d, "HEAD")) && (has(join(d, "objects")) || named(join(d, "commondir")));
  try {
    for (let at = real(from); ; at = dirname(at)) {
      const dot = join(at, ".git"), is = statSync(dot, { throwIfNoEntry: false });
      if (is?.isFile()) {
        const to = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(dot, "utf8"))?.[1], target = to ? physical(at, to) : undefined;
        // Only where both readings of the path give the same folder.
        return target && target === physical(at, resolve(at, to!)) && gitFolder(target) ? real(target) : undefined;
      }
      if (is && gitFolder(dot)) return real(dot);
      if (gitFolder(at)) return at;
      if (at === dirname(at)) return;
    }
  } catch { return; }
}

const RG: Flags = {
  // Left out: --pre and -z, which start programs.
  bare: "-n -N -i -s -S -w -x -v -l -c -o -F -P -U -a -q -H -I -u -L -. --line-number --no-line-number --ignore-case --case-sensitive --smart-case --word-regexp --line-regexp --invert-match --files-with-matches --files-without-match --count --count-matches --only-matching --fixed-strings --pcre2 --multiline --text --quiet --with-filename --no-filename --unrestricted --follow --hidden --no-ignore --files --no-heading --heading --column --no-column --no-messages --json --vimgrep --trim --stats --no-config",
  valued: "-e -f -g -t -T -A -B -C -m -M -d -E -j -r --regexp --file --glob --iglob --type --type-not --after-context --before-context --context --max-count --max-columns --max-depth --max-filesize --encoding --replace --threads --color --sort --sortr",
};

/** Without -exec, -ok, -delete, -fprint, -fls and whatever else is not named. */
function find(args: string[]) {
  let i = 0;
  while (/^-[HLPEXdsx]+$/.test(args[i] ?? "")) i++;
  for (; i < args.length; i++) {
    const a = args[i];
    if (/^-(name|iname|path|ipath|wholename|regex|iregex|type|size|mtime|mmin|ctime|cmin|atime|amin|newer|maxdepth|mindepth|perm|user|group|printf)$/.test(a)) {
      if (args[++i] === undefined) writes("find", `${a} without a value`);
    } else if (a.startsWith("-") && !/^-(print|print0|prune|empty|not|a|o|and|or|ls|quit|follow|depth|xdev|mount|nouser|nogroup|readable)$/.test(a)) writes("find", a);
  }
}

/** Only to print lines: `sed -n` with addresses and p. A script can hold w and e, which write and run. */
function sed(args: string[]) {
  const [n, script, ...files] = args, one = String.raw`(\d+|\$|\/[^\/\\\n]*\/)`;
  if (n !== "-n" || !new RegExp(`^${one}(,${one})?p(;${one}(,${one})?p)*$`).test(script ?? "")) writes("sed", args.join(" ") || "nothing");
  // GNU sed also takes a flag, such as -i, after the file names.
  const flag = files.find((f) => f.startsWith("-"));
  if (flag) writes("sed", flag);
}

/** `test -v a[$(…)]` runs what is in the brackets, so a value from outside must not be able to become -v. */
function condition(args: Word[]) {
  const odd = args.find((a) => a.split || a.pattern || (!a.open && /^(-[vRao]|\()$/.test(a.text)));
  let from = 0;
  while (args[from] && !args[from].open && args[from].text === "!") from++;
  const rest = args.slice(from);
  // With a part filled in, only the forms in which that part cannot be taken for an operator.
  const safe = !rest.some((a) => a.open) || rest.length === 1 || (rest.length === 2 && !rest[0].open)
    || (rest.length === 3 && !rest[1].open && /^(=|==|!=|-eq|-ne|-lt|-le|-gt|-ge)$/.test(rest[1].text));
  if (odd || !safe) writes("test", odd && !odd.split ? odd.text : "a variable without quotes, or in front of it");
}

/** A jq filter with its strings emptied: what stands in `\( )` is code and stays. As it is where that cannot be told. */
function withoutStrings(text: string): string {
  let out = "";
  /** For each `\(` of a string that is open, the parentheses open inside it. */
  const inner: number[] = [];
  let string = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (string) {
      if (ch === "\\") { if (text[++i] === "(") { inner.push(0); string = false; out += " "; } }
      else if (ch === '"') { string = false; out += ch; }
    } else if (ch === "#") {
      const line = /^[^\n]*/.exec(text.slice(i))![0];
      // A quote in a comment, or a comment that goes on in the next line, which versions of jq read differently.
      if (/"|\\$/.test(line)) return text;
      i += line.length - 1;
    } else {
      out += ch;
      if (ch === '"') string = true;
      else if (inner.length && ch === "(") inner[inner.length - 1]++;
      else if (inner.length && ch === ")" && !inner[inner.length - 1]--) { inner.pop(); string = true; }
    }
  }
  return string || inner.length ? text : out;
}

/** jq, also as the --jq of gh, can print the environment, which holds logins, and load code from a file. A field such as .env is neither. */
function filter(program: string, text: string) {
  const named = /(?<!(?<!\.)\.)\b(env|ENV|import|include)\b/.exec(withoutStrings(text))?.[1];
  if (!named) return;
  const code = named.length > 3;
  throw { why: `it runs ${program} with a filter that names ${named}, ${code ? "which can load code from a file" : "and the environment holds logins"}`, runs: code } satisfies Waits;
}

/** The filter and every other argument stand in the command; only the value of --arg and the like may be filled in, as one word. */
function jq(args: Word[]) {
  let program: string | undefined, flagsOver = false;
  const literal = (w: Word) => { if (w.open || w.pattern) writes("jq", "a part that only the shell fills in"); return w.text; };
  for (let i = 0; i < args.length; i++) {
    const a = literal(args[i]);
    if (!flagsOver && a === "--") flagsOver = true;
    else if (!flagsOver && a.length > 1 && a.startsWith("-")) {
      const values = /^--(arg|argjson|rawfile|slurpfile)$/.test(a) ? 2 : a === "--indent" ? 1 : 0;
      if (/^(-[a-zA-Z]*[fL]|--(from-file|library-path|run-tests))/.test(a)) runs(`it runs jq with ${a}, which takes code from a file`);
      if (!values && !/^(-[rjcnseSCMaR]+|--(raw-output0?|join-output|compact-output|null-input|slurp|exit-status|sort-keys|color-output|monochrome-output|ascii-output|raw-input|tab|seq|stream|stream-errors|unbuffered|args|jsonargs))$/.test(a)) writes("jq", a);
      if (args.slice(i + 1, i + 1 + values).some((v) => v.split || v.pattern)) writes("jq", "a part that only the shell fills in");
      i += values;
    } else if (program === undefined) filter("jq", (program = a));
  }
}

/** The conversions of printf that only print. Any other % waits. */
const PRINTS = /%(?:%|[-+ #0']*(?:\*|\d+)?(?:\.(?:\*|\d*))?(?:hh|h|ll|l|L|j|z|t)?[diouxXeEfFgGcsb])/g;

type Flags = { bare?: string; valued?: string; value?: (flag: string, value: string) => boolean; /** Flags end at the first operand, as in the uniq and date of a Mac. */ ordered?: boolean };
/** The arguments that are no flags. Stops at any flag that is not named. */
function flags(program: string, args: string[], { bare = "", valued = "", value = () => true, ordered = false }: Flags): string[] {
  const has = (list: string, flag: string) => list.split(" ").includes(flag);
  const operands: string[] = [];
  const give = (flag: string, v: string | undefined) => { if (v === undefined || !value(flag, v)) writes(program, `${flag} ${v ?? ""}`.trim()); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--" || (ordered && (a === "-" || !a.startsWith("-")))) { operands.push(...args.slice(a === "--" ? i + 1 : i)); break; }
    if (a === "-" || !a.startsWith("-")) operands.push(a);
    else if (a.startsWith("--")) {
      const eq = a.indexOf("="), flag = eq < 0 ? a : a.slice(0, eq);
      if (has(bare, flag) && (eq < 0 || /^=(true|false)$/.test(a.slice(eq)))) continue;
      if (has(valued, flag)) give(flag, eq < 0 ? args[++i] : a.slice(eq + 1));
      else writes(program, a);
    } else {
      // Several short flags in one word; a value may be stuck to the last.
      for (let j = 1; j < a.length; j++) {
        const flag = `-${a[j]}`;
        if (has(valued, flag)) { give(flag, a.slice(j + 1) || args[++i]); break; }
        if (!has(bare, flag)) writes(program, a);
      }
    }
  }
  return operands;
}

const AZ_COMMANDS = ["graph query", "monitor activity-log list", "monitor metrics list", "monitor metrics alert list", "monitor log-analytics query", "monitor app-insights query", "resource list", "group list", "account show"];
const AZ: Flags = {
  // az, unlike the others, takes a word with - in front for a flag of its own, not for the value of the flag before.
  value: (_, v) => !v.startsWith("-"),
  bare: "--only-show-errors",
  valued: "-q -o -g -n -w --graph-query --analytics-query --subscriptions --subscription --first --skip --query --output --resource-group --name --resource --resource-type --namespace --metric --metrics --interval --offset --start-time --end-time --timespan --aggregation --filter --workspace --app --apps --max-events --status --caller",
};
const HEADERS = /^(accept|accept-encoding|accept-language|cache-control|content-type|if-modified-since|if-none-match|user-agent|x-github-api-version)\s*:/i;
const CURL: Flags = {
  bare: "-s -S -f -L -I -i -v -g -4 -6 --silent --show-error --fail --fail-with-body --location --head --include --verbose --globoff --compressed --no-progress-meter --retry-all-errors --retry-connrefused --http1.1 --http2",
  valued: "-m -o -w -X -H -A -r --max-time --connect-timeout --retry --retry-delay --retry-max-time --max-redirs --output --write-out --request --header --user-agent --url --range",
  value: (flag, v) =>
    flag === "-o" || flag === "--output" ? isStream(v)
    : flag === "-X" || flag === "--request" ? v === "GET"
    // @ reads a file and sends it; %output writes one.
    : flag === "-w" || flag === "--write-out" ? !v.startsWith("@") && !v.includes("%output")
    // curl sends a line break as it is, which starts a header of its own. A header not named here can change the request, as X-HTTP-Method does.
    : flag === "-H" || flag === "--header" ? HEADERS.test(v) && !/[\r\n]/.test(v)
    : flag === "-A" || flag === "--user-agent" || flag === "-r" || flag === "--range" ? !/[\r\n]/.test(v)
    : flag === "--url" ? /^https?:\/\//i.test(v) : true,
};

/** What shows the output, taken by each gh command below. */
const GH_SHOWN = "-q --jq --json -t --template -R --repo";
const GH_SEARCH: [string, string] = [
  "--archived --draft --include-prs --locked --merge --merged --no-assignee --no-label --no-milestone --no-project",
  "--app --assignee --author --author-date --author-email --author-name -B --base --checks --closed --commenter --comments --committer --committer-date --committer-email --committer-name --created --extension --filename --followers --forks --good-first-issues --hash -H --head --help-wanted-issues --include-forks --interactions --involves --label --language --license -L --limit --match --mentions --merged-at --milestone --number-topics --order --owner --parent --project --reactions --review --review-requested --reviewed-by --size --sort --stars --state --team-mentions --topic --tree --updated --visibility",
];
/** The flags of each gh command that only reads: those without a value, then those with one. None opens a browser or watches. */
const GH: Record<string, [bare: string, valued: string]> = {
  "issue list": ["", "--app -a --assignee -A --author -l --label -L --limit --mention -m --milestone -S --search -s --state --type"],
  "issue view": ["-c --comments", ""],
  "pr list": ["-d --draft", "--app -a --assignee -A --author -B --base -H --head -l --label -L --limit -S --search -s --state"],
  "pr view": ["-c --comments", ""],
  "pr checks": ["--required", ""],
  // Here -w is --workflow, not --web.
  "run list": ["-a --all", "-b --branch -c --commit --created -e --event -L --limit -s --status -u --user -w --workflow"],
  "run view": ["--exit-status --log --log-failed -v --verbose", "-a --attempt -j --job"],
  "release list": ["--exclude-drafts --exclude-pre-releases", "-L --limit -O --order"],
  "search code": GH_SEARCH, "search commits": GH_SEARCH, "search issues": GH_SEARCH, "search prs": GH_SEARCH, "search repos": GH_SEARCH,
};

/** What kubectl get may name. Not secrets, and not a name such as `all` or a custom one that may stand for more than it says. */
const KINDS = /^(pods?|po|deployments?|deploy|replicasets?|rs|statefulsets?|sts|daemonsets?|ds|services?|svc|ingress(es)?|ing|jobs?|cronjobs?|cj|nodes?|no|namespaces?|ns|events?|ev|endpoints|ep|persistentvolumeclaims?|pvc|persistentvolumes?|pv|horizontalpodautoscalers?|hpa|poddisruptionbudgets?|pdb)$/;

const FORMS: Record<string, (args: string[]) => void> = {
  curl: (args) => { const bad = flags("curl", args, CURL).find((a) => !/^https?:\/\//i.test(a)); if (bad !== undefined) writes("curl", `an address without http (${bad})`); },
  sort: (args) => {
    // After `--` come file names, unless an option takes the `--` as its value.
    const end = args.findIndex((a, i) => a === "--" && !/^(-[a-zA-Z]*[koStT]|--(output|key|field-separator|buffer-size|temporary-directory))$/.test(args[i - 1] ?? ""));
    // --co is enough for GNU sort to mean --compress-program.
    const other = args.slice(0, end < 0 ? args.length : end).find((a) => a.startsWith("--co"));
    if (other) runs(`it runs sort with ${other}`);
    flags("sort", args, { bare: "-b -c -C -d -f -g -h -i -m -M -n -r -R -s -u -V -z --ignore-leading-blanks --ignore-case --numeric-sort --human-numeric-sort --reverse --unique --version-sort --stable", valued: "-k -t --key --field-separator" });
  },
  // A second name is the file that uniq writes, also one that looks like a flag.
  uniq: (args) => { if (flags("uniq", args, { bare: "-c -d -u -i --count --repeated --unique --ignore-case", valued: "-f -s -w", ordered: true }).length > 1) writes("uniq", "a file to write"); },
  // Anything but a format can set the clock.
  date: (args) => { const bad = flags("date", args.filter((a) => !/^(-I|--iso-8601=?)[a-z]*$/.test(a)), { bare: "-u -R --utc --universal --rfc-email", valued: "-d -r -v --date", ordered: true }).find((a) => !a.startsWith("+")); if (bad !== undefined) writes("date", bad); },
  // --libxo is left out: it loads a library to shape the output.
  df: (args) => { flags("df", args, { bare: "-a -b -c -g -h -H -i -I -k -l -m -n -P -Y --human-readable --inodes --local --total", valued: "-t -T" }); },
  docker: ([verb, ...args]) => {
    // In front of ps, -H, --context and --config name another server or settings.
    if (verb !== "ps") writes("docker", verb ?? "nothing");
    const [name] = flags("docker ps", args, { bare: "-a --all -l --latest --no-trunc -q --quiet -s --size", valued: "-f --filter --format -n --last" });
    if (name !== undefined) writes("docker ps", name);
  },
  // Without --context, --kubeconfig, --server, --raw, -f, -k, -w and --watch, and with no template from a file.
  kubectl: (args) => {
    const [verb, ...names] = flags("kubectl", args, {
      bare: "-A --all-namespaces --ignore-not-found --no-headers --show-kind --show-labels --show-managed-fields",
      valued: "-n --namespace -o --output -l --selector --field-selector --sort-by -L --label-columns --chunk-size --request-timeout",
      value: (flag, v) => (flag === "-o" || flag === "--output" ? /^=?(json|yaml|wide|name|(jsonpath|jsonpath-as-json|go-template|custom-columns)=[\s\S]*)$/.test(v) : true),
    });
    if (verb !== "get" || !names.length) writes("kubectl", [verb, ...names].join(" ") || "nothing");
    // Either types and then names, or type/name each.
    const kinds = names.some((n) => n.includes("/")) ? names.map((n) => (n.includes("/") ? n.split("/")[0] : "")) : names[0].split(",");
    const other = kinds.findIndex((k) => !KINDS.test(k));
    if (other >= 0) writes("kubectl get", kinds[other] || "a name beside type/name");
  },
  gh: (args) => {
    if (args[0] === "api") {
      const operands = flags("gh api", args.slice(1), {
        bare: "-i --include --paginate --slurp --silent", valued: "-q --jq -t --template -H --header -X --method --cache",
        value: (flag, v) => {
          if (flag === "-q" || flag === "--jq") filter("gh api", v);
          return flag === "-X" || flag === "--method" ? v === "GET" : flag === "-H" || flag === "--header" ? /^(accept|x-github-api-version)\s*:/i.test(v) && !/[\r\n]/.test(v) : true;
        },
      });
      if (operands.length !== 1 || operands[0].includes("://")) writes("gh api", operands.join(" ") || "no address");
      return;
    }
    const [group, verb, ...rest] = args, command = `${group} ${verb}`;
    if (!Object.hasOwn(GH, command)) writes("gh", [group, verb].filter(Boolean).join(" ") || "nothing");
    const [bare, valued] = GH[command];
    // gh asks the host that -R or an address names, and sends it the login it has for hosts other than github.com. A search has no such host.
    const search = group === "search";
    const operands = flags(`gh ${command}`, rest, { bare, valued: `${valued} ${GH_SHOWN}`, value: (flag, v) => {
      if (flag === "-q" || flag === "--jq") filter(`gh ${command}`, v);
      return search || (flag !== "-R" && flag !== "--repo") || /^=?((https:\/\/)?github\.com\/)?[\w.-]+\/[\w.-]+$/.test(v);
    } });
    const elsewhere = !search && operands.find((a) => a.includes("://") && !a.startsWith("https://github.com/"));
    if (elsewhere) writes(`gh ${command}`, elsewhere);
  },
  az: (args) => {
    const at = args.findIndex((a) => a.startsWith("-")), named = args.slice(0, at < 0 ? args.length : at).join(" ");
    const command = AZ_COMMANDS.find((c) => named === c) ?? writes("az", named || "nothing");
    // @ makes az read a value from a file.
    const file = args.find((a) => /^(-\w)?@|=@/.test(a));
    if (file) writes(`az ${command}`, file);
    // A flag such as --subscriptions takes several values; they are operands here.
    flags(`az ${command}`, args.slice(command.split(" ").length), AZ);
  },
};
