// Python semantics that the team's files and messages follow byte for byte: json.loads errors and json.dumps output, repr()
// and str() of values, truthiness and ==, str methods with Unicode rules (strip, splitlines, len), sorting by code
// point, `re` patterns (Unicode \b \d \s \w, `$` before a final newline), dates, and uncaught exceptions.

/** A JSON number that Python reads as a float (has a fraction or exponent): dumps/repr print it as Python does. */
export class PyFloat {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

export type PyValue = string | number | bigint | boolean | null | PyFloat | PyValue[] | { [k: string]: PyValue };
export type PyDict = { [k: string]: PyValue };

/** An uncaught Python exception: exit 1, a traceback on stderr ending in `<type>: <message>`. */
export class PyCrash extends Error {
  readonly type: string;
  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
  get stderr(): string {
    return `Traceback (most recent call last):\n  (team-core port: frames not reproduced)\n${this.type}: ${this.message}\n`;
  }
}

/** `sys.exit(msg)`: exit 1 with msg on stderr. */
export class PyExit extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

export const isDict = (v: unknown): v is PyDict =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof PyFloat);

// ---------- strings ----------
const WS = "\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WS_RUN = new RegExp(`^[${WS}]+|[${WS}]+$`, "gu");
const WS_LEFT = new RegExp(`^[${WS}]+`, "u");
const WS_RIGHT = new RegExp(`[${WS}]+$`, "u");

export const strip = (s: string) => s.replace(WS_RUN, "");
export const lstrip = (s: string) => s.replace(WS_LEFT, "");
export const rstrip = (s: string) => s.replace(WS_RIGHT, "");
/** Python len(): code points. */
export const len = (s: string) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};
/** Python s[:n] on code points. */
export const head = (s: string, n: number) => [...s].slice(0, Math.max(0, n)).join("");
export const utf8len = (s: string) => Buffer.byteLength(s, "utf8");

/** str.splitlines(): every Unicode line boundary, no trailing empty line. */
export function splitlines(s: string): string[] {
  const out = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

/** Path.read_text(): universal newlines. */
export const universal = (s: string) => s.replace(/\r\n?/g, "\n");

/** Compare strings by code point (Python), not UTF-16 unit (JS). */
export function cmpStr(a: string, b: string): number {
  if (a === b) return 0;
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (d) return d;
  }
}

export const sortedStr = (xs: Iterable<string>) => [...xs].sort(cmpStr);

export const isalnum = (s: string) => s.length > 0 && /^[\p{L}\p{N}]+$/u.test(s);
export const hasDigit = (s: string) => /\p{Nd}/u.test(s);
export const hasUpper = (s: string) => /\p{Lu}/u.test(s);
export const capitalize = (s: string) => {
  const cs = [...s];
  return cs.length ? cs[0].toUpperCase() + cs.slice(1).join("").toLowerCase() : s;
};

// ---------- re ----------
const W = "\\p{L}\\p{N}_";
const CLASS_ESC: Record<string, string> = { d: "\\p{Nd}", s: WS, w: W };
const ESC: Record<string, string> = {
  d: "\\p{Nd}", D: "\\P{Nd}", s: `[${WS}]`, S: `[^${WS}]`, w: `[${W}]`, W: `[^${W}]`,
  b: `(?:(?<=[${W}])(?![${W}])|(?<![${W}])(?=[${W}]))`, B: `(?:(?<=[${W}])(?=[${W}])|(?<![${W}])(?![${W}]))`,
};

/** Compile a Python `re` pattern (str, no MULTILINE) to a JS RegExp with the same matches. */
export function pyRe(pattern: string, flags = ""): RegExp {
  let out = "";
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      const n = pattern[i + 1];
      i++;
      if (inClass && CLASS_ESC[n]) out += CLASS_ESC[n];
      else if (!inClass && ESC[n]) out += ESC[n];
      else if (n === "Z") out += "$";
      else if (n === "A") out += "^";
      else out += "\\" + n;
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (pattern[i + 1] === "^") out += pattern[++i];
      if (pattern[i + 1] === "]") out += "\\" + pattern[++i];
    } else if (c === "$") out += "(?=\\n?$)";
    else out += c;
  }
  return new RegExp(out, flags.includes("u") ? flags : flags + "u");
}

// ---------- values ----------
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === "string") return v.length > 0;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "bigint") return v !== 0n;
  if (v instanceof PyFloat) return v.value !== 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

const num = (v: unknown): number | bigint | null =>
  typeof v === "boolean" ? Number(v) : typeof v === "number" || typeof v === "bigint" ? v : v instanceof PyFloat ? v.value : null;

/** Python ==. */
export function eq(a: unknown, b: unknown): boolean {
  const x = num(a);
  const y = num(b);
  if (x !== null || y !== null) {
    if (x === null || y === null) return false;
    // eslint-disable-next-line eqeqeq
    return typeof x === "bigint" || typeof y === "bigint" ? x == y : x === y;
  }
  if (typeof a === "string" || typeof b === "string" || a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => eq(v, b[i]));
  }
  if (isDict(a) && isDict(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && eq(a[k], b[k]));
  }
  return false;
}

export const contains = (xs: readonly unknown[], v: unknown) => xs.some((x) => eq(x, v));

function floatRepr(x: number, json: boolean): string {
  if (Number.isNaN(x)) return json ? "NaN" : "nan";
  if (!Number.isFinite(x)) return json ? (x > 0 ? "Infinity" : "-Infinity") : x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, expS] = x.toExponential().split("e");
  const e = Number(expS);
  const neg = mant.startsWith("-");
  const digits = mant.replace("-", "").replace(".", "");
  let s: string;
  if (e < -4 || e >= 16) {
    s = (digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits) + `e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
  } else if (e < 0) {
    s = "0." + "0".repeat(-e - 1) + digits;
  } else if (digits.length > e + 1) {
    s = `${digits.slice(0, e + 1)}.${digits.slice(e + 1)}`;
  } else {
    s = digits + "0".repeat(e + 1 - digits.length) + ".0";
  }
  return (neg ? "-" : "") + s;
}

/** Python repr() of a str. */
export function reprStr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === q || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += "\\x" + c.toString(16).padStart(2, "0");
    else if (!printable(ch)) {
      out += c <= 0xff ? "\\x" + c.toString(16).padStart(2, "0")
        : c <= 0xffff ? "\\u" + c.toString(16).padStart(4, "0") : "\\U" + c.toString(16).padStart(8, "0");
    } else out += ch;
  }
  return out + q;
}

// str.isprintable(): not Cc, Cf, Cs, Co, Cn, Zl, Zp, Zs (except space).
const printable = (ch: string) => ch === " " || !/[\p{C}\p{Z}]/u.test(ch);

/** Python repr(). */
export function repr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return reprStr(v);
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v instanceof PyFloat) return floatRepr(v.value, false);
  if (Array.isArray(v)) return `[${v.map(repr).join(", ")}]`;
  if (isDict(v)) return `{${Object.entries(v).map(([k, x]) => `${reprStr(k)}: ${repr(x)}`).join(", ")}}`;
  return String(v);
}

/** Python str() (f-string `{v}`). */
export const str = (v: unknown) => (typeof v === "string" ? v : repr(v));

// ---------- json ----------
/** json.dumps(v, ensure_ascii=False[, separators=(",", ":")]). */
export function dumps(v: unknown, compact = false): string {
  const [item, key] = compact ? [",", ":"] : [", ", ": "];
  const go = (x: unknown): string => {
    if (x === null || x === undefined) return "null";
    if (x === true) return "true";
    if (x === false) return "false";
    if (typeof x === "string") return JSON.stringify(x);
    if (typeof x === "number" || typeof x === "bigint") return String(x);
    if (x instanceof PyFloat) return floatRepr(x.value, true);
    if (Array.isArray(x)) return `[${x.map(go).join(item)}]`;
    if (isDict(x)) return `{${Object.entries(x).map(([k, y]) => JSON.stringify(k) + key + go(y)).join(item)}}`;
    throw new PyCrash("TypeError", `Object of type ${typeof x} is not JSON serializable`);
  };
  return go(v);
}

const asciiStr = (s: string) => JSON.stringify(s).replace(/[^\x00-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** json.dumps(v[, indent=n][, ensure_ascii=False]): Python's defaults otherwise (ensure_ascii=True, ", " / ": "). */
export function dumpsPy(v: unknown, opts: { indent?: number; ascii?: boolean } = {}): string {
  const { indent, ascii = true } = opts;
  const s = ascii ? asciiStr : (x: string) => JSON.stringify(x);
  const go = (x: unknown, level: number): string => {
    if (x === null || x === undefined) return "null";
    if (x === true) return "true";
    if (x === false) return "false";
    if (typeof x === "string") return s(x);
    if (typeof x === "number" || typeof x === "bigint") return String(x);
    if (x instanceof PyFloat) return floatRepr(x.value, true);
    const items: string[] = Array.isArray(x) ? x.map((y) => go(y, level + 1))
      : isDict(x) ? Object.entries(x).map(([k, y]) => s(k) + ": " + go(y, level + 1)) : [];
    if (!Array.isArray(x) && !isDict(x)) throw new PyCrash("TypeError", `Object of type ${typeof x} is not JSON serializable`);
    const [open, close] = Array.isArray(x) ? ["[", "]"] : ["{", "}"];
    if (!items.length) return open + close;
    if (indent === undefined) return open + items.join(", ") + close;
    const pad = "\n" + " ".repeat(indent * (level + 1));
    return open + pad + items.join("," + pad) + "\n" + " ".repeat(indent * level) + close;
  };
  return go(v, 0);
}

/** Python round(x) to an int: halves go to the even neighbour. */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

export class JSONDecodeError extends Error {
  constructor(msg: string, doc: string, pos: number) {
    const cp = len(doc.slice(0, pos));
    const before = doc.slice(0, pos);
    const lineno = before.split("\n").length;
    const colno = lineno === 1 ? cp + 1 : cp - len(before.slice(0, before.lastIndexOf("\n") + 1)) + 1;
    super(`${msg}: line ${lineno} column ${colno} (char ${cp})`);
  }
}

const NUMBER = /(-?(?:0|[1-9][0-9]*))(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const JSON_WS = /[ \t\n\r]*/y;
const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** json.loads(s) with CPython's C scanner semantics and error messages. */
export function loads(s: string): PyValue {
  if (s.startsWith("\ufeff")) throw new JSONDecodeError("Unexpected UTF-8 BOM (decode using utf-8-sig)", s, 0);
  const ws = (i: number) => {
    JSON_WS.lastIndex = i;
    JSON_WS.exec(s);
    return JSON_WS.lastIndex;
  };
  class Stop {
    readonly idx: number;
    constructor(idx: number) {
      this.idx = idx;
    }
  }
  const str = (begin: number): [string, number] => {
    // begin: index just after the opening quote
    let out = "";
    let i = begin;
    for (;;) {
      if (i >= s.length) throw new JSONDecodeError("Unterminated string starting at", s, begin - 1);
      const c = s[i];
      if (c === '"') return [out, i + 1];
      if (c.charCodeAt(0) < 0x20) throw new JSONDecodeError("Invalid control character at", s, i);
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      i++;
      if (i >= s.length) throw new JSONDecodeError("Unterminated string starting at", s, begin - 1);
      const e = s[i];
      if (e !== "u") {
        if (!(e in ESCAPES)) throw new JSONDecodeError("Invalid \\escape", s, i - 1);
        out += ESCAPES[e];
        i++;
        continue;
      }
      const hex = s.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new JSONDecodeError("Invalid \\uXXXX escape", s, i);
      let u = parseInt(hex, 16);
      i += 5;
      if (u >= 0xd800 && u <= 0xdbff && s[i] === "\\" && s[i + 1] === "u") {
        const hex2 = s.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex2)) throw new JSONDecodeError("Invalid \\uXXXX escape", s, i + 1);
        const u2 = parseInt(hex2, 16);
        if (u2 >= 0xdc00 && u2 <= 0xdfff) {
          u = 0x10000 + ((u - 0xd800) << 10) + (u2 - 0xdc00);
          i += 6;
        }
      }
      out += String.fromCodePoint(u);
    }
  };
  const value = (i: number): [PyValue, number] => {
    if (i >= s.length) throw new Stop(i);
    const c = s[i];
    if (c === '"') return str(i + 1);
    if (c === "{") {
      const obj: PyDict = {};
      let j = ws(i + 1);
      if (s[j] === "}") return [obj, j + 1];
      for (;;) {
        if (s[j] !== '"') throw new JSONDecodeError("Expecting property name enclosed in double quotes", s, j);
        const [k, after] = str(j + 1);
        j = ws(after);
        if (s[j] !== ":") throw new JSONDecodeError("Expecting ':' delimiter", s, j);
        j = ws(j + 1);
        const [v, end] = value(j);
        if (k === "__proto__") Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
        else obj[k] = v;
        j = ws(end);
        if (s[j] === "}") return [obj, j + 1];
        if (s[j] !== ",") throw new JSONDecodeError("Expecting ',' delimiter", s, j);
        const comma = j;
        j = ws(j + 1);
        if (s[j] === "}") throw new JSONDecodeError("Illegal trailing comma before end of object", s, comma);
      }
    }
    if (c === "[") {
      const arr: PyValue[] = [];
      let j = ws(i + 1);
      if (s[j] === "]") return [arr, j + 1];
      for (;;) {
        const [v, end] = value(j);
        arr.push(v);
        j = ws(end);
        if (s[j] === "]") return [arr, j + 1];
        if (s[j] !== ",") throw new JSONDecodeError("Expecting ',' delimiter", s, j);
        const comma = j;
        j = ws(j + 1);
        if (s[j] === "]") throw new JSONDecodeError("Illegal trailing comma before end of array", s, comma);
      }
    }
    for (const [word, v] of [["null", null], ["true", true], ["false", false], ["NaN", new PyFloat(NaN)],
      ["Infinity", new PyFloat(Infinity)], ["-Infinity", new PyFloat(-Infinity)]] as const) {
      if (s.startsWith(word, i)) return [v, i + word.length];
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(s);
    if (!m) throw new Stop(i);
    const end = i + m[0].length;
    if (m[2] || m[3]) return [new PyFloat(Number(m[0])), end];
    const n = Number(m[1]);
    return [Number.isSafeInteger(n) ? n : BigInt(m[1]), end];
  };
  let v: PyValue;
  let end: number;
  try {
    [v, end] = value(ws(0));
  } catch (e) {
    if (e instanceof Stop) throw new JSONDecodeError("Expecting value", s, e.idx);
    throw e;
  }
  end = ws(end);
  if (end !== s.length) throw new JSONDecodeError("Extra data", s, end);
  return v;
}

// ---------- dates ----------
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export class PyDate {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  constructor(y: number, m: number, d: number) {
    this.y = y;
    this.m = m;
    this.d = d;
  }
  static today(now = new Date()): PyDate {
    return new PyDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }
  /** date.fromisoformat (YYYY-MM-DD or YYYYMMDD; week dates are not supported). */
  static fromisoformat(s: unknown): PyDate {
    if (typeof s !== "string") throw new PyCrash("TypeError", "fromisoformat: argument must be str");
    const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(s);
    if (m && (s.length === 10 ? s[4] === "-" && s[7] === "-" : s.length === 8)) {
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (y < 1) throw new PyCrash("ValueError", `year must be in 1..9999, not ${y}`);
      if (mo < 1 || mo > 12) throw new PyCrash("ValueError", `month must be in 1..12, not ${mo}`);
      const dim = new Date(Date.UTC(2000, mo, 0)).getUTCDate() - (mo === 2 && !leap(y) ? 1 : 0);
      if (d < 1 || d > dim) throw new PyCrash("ValueError", `day ${d} must be in range 1..${dim} for month ${mo} in year ${y}`);
      return new PyDate(y, mo, d);
    }
    throw new PyCrash("ValueError", `Invalid isoformat string: ${reprStr(s)}`);
  }
  addDays(n: number): PyDate {
    const t = new Date(Date.UTC(2000, this.m - 1, this.d));
    t.setUTCFullYear(this.y);
    t.setUTCDate(t.getUTCDate() + n);
    return new PyDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  isoformat(): string {
    return `${pad(this.y, 4)}-${pad(this.m)}-${pad(this.d)}`;
  }
  cmp(o: PyDate): number {
    return this.y - o.y || this.m - o.m || this.d - o.d;
  }
}

const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
