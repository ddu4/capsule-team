// Parses by an argument tree (kn-argspec.ts) with the rules and messages of Python's argparse, which tools that call these
// commands expect:
// long-option prefixes (allow_abbrev), `--opt=value`, append/store_true/int/choices, required options, a required
// subcommand, `-h`, and `usage: … / <prog>: error: …` with exit 2. Usage and help text are laid out for 80 columns.

const TOOL_CALL = /(?<![\w./-])(team|kn)\.py\b/g; // messages name the tool without its Python suffix

export interface ActionSpec {
  kind: "store" | "append" | "store_true" | "store_false" | "help" | "store_const" | "append_const" | "count" | "parsers";
  options: string[];
  dest: string;
  required: boolean;
  nargs?: number | string | null;
  choices?: string[];
  type?: "int";
  const?: unknown;
  default?: unknown;
  metavar?: string | null;
}

export interface ParserSpec {
  prog: string;
  usage: string;
  help: string;
  actions: ActionSpec[];
  parsers?: Record<string, ParserSpec>;
}

export type Namespace = Record<string, unknown>;

/** argparse's exit: help (code 0, stdout) or a usage error (code 2, stderr). */
export class ArgparseExit extends Error {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  constructor(code: number, stdout: string, stderr: string) {
    super(stderr || stdout);
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

const pyStr = (s: string) => {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  return q + s.replace(/\\/g, "\\\\").replace(q === "'" ? /'/g : /"/g, `\\${q}`).replace(/\n/g, "\\n").replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t") + q;
};

/** argparse `parser.error(msg)`: the usage line and `<prog>: error: <msg>`, exit 2. */
export function fail(p: ParserSpec, msg: string): never {
  throw new ArgparseExit(2, "", `${p.usage}${p.prog}: error: ${msg}\n`.replace(TOOL_CALL, "$1"));
}

const actionName = (a: ActionSpec) => a.options.length ? a.options.join("/") : a.metavar ?? a.dest;
const NEG_NUMBER = /^-\d+$|^-\d*\.\d+$/;

interface Opt {
  action: ActionSpec | null;
  option: string;
  sep: string | null;
  explicit: string | null;
}

/** argparse `_parse_optional`: an option tuple, or null when the string is a positional. */
function classify(p: ParserSpec, arg: string): Opt | null {
  if (!arg || arg[0] !== "-") return null;
  const byOpt = (o: string) => p.actions.find((a) => a.options.includes(o)) ?? null;
  const exact = byOpt(arg);
  if (exact) return { action: exact, option: arg, sep: null, explicit: null };
  if (arg.length === 1) return null;
  const eq = arg.indexOf("=");
  if (eq >= 0 && byOpt(arg.slice(0, eq))) {
    return { action: byOpt(arg.slice(0, eq)), option: arg.slice(0, eq), sep: "=", explicit: arg.slice(eq + 1) };
  }
  const tuples: Opt[] = [];
  if (arg.startsWith("--")) {
    const [pre, sep, explicit] = eq >= 0 ? [arg.slice(0, eq), "=", arg.slice(eq + 1)] : [arg, null, null];
    for (const a of p.actions) for (const o of a.options) if (o.startsWith(pre)) tuples.push({ action: a, option: o, sep, explicit });
  } else {
    const short = arg.slice(0, 2);
    for (const a of p.actions) {
      for (const o of a.options) {
        if (o === short) tuples.push({ action: a, option: o, sep: "", explicit: arg.slice(2) });
        else if (o.startsWith(arg)) tuples.push({ action: a, option: o, sep: null, explicit: null });
      }
    }
  }
  if (tuples.length > 1) fail(p, `ambiguous option: ${arg} could match ${tuples.map((t) => t.option).join(", ")}`);
  if (tuples.length === 1) return tuples[0];
  if (NEG_NUMBER.test(arg)) return null;
  if (arg.includes(" ")) return null;
  return { action: null, option: arg, sep: null, explicit: null };
}

const isPositional = (a: ActionSpec) => a.options.length === 0;
const nargsOf = (a: ActionSpec) => a.kind === "parsers" ? "A..." : a.nargs ?? null;

/** argparse `_get_nargs_pattern` over the A (argument) / O (option) / - (`--`) string pattern. */
function nargsPattern(a: ActionSpec): string {
  const n = nargsOf(a);
  const opt = !isPositional(a);
  if (n === null) return opt ? "([A])" : "(-*A-*)";
  if (n === "?") return opt ? "(A?)" : "(-*A?-*)";
  if (n === "*") return opt ? "(A*)" : "(-*[A-]*)";
  if (n === "+") return opt ? "(A+)" : "(-*A[A-]*)";
  if (n === "A...") return opt ? "(A[AO]*)" : "(-*A[-AO]*)";
  return opt ? `([AO]{${n}})` : `((?:-*A){${n}}-*)`;
}

function matchArgument(p: ParserSpec, a: ActionSpec, pattern: string): number {
  const m = new RegExp(`^${nargsPattern(a)}`).exec(pattern);
  if (m) return m[1].length;
  const n = nargsOf(a);
  const msg = n === null ? "expected one argument" : n === "?" ? "expected at most one argument"
    : n === "+" ? "expected at least one argument" : `expected ${n} argument${n === 1 ? "" : "s"}`;
  fail(p, `argument ${actionName(a)}: ${msg}`);
}

/** argparse `_match_arguments_partial`. */
function matchPartial(actions: ActionSpec[], pattern: string): number[] {
  for (let i = actions.length; i > 0; i--) {
    const m = new RegExp(`^${actions.slice(0, i).map(nargsPattern).join("")}`).exec(pattern);
    if (!m) continue;
    const result = m.slice(1).map((g) => g.length);
    if (m[0].length < pattern.length && pattern[m[0].length] === "O") while (result.length && !result[result.length - 1]) result.pop();
    return result;
  }
  return [];
}

function convert(p: ParserSpec, a: ActionSpec, v: string): unknown {
  let out: unknown = v;
  if (a.type === "int") {
    if (!/^\s*[+-]?\d+(_\d+)*\s*$/.test(v)) fail(p, `argument ${actionName(a)}: invalid int value: ${pyStr(v)}`);
    out = Number.parseInt(v.replace(/_/g, "").trim(), 10);
  }
  if (a.choices && !a.choices.includes(String(out))) {
    fail(p, `argument ${actionName(a)}: invalid choice: ${pyStr(v)} (choose from ${a.choices.map(pyStr).join(", ")})`);
  }
  return out;
}

/** Parse one (sub)parser's args, as argparse `_parse_known_args` (3.14); unknown args are returned as extras. */
function parseKnown(p: ParserSpec, args: readonly string[], ns: Namespace): string[] {
  for (const a of p.actions) {
    if (a.kind === "help" || a.kind === "parsers") continue;
    if (!(a.dest in ns)) ns[a.dest] = a.default ?? (a.kind === "store_true" ? false : a.kind === "store_false" ? true : null);
  }
  const optAt = new Map<number, Opt>();
  let pattern = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") {
      pattern += "-" + "A".repeat(args.length - i - 1);
      break;
    }
    const o = classify(p, args[i]);
    if (o === null) pattern += "A";
    else {
      optAt.set(i, o);
      pattern += "O";
    }
  }
  const seen = new Set<ActionSpec>();
  const extras: string[] = [];
  const subExtras: string[] = [];

  const takeAction = (a: ActionSpec, values: string[]) => {
    seen.add(a);
    if (a.kind === "parsers") {
      const [name, ...rest] = values;
      const sp = p.parsers && Object.hasOwn(p.parsers, name) ? p.parsers[name] : undefined;
      if (!sp) fail(p, `argument ${actionName(a)}: invalid choice: ${pyStr(name)} (choose from ${Object.keys(p.parsers ?? {}).map(pyStr).join(", ")})`);
      ns[a.dest] = name;
      subExtras.push(...parseKnown(sp, rest, ns));
      return;
    }
    const n = nargsOf(a);
    if (a.kind === "help") throw new ArgparseExit(0, p.help.replace(TOOL_CALL, "$1"), "");
    if (a.kind === "store_true") ns[a.dest] = true;
    else if (a.kind === "store_false") ns[a.dest] = false;
    else if (a.kind === "store_const") ns[a.dest] = a.const;
    else if (a.kind === "count") ns[a.dest] = ((ns[a.dest] as number | null) ?? 0) + 1;
    else if (a.kind === "append_const") ns[a.dest] = [...((ns[a.dest] as unknown[] | null) ?? []), a.const];
    else {
      let v: unknown;
      if (!values.length && n === "?") v = a.default ?? null;
      else if (!values.length && n === "*" && isPositional(a)) v = a.default ?? [];
      else if (values.length === 1 && (n === null || n === "?")) v = convert(p, a, values[0]);
      else v = values.map((x) => convert(p, a, x));
      if (a.kind === "append") ns[a.dest] = [...((ns[a.dest] as unknown[] | null) ?? []), v];
      else ns[a.dest] = v;
    }
  };

  const consumeOptional = (start: number): number => {
    let { action, option, sep, explicit } = optAt.get(start)!;
    const tuples: [ActionSpec, string[]][] = [];
    let stop: number;
    for (;;) {
      if (!action) {
        extras.push(args[start]);
        return start + 1;
      }
      if (explicit !== null) {
        const count = matchArgument(p, action, "A");
        if (count === 0 && option[1] !== "-" && explicit !== "") {
          if (sep || explicit[0] === "-") fail(p, `argument ${actionName(action)}: ignored explicit argument ${pyStr(explicit)}`);
          tuples.push([action, []]);
          const short = option[0] + explicit[0];
          const next = p.actions.find((a) => a.options.includes(short));
          if (next) {
            action = next;
            option = short;
            explicit = explicit.slice(1);
            if (!explicit) sep = explicit = null;
            else if (explicit[0] === "=") {
              sep = "=";
              explicit = explicit.slice(1);
            } else sep = "";
          } else {
            extras.push(option[0] + explicit);
            stop = start + 1;
            break;
          }
        } else if (count === 1) {
          stop = start + 1;
          tuples.push([action, [explicit]]);
          break;
        } else fail(p, `argument ${actionName(action)}: ignored explicit argument ${pyStr(explicit)}`);
      } else {
        const count = matchArgument(p, action, pattern.slice(start + 1));
        stop = start + 1 + count;
        tuples.push([action, args.slice(start + 1, stop)]);
        break;
      }
    }
    for (const [a, vs] of tuples) takeAction(a, vs);
    return stop;
  };

  let positionals = p.actions.filter(isPositional);
  const consumePositionals = (start: number): number => {
    const counts = matchPartial(positionals, pattern.slice(start));
    positionals.slice(0, counts.length).forEach((a, k) => {
      const vs = args.slice(start, start + counts[k]);
      if (a.kind === "parsers") {
        if (pattern[start] === "-") vs.shift();
      } else if (pattern.slice(start, start + counts[k]).includes("-")) vs.splice(vs.indexOf("--"), 1);
      start += counts[k];
      takeAction(a, vs);
    });
    positionals = positionals.slice(counts.length);
    return start;
  };

  let start = 0;
  const maxOpt = optAt.size ? Math.max(...optAt.keys()) : -1;
  while (start <= maxOpt) {
    let next = start;
    while (next <= maxOpt && !optAt.has(next)) next++;
    if (start !== next) {
      const end = consumePositionals(start);
      if (end > start) {
        start = end;
        continue;
      }
      start = end;
    }
    if (!optAt.has(start)) {
      extras.push(...args.slice(start, next));
      start = next;
    }
    start = consumeOptional(start);
  }
  extras.push(...args.slice(consumePositionals(start)));
  const missing = p.actions.filter((a) => a.required && !seen.has(a));
  if (missing.length) fail(p, `the following arguments are required: ${missing.map(actionName).join(", ")}`);
  return [...extras, ...subExtras];
}

/** argparse `parse_args` on the root parser: a Namespace, or ArgparseExit (help / usage error). */
export function parseArgs(root: ParserSpec, args: readonly string[]): Namespace {
  const ns: Namespace = {};
  const extras = parseKnown(root, args, ns);
  if (extras.length) fail(root, `unrecognized arguments: ${extras.join(" ")}`);
  return ns;
}
