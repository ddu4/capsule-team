// The structured seat knowledge store, behind the `kn` commands. Other tools read and write the same files, so their
// form is fixed byte for byte, and so are the messages.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync,
  statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { ArgparseExit, parseArgs, type Namespace } from "./argparse.ts";
import { KN_ARGSPEC } from "./kn-argspec.ts";
import { mayWrite } from "../write-gate.ts";
import {
  capitalize, cmpStr, contains, dumps, eq, hasDigit, hasUpper, head, isalnum, isDict, JSONDecodeError, len, loads,
  PyCrash, PyDate, type PyDict, PyExit, pyRe, type PyValue, repr, rstrip, splitlines, sortedStr, str, strip, truthy,
  universal, utf8len, lstrip,
} from "./py.ts";

export const KIND3: Record<string, string> = {
  fact: "FCT", decision: "DEC", constraint: "CON", open_question: "OPQ",
  procedure_candidate: "PRC", capability: "CAP", invariant: "INV",
  code_path: "PTH", gotcha: "GOT", ownership: "OWN", contract_ref: "CTR",
  deployable: "DPL", environment: "ENV", dependency: "DEP", dashboard: "DSH",
  alert: "ALR", runbook: "RBK",
  resource: "RES", secret_ref: "SRF", contact: "CNT",
};
const RENDER_ORDER = ["invariant", "constraint", "deployable", "environment", "resource", "secret_ref",
  "dependency", "capability", "code_path", "runbook", "alert", "dashboard", "gotcha",
  "decision", "fact", "contact", "ownership", "contract_ref", "procedure_candidate",
  "open_question"];
const STATUS = ["active", "superseded", "retired"];
const CONFIDENCE = ["verified", "observed", "unverified"];
const TIER = ["core", "reference"];
const CITE_TYPES = ["code", "pr", "doc", "jira", "human", "turn"];
const REQUIRED = ["id", "kind", "statement", "status", "tier"];
const OPTIONAL = ["confidence", "citations", "supersedes", "superseded_by", "retire_reason",
  "retired_at", "short", "volatility", "rederive", "tags", "verified_at", "watch_paths", "as_of", "due"];
const DATE_RE = pyRe(String.raw`^\d{4}-\d{2}-\d{2}$`);
const MAX_STATEMENT = 200;
const MAX_SHORT = 120;
const BUDGET_LINES = 150;
const BUDGET_BYTES = 12288;
const ID_RE = pyRe(String.raw`^([A-Z]{2,5})-([A-Z]{3})-(\d{3,})$`);
const KIND3_KEYS = sortedStr(Object.keys(KIND3));

function validDate(v: unknown): boolean {
  if (!DATE_RE.test(str(v))) return false;
  try {
    PyDate.fromisoformat(str(v));
    return true;
  } catch {
    return false;
  }
}

// ---------- secret scan ----------
const LEAK_PATTERNS: [string, RegExp][] = [
  ["PEM private key", pyRe(String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`, "g")],
  ["AWS access key id", pyRe(String.raw`\bAKIA[0-9A-Z]{16}\b`, "g")],
  ["GitHub token", pyRe(String.raw`\bgh[pousr]_[A-Za-z0-9]{36,}`, "g")],
  ["Slack token", pyRe(String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`, "g")],
  ["JWT", pyRe(String.raw`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`, "g")],
  ["Azure SAS signature", pyRe(String.raw`[?&]sig=[A-Za-z0-9%+/=]{20,}`, "g")],
  ["password assignment", pyRe(String.raw`\b(password|passwd|secret_key|api_key)\s*[=:]\s*['"][^'"]{8,}`, "gi")],
  // Keys are random, so they hold a digit; "sk-ant-your-key-goes-here" does not.
  ["OpenAI or Anthropic key", /\bsk-(?=[\w-]*\d)(?:(?:ant|proj|svcacct|admin)-[\w-]*?[A-Za-z0-9]{16}[\w-]*|[A-Za-z0-9]{32,})/g],
  ["GitHub token", /\bgithub_pat_(?=\w*\d)\w{40,}/g],
  ["GitLab token", /\bglpat-(?=[\w-]*\d)[\w-]{20,}/g],
  // Unquoted, only what cannot well be code or a placeholder: nothing around the "=", a digit that a letter or symbol follows, no . ( [ $ < {,
  // no word that placeholders are made of, and more than one group of digits where it is shaped like a name in code (defaultV2Name).
  ["password assignment", /(?:password|passwd|secret_key|api_key)=(?![=%])(?![^\s'"`;,&]*(?:password|passwd|secret|placeholder|example|changeme|redacted|dummy|your))(?![A-Za-z_]*\d*[A-Za-z_]*\.?(?:$|[\s'"`;,&]))(?=[^\s'"`;,&]*[A-Za-z])(?=[^\s'"`;,&]*\d[A-Za-z!@#%^*+_=-])[A-Za-z0-9!@#%^*+_=-]{8,}(?=\.?(?:$|[\s'"`;,&]))/gim],
  ["database address with a password", /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb|rediss?|amqps?|mssql|sqlserver)(?:\+\w+)?:\/\/([^\s:/@'"`]*):(?!\1@|(?:postgres|x+)@|[^\s/@'"`]*(?:password|passwd|pass_?word|secret|placeholder|example|changeme|redacted|dummy|your))[^\s/@'"`$<>{}[\]*]{6,}@/gi],
  ["long base64 blob", pyRe(String.raw`\b[A-Za-z0-9+/]{60,}={0,2}\b`, "g")],
];

function looksLikePath(frag: string): boolean {
  const segs = frag.split("/").filter((x) => x);
  if (segs.length < 2) return false;
  return segs.every((x) => len(x) <= 40 && isalnum(x) && !(hasDigit(x) && hasUpper(x)));
}

/** [(pattern name, where)] for each likely secret; never the matched text. */
export function findLeaks(raw: string): [string, string][] {
  const hits: [string, string][] = [];
  for (const [label, rx] of LEAK_PATTERNS) {
    for (const m of raw.matchAll(rx)) {
      if (label === "long base64 blob" && looksLikePath(m[0])) continue;
      const line = raw.slice(0, m.index).split("\n").length;
      hits.push([label, `line ${line}`]);
    }
  }
  return hits;
}

const LEAK_PATTERN_SOURCE = "builtin";

// ---------- values ----------
function typeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "string") return "str";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number" || typeof v === "bigint") return "int";
  if (Array.isArray(v)) return "list";
  if (isDict(v)) return "dict";
  return "float";
}

/** The item as a dict (Python: `it.get(...)` on a non-dict raises AttributeError). */
/** A dict, or the AttributeError Python raises at the first method call (`attr`) on a non-dict JSON value. */
function item(v: unknown, attr = "get"): PyDict {
  if (!isDict(v)) throw new PyCrash("AttributeError", `'${typeName(v)}' object has no attribute '${attr}'`);
  return v;
}

/** `it[k]`: KeyError when missing. */
function at(it: PyDict, k: string): PyValue {
  if (!(k in it)) throw new PyCrash("KeyError", repr(k));
  return it[k];
}

/** list(v): lists, dict keys, string characters. */
function iter(v: PyValue): PyValue[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [...v];
  if (isDict(v)) return Object.keys(v);
  throw new PyCrash("TypeError", `'${typeName(v)}' object is not iterable`);
}

/** A Map key for a Python value used as a dict key (ids). */
const key = (v: unknown) => (typeof v === "string" ? "s:" + v : "r:" + repr(v));

/** Counter(xs).most_common(): count descending, ties in first-seen order. */
function counter(xs: string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/** int() of a \d+ match, Unicode decimal digits included. */
function digits(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c0 = ch.codePointAt(0)!;
    let cp = c0;
    while (cp > 0 && /\p{Nd}/u.test(String.fromCodePoint(cp - 1))) cp--;
    n = n * 10 + ((c0 - cp) % 10);
  }
  return n;
}

// ---------- storage ----------
type IdKey = [string, string, number];

function idKey(i: unknown): IdKey {
  const s = truthy(i) ? i : "";
  if (typeof s !== "string") throw new PyCrash("TypeError", `expected string or bytes-like object, got '${typeName(s)}'`);
  const m = ID_RE.exec(s);
  return m ? [m[1], m[2], digits(m[3])] : [s, "", 0];
}

const cmpKey = (a: IdKey, b: IdKey) => cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]) || a[2] - b[2];
const byId = (a: PyValue, b: PyValue) => cmpKey(idKey(at(item(a), "id")), idKey(at(item(b), "id")));

const KEY_ORDER = ["id", "kind", "tier", "status", "confidence", "statement", "short", "citations",
  "tags", "watch_paths", "verified_at", "as_of", "due", "volatility", "rederive", "supersedes",
  "superseded_by", "retire_reason", "retired_at"];

function canon(it: PyDict): PyDict {
  const out: PyDict = {};
  for (const k of KEY_ORDER) if (k in it) out[k] = it[k];
  for (const [k, v] of Object.entries(it)) if (!KEY_ORDER.includes(k)) out[k] = v;
  return out;
}

/** Atomic: a unique temp file (mode 0600) in the same directory, then rename. */
export function writeTextAtomic(path: string, text: string, deps: { rename?: (from: string, to: string) => void } = {}): void {
  mayWrite();
  const rename = deps.rename ?? renameSync;
  let tmp: string;
  let fd: number;
  for (;;) {
    tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("base64url").slice(0, 8)}.tmp`);
    try {
      fd = openSync(tmp, "wx", 0o600);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  try {
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    rename(tmp, path);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
}

const sleep = (s: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, s * 1000));

/** One knowledge writer at a time (`.team/.kn.lock`, a directory holding the owner's pid). */
export class StoreLock {
  readonly teamDir: string;
  readonly timeout: number;
  readonly path: string;
  constructor(teamDir: string, timeout = 30) {
    this.teamDir = teamDir;
    this.timeout = timeout;
    this.path = join(teamDir, ".kn.lock");
  }

  /** True only when the recorded pid is gone; no pid file yet, or a pid we may not signal, counts as live. */
  stale(): boolean {
    let text: string;
    try {
      text = readFileSync(join(this.path, "pid"), "utf8");
    } catch {
      return false;
    }
    const s = strip(text);
    if (!/^[+-]?\d+(_\d+)*$/.test(s)) return false;
    try {
      process.kill(Number(s.replace(/_/g, "")), 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  /** Remove a dead owner's lock, serialised by a second mkdir guard and re-checked under it. */
  private reclaim(): void {
    const guard = this.path + ".reclaim";
    try {
      mkdirSync(guard);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(guard).mtimeMs > 10_000) rmdirSync(guard);
      } catch {
        // already gone
      }
      sleep(0.01);
      return;
    }
    try {
      if (this.stale()) rmSync(this.path, { recursive: true, force: true });
    } finally {
      rmdirSync(guard);
    }
  }

  acquire(): void {
    const end = Date.now() + this.timeout * 1000;
    for (;;) {
      try {
        mkdirSync(this.path);
        writeFileSync(join(this.path, "pid"), String(process.pid));
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        if (this.stale()) this.reclaim();
        else sleep(0.05);
        if (Date.now() > end && existsSync(this.path)) {
          throw new PyExit(`kn: knowledge store locked by another writer (${this.path}); remove it if no kn is running`);
        }
      }
    }
  }

  release(): void {
    rmSync(this.path, { recursive: true, force: true });
  }
}

export interface KnIO {
  teamDir: string;
  env: Record<string, string>;
  cwd: string;
  stdin: string | (() => string);
}

const LIST_FIELDS = ["citations", "tags", "watch_paths"];
const DROP_FLAGS: Record<string, string> = { citations: "--drop-cite", tags: "--drop-tag", watch_paths: "--drop-watch" };
const ADD_FLAGS: Record<string, string> = { citations: "--cite", tags: "--tag", watch_paths: "--watch" };
const WRITERS = new Set(["add", "update", "supersede", "retire", "archive", "render", "import-md"]);
const HEADINGS: Record<string, string> = { capability: "Capability inventory" };
const HEADING_KIND: [string, string][] = [["capabilit", "capability"], ["gotcha", "gotcha"], ["pitfall", "gotcha"],
  ["decision", "decision"], ["open question", "open_question"], ["question", "open_question"], ["runbook", "runbook"],
  ["contact", "contact"], ["owner", "ownership"], ["dependenc", "dependency"]];
const PRE_KN = "knowledge.pre-kn.md";
// The first line of a generated knowledge.md, in either form. A team whose host is Paseo gets the shim's name.
const GENERATED = "GENERATED by `.team/bin/kn.py render`";
const GENERATED_SHIM = "GENERATED by `.team/bin/kn render`";
// Where the team has no kn script, the file names Capsule's own tools instead.
const GENERATED_PLAIN = "GENERATED by Capsule from knowledge.jsonl";

/** str(Path(s)). */
function pathStr(s: string): string {
  if (s === "") return ".";
  const lead = /^\/\/(?!\/)/.test(s) ? "//" : s.startsWith("/") ? "/" : "";
  const parts = s.split("/").filter((p) => p && p !== ".");
  return lead + parts.join("/") || ".";
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

type Change = [PyDict, PyValue[], PyValue[], Record<string, PyValue[]>];

/** One kn invocation: the team, its seats and prefixes, and the input and output. */
class Kn {
  readonly team: string;
  readonly seats: string;
  readonly io: KnIO;
  readonly seatPrefix: Record<string, string> = {};
  out = "";
  err = "";
  private cfg: Record<string, unknown> | undefined;

  constructor(io: KnIO) {
    this.io = io;
    this.team = realOrSelf(resolve(io.cwd, io.teamDir));
    this.seats = join(this.team, "seats");
    for (const s of this.cfgSeats()) {
      if (truthy(s["name"]) && truthy(s["prefix"])) this.seatPrefix[String(s["name"])] = String(s["prefix"]);
    }
  }

  print(s: string) {
    this.out += s + "\n";
  }
  eprint(s: string) {
    this.err += s + "\n";
  }
  abs(p: string) {
    return isAbsolute(p) ? p : resolve(this.io.cwd, p);
  }

  teamCfg(): Record<string, unknown> {
    if (this.cfg) return this.cfg;
    let text: string;
    try {
      text = readFileSync(join(this.team, "team.toml"), "utf8");
    } catch {
      return (this.cfg = {});
    }
    try {
      this.cfg = parseToml(text) as Record<string, unknown>;
    } catch (e) {
      throw new PyCrash("tomllib.TOMLDecodeError", (e as Error).message.split("\n")[0]);
    }
    return this.cfg;
  }

  paseo(): boolean {
    const t = this.teamCfg()["team"];
    return !!t && typeof t === "object" && (t as Record<string, unknown>)["host"] === "paseo";
  }

  cfgSeats(): Record<string, unknown>[] {
    const seats = this.teamCfg()["seat"];
    return Array.isArray(seats) ? seats.filter((s) => s && typeof s === "object") as Record<string, unknown>[] : [];
  }

  seatDir(seat: string): string {
    const d = join(this.seats, seat);
    let ok = false;
    try {
      ok = statSync(d).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) throw new PyExit(`kn: unknown seat '${seat}' (no ${d})`);
    return d;
  }

  prefix(seat: string): string {
    if (this.seatPrefix[seat]) return this.seatPrefix[seat];
    const initials = seat.split("-").map((w) => {
      if (!w) throw new PyCrash("IndexError", "string index out of range");
      return [...w][0];
    }).join("").toUpperCase();
    return [...initials].slice(0, 5).join("").padEnd(2, "X");
  }

  load(path: string): PyValue[] {
    return existsSync(path) ? this.parseItems(readFileSync(path, "utf8"), path) : [];
  }

  parseItems(text: string, path: string): PyValue[] {
    const items: PyValue[] = [];
    splitlines(universal(text)).forEach((line, i) => {
      if (!strip(line)) return;
      try {
        items.push(loads(line));
      } catch (e) {
        if (e instanceof JSONDecodeError) throw new PyExit(`kn: ${path}:${i + 1}: not valid JSON on one line (${e.message})`);
        throw e;
      }
    });
    return items;
  }

  dump(path: string, items: PyValue[]) {
    const sorted = [...items].sort(byId).map((it) => canon(item(it)));
    // Three characters end a line for the reader but JSON leaves them as they are; escaped, a saved item with one stays readable.
    writeTextAtomic(path, sorted.map((it) => dumps(it, true).replace(/[\x85\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) + "\n").join(""));
  }

  paths(seat: string): [string, string, string] {
    const d = this.seatDir(seat);
    return [join(d, "knowledge.jsonl"), join(d, "knowledge.archive.jsonl"), join(d, "knowledge.md")];
  }

  // ---------- validation ----------
  validateItems(seat: string, items: PyValue[], archive: PyValue[]): [string[], string[]] {
    const errs: string[] = [];
    const warns: string[] = [];
    const pre = this.prefix(seat);
    const known = [...items, ...archive].map((it) => item(it)["id"] ?? null);
    const seen: PyValue[] = [];
    const live = new Set<PyValue>(items);
    const ids = items.map((it) => ("id" in item(it) ? item(it)["id"] : ""));
    const sortedIds = [...ids].sort((a, b) => cmpKey(idKey(a), idKey(b)));
    if (!eq(ids, sortedIds)) errs.push("items are not sorted by id");
    for (const raw of [...items, ...archive]) {
      const it = item(raw);
      const iid = "id" in it ? it["id"] : "?";
      const w = `${seat}:${str(iid)}`;
      if (contains(seen, iid)) errs.push(`${w}: duplicate id`);
      seen.push(iid);
      const keys = Object.keys(it);
      const missing = REQUIRED.filter((k) => !keys.includes(k));
      if (missing.length) errs.push(`${w}: missing ${repr(sortedStr(missing))}`);
      const extra = keys.filter((k) => !REQUIRED.includes(k) && !OPTIONAL.includes(k));
      if (extra.length) errs.push(`${w}: unknown fields ${repr(sortedStr(extra))}`);
      const kind = it["kind"] ?? null;
      const status = it["status"] ?? null;
      if (typeof iid !== "string") throw new PyCrash("TypeError", `expected string or bytes-like object, got '${typeName(iid)}'`);
      const m = ID_RE.exec(iid);
      const kindKnown = typeof kind === "string" && kind in KIND3;
      if (!m) errs.push(`${w}: id must look like ${pre}-CAP-001`);
      else {
        if (m[1] !== pre) errs.push(`${w}: id prefix must be ${pre}`);
        if (kindKnown && m[2] !== KIND3[kind]) errs.push(`${w}: id kind code ${m[2]} != ${KIND3[kind]} for kind '${kind}'`);
      }
      if (!kindKnown) errs.push(`${w}: kind '${str(kind)}' not in ${repr(KIND3_KEYS)}`);
      if (!(typeof status === "string" && STATUS.includes(status))) {
        errs.push(`${w}: status '${str(status)}' not in ${repr(sortedStr(STATUS))}`);
      }
      const tier = it["tier"] ?? null;
      if (!(typeof tier === "string" && TIER.includes(tier))) errs.push(`${w}: tier must be core|reference`);
      const conf = it["confidence"] ?? null;
      if (conf !== null && !(typeof conf === "string" && CONFIDENCE.includes(conf))) {
        errs.push(`${w}: confidence '${str(conf)}' not in ${repr(sortedStr(CONFIDENCE))}`);
      }
      const stmt = it["statement"] ?? null;
      if (typeof stmt !== "string" || !strip(stmt)) errs.push(`${w}: empty statement`);
      else if (len(stmt) > MAX_STATEMENT) {
        errs.push(`${w}: statement is ${len(stmt)} chars (max ${MAX_STATEMENT}); split it or move detail to .team/out/`);
      } else if (stmt.includes("\n")) errs.push(`${w}: statement contains a newline`);
      const short = it["short"] ?? null;
      if (short !== null) {
        if (typeof short !== "string" || !strip(short) || len(short) > MAX_SHORT) {
          errs.push(`${w}: short must be a non-empty string <= ${MAX_SHORT} chars`);
        } else if (kind === "constraint") errs.push(`${w}: constraint items are never shortened`);
      }
      let cits = "citations" in it ? it["citations"] : [];
      if (!Array.isArray(cits)) {
        errs.push(`${w}: citations must be a list`);
        cits = [];
      }
      const types = CITE_TYPES;
      for (const c of cits) {
        if (!isDict(c) || !("ref" in c) || !(typeof c["type"] === "string" && types.includes(c["type"]))) {
          errs.push(`${w}: citation needs type in ${repr(sortedStr(types))} and ref: ${repr(c)}`);
        }
      }
      if (status === "active" && !cits.length) errs.push(`${w}: active item needs at least 1 citation`);
      if (conf === "verified" && !cits.some((c) => isDict(c) && (c["type"] === "code" || c["type"] === "pr") && truthy(c["sha"]))) {
        errs.push(`${w}: verified needs a code or pr citation with a sha`);
      }
      for (const f of ["tags", "watch_paths"]) {
        const v = it[f] ?? null;
        if (v !== null && (!Array.isArray(v) || !v.every((x) => typeof x === "string"))) errs.push(`${w}: ${f} must be a list of strings`);
      }
      for (const f of ["as_of", "due"]) {
        const v = it[f] ?? null;
        if (v !== null && !validDate(v)) errs.push(`${w}: ${f} must be YYYY-MM-DD (a real date)`);
      }
      const va = it["verified_at"] ?? null;
      if (va !== null && (!isDict(va) || !truthy(va["sha"]) || !truthy(va["date"]))) errs.push(`${w}: verified_at must be {sha, date}`);
      if (truthy(it["watch_paths"]) && !truthy(va) && status === "active") {
        warns.push(`${w}: watch_paths without verified_at; stale cannot check it`);
      }
      if (status === "superseded" && !truthy(it["superseded_by"])) errs.push(`${w}: superseded needs superseded_by`);
      if (status === "retired" && !truthy(it["retire_reason"])) errs.push(`${w}: retired needs retire_reason`);
      for (const f of ["supersedes", "superseded_by"]) {
        const v = it[f] ?? null;
        for (const ref of Array.isArray(v) ? v : truthy(v) ? [v] : []) {
          if (!contains(known, ref)) errs.push(`${w}: ${f} -> '${str(ref)}' does not resolve`);
        }
      }
    }
    for (const pool of [items, archive]) {
      const raw = pool.map((it) => dumps(it)).join("\n");
      for (const [label, where] of findLeaks(raw)) errs.push(`${seat}: POSSIBLE SECRET (${label}) at ${where}; value not shown`);
    }
    return [errs, warns];
  }

  checkOrDie(seat: string, items: PyValue[], archive: PyValue[]) {
    const [errs, warns] = this.validateItems(seat, items, archive);
    for (const w of warns) this.eprint(`warn: ${w}`);
    if (errs.length) {
      for (const e of errs) this.eprint(`error: ${e}`);
      throw new PyExit(`kn: ${errs.length} validation error(s); nothing written`);
    }
  }

  // ---------- item building ----------
  parseCite(s: string): PyDict {
    if (!s.includes(":")) throw new PyExit(`kn: citation '${s}' must be type:ref[@sha]`);
    const i = s.indexOf(":");
    const t = s.slice(0, i);
    let rest = s.slice(i + 1);
    const c: PyDict = { type: t };
    if (rest.includes("@") && ["code", "pr", "doc"].includes(t)) {
      const j = rest.lastIndexOf("@");
      c["sha"] = rest.slice(j + 1);
      rest = rest.slice(0, j);
    }
    c["ref"] = rest;
    return c;
  }

  fieldsFromArgs(a: Namespace): PyDict {
    const f: PyDict = {};
    for (const k of ["kind", "statement", "tier", "confidence", "short", "volatility", "rederive", "as_of", "due"]) {
      const v = a[k];
      if (v !== null && v !== undefined) f[k] = v as PyValue;
    }
    if (truthy(a["cite"])) f["citations"] = (a["cite"] as string[]).map((c) => this.parseCite(c));
    if (truthy(a["tag"])) f["tags"] = a["tag"] as string[];
    if (truthy(a["watch"])) f["watch_paths"] = a["watch"] as string[];
    if (truthy(a["verified_sha"])) {
      f["verified_at"] = { sha: a["verified_sha"] as string, date: (a["verified_date"] as string) || PyDate.today().isoformat() };
    }
    return f;
  }

  nextId(seat: string, kind: unknown, items: PyValue[], archive: PyValue[]): string {
    const pre = this.prefix(seat);
    const k3 = typeof kind === "string" ? KIND3[kind] : undefined;
    if (!k3) throw new PyExit(`kn: kind '${str(kind ?? null)}' not in ${repr(KIND3_KEYS)}`);
    const nums = [...items, ...archive].map((it) => idKey(at(item(it), "id")))
      .filter((k) => k[0] === pre && k[1] === k3).map((k) => k[2]);
    return `${pre}-${k3}-${String(nums.length ? Math.max(...nums) + 1 : 1).padStart(3, "0")}`;
  }

  readJsonObjs(spec: string): PyValue[] {
    let text: string;
    if (spec.startsWith("@")) {
      const p = spec.slice(1);
      try {
        text = universal(readFileSync(this.abs(p), "utf8"));
      } catch {
        throw new PyCrash("FileNotFoundError", `[Errno 2] No such file or directory: ${repr(p)}`);
      }
    } else if (spec === "-") text = universal(typeof this.io.stdin === "function" ? this.io.stdin() : this.io.stdin);
    else text = spec;
    text = strip(text);
    try {
      const obj = loads(text);
      return Array.isArray(obj) ? obj : [obj];
    } catch (e) {
      if (!(e instanceof JSONDecodeError)) throw e;
      return splitlines(text).filter((l) => strip(l)).map((l) => {
        try {
          return loads(l);
        } catch (e2) {
          if (e2 instanceof JSONDecodeError) throw new PyCrash("json.decoder.JSONDecodeError", e2.message);
          throw e2;
        }
      });
    }
  }

  find(items: PyValue[], iid: unknown): PyDict {
    for (const it of items) if (eq(at(item(it), "id"), iid)) return item(it);
    throw new PyExit(`kn: no item '${str(iid)}'`);
  }

  dropMatch(field: string, want: PyValue, have: PyValue): boolean {
    if (field !== "citations") return eq(want, have);
    if (!isDict(have)) return false;
    const w = item(want);
    return eq([w["type"] ?? null, w["ref"] ?? null], [have["type"] ?? null, have["ref"] ?? null])
      && (!truthy(w["sha"]) || eq(w["sha"], have["sha"] ?? null));
  }

  editItem(it: PyDict, patch: PyDict, unset: PyValue[] = [], replace: PyValue[] = [], drop: Record<string, PyValue[]> = {}): PyDict {
    const iid = "id" in it ? it["id"] : "new item";
    for (const k of unset) delete it[str(k)];
    for (const [field, wants] of Object.entries(drop)) {
      if (!LIST_FIELDS.includes(field)) {
        throw new PyExit(`kn: ${str(iid)}: cannot drop from '${field}' (list fields: ${LIST_FIELDS.join(", ")})`);
      }
      let have = truthy(it[field]) ? [...iter(it[field])] : [];
      for (let w of wants) {
        w = field === "citations" && typeof w === "string" ? this.parseCite(w) : w;
        const keep = have.filter((h) => !this.dropMatch(field, w, h));
        if (keep.length === have.length) throw new PyExit(`kn: ${str(iid)}: ${DROP_FLAGS[field]} ${repr(w)} matches nothing in ${field}`);
        have = keep;
      }
      if (have.length) it[field] = have;
      else delete it[field];
    }
    for (const field of replace) {
      if (typeof field !== "string" || !LIST_FIELDS.includes(field)) {
        throw new PyExit(`kn: ${str(iid)}: --replace takes one of ${LIST_FIELDS.join(", ")}, not '${str(field)}'`);
      }
      if (!truthy(patch[field])) {
        throw new PyExit(`kn: ${str(iid)}: --replace ${field} needs new values (${ADD_FLAGS[field]}); to clear it, use --unset ${field}`);
      }
    }
    for (const [k, v] of Object.entries(patch)) {
      if (LIST_FIELDS.includes(k) && Array.isArray(v)) {
        const old = !contains(replace, k) && Array.isArray(it[k]) ? (it[k] as PyValue[]) : [];
        const merged = [...old];
        for (const x of v) if (!contains(merged, x)) merged.push(x);
        it[k] = merged;
      } else it[k] = v;
    }
    return it;
  }

  patchKeys(obj: PyDict): Change {
    const pop = (k: string, d: PyValue) => {
      const v = k in obj ? obj[k] : d;
      delete obj[k];
      return v;
    };
    const unset = pop("_unset", []);
    const replace = pop("_replace", []);
    const drop = pop("_drop", {});
    if (!isDict(drop)) throw new PyExit('kn: "_drop" must be an object like {"citations": ["type:ref[@sha]"], "tags": ["t"]}');
    const listOf = (v: PyValue): PyValue[] => (typeof v === "string" ? [v] : [...iter(v)]);
    const d: Record<string, PyValue[]> = {};
    for (const [f, v] of Object.entries(drop)) d[f] = typeof v === "string" || isDict(v) ? [v] : [...iter(v)];
    return [obj, listOf(unset), listOf(replace), d];
  }

  changeFromArgs(a: Namespace, unset: PyValue[] = []): Change {
    const patch = this.fieldsFromArgs(a);
    let u = [...unset];
    let replace: PyValue[] = [...((a["replace"] as string[] | null) ?? [])];
    const drop = this.argDrops(a);
    if (truthy(a["json"])) {
      const [obj, u2, r2, d2] = this.patchKeys(item(this.readJsonObjs(a["json"] as string)[0]));
      for (const [k, v] of Object.entries(obj)) {
        patch[k] = LIST_FIELDS.includes(k) && Array.isArray(v) && k in patch ? [...iter(patch[k]), ...v] : v;
      }
      u = [...u, ...u2];
      replace = [...replace, ...r2];
      for (const [f, v] of Object.entries(d2)) drop[f] = [...(drop[f] ?? []), ...v];
    }
    return [patch, u, replace, drop];
  }

  argDrops(a: Namespace): Record<string, PyValue[]> {
    const drop: Record<string, PyValue[]> = {};
    for (const [field, attr] of [["citations", "drop_cite"], ["tags", "drop_tag"], ["watch_paths", "drop_watch"]]) {
      if (truthy(a[attr])) drop[field] = a[attr] as string[];
    }
    return drop;
  }

  // ---------- write commands ----------
  cmdAdd(a: Namespace) {
    const seat = a["seat"] as string;
    const [kp, ap] = this.paths(seat);
    const items = this.load(kp);
    const archive = this.load(ap);
    const neu = truthy(a["json"]) ? this.readJsonObjs(a["json"] as string) : [this.fieldsFromArgs(a)];
    const added: PyValue[] = [];
    const refs = new Map<string, PyValue>();
    for (const raw of neu) {
      const obj = item(raw, "pop");
      const ref = "_ref" in obj ? obj["_ref"] : null;
      delete obj["_ref"];
      if (!("status" in obj)) obj["status"] = "active";
      if (!("tier" in obj)) obj["tier"] = "core";
      if (!truthy(obj["id"])) obj["id"] = this.nextId(seat, obj["kind"] ?? null, items, archive);
      if (truthy(ref)) refs.set(key(ref), obj["id"]);
      items.push(obj);
      added.push(obj["id"]);
    }
    // "supersedes": "@ref" points at an item earlier in this batch; a plain id points at any item.
    const ids = new Map<string, PyDict>();
    for (const it of items) ids.set(key(at(item(it), "id")), item(it));
    for (const raw of neu) {
      const obj = item(raw);
      const sup = obj["supersedes"] ?? null;
      if (!truthy(sup)) continue;
      const lst = Array.isArray(sup) ? sup : [sup];
      const resolved: PyValue[] = [];
      for (const r of lst) {
        const rid = typeof r === "string" && r.startsWith("@") ? refs.get(key(r.slice(1))) ?? null : r;
        const old = ids.get(key(rid));
        if (!old) throw new PyExit(`kn: ${str(obj["id"])}: supersedes '${str(r)}' does not resolve`);
        old["status"] = "superseded";
        old["superseded_by"] = obj["id"];
        resolved.push(rid);
      }
      obj["supersedes"] = resolved.length === 1 ? resolved[0] : resolved;
    }
    items.sort(byId);
    this.checkOrDie(seat, items, archive);
    this.dump(kp, items);
    this.print(`added ${added.length}: ` + added.map(str).join(" "));
    if (!a["no_render"]) this.render(seat);
  }

  cmdUpdate(a: Namespace) {
    const seat = a["seat"] as string;
    const [kp, ap] = this.paths(seat);
    const items = this.load(kp);
    const archive = this.load(ap);
    let done: PyValue[];
    if (truthy(a["id"])) {
      this.editItem(this.find(items, a["id"]), ...this.changeFromArgs(a, (a["unset"] as string[] | null) ?? []));
      done = [a["id"] as string];
    } else {
      // bulk: --json objects each carry "id"; "_unset", "_replace" and "_drop" work as the flags do
      if (!truthy(a["json"])) throw new PyExit("kn: update needs --id, or --json objects that each carry an id");
      done = [];
      for (const raw of this.readJsonObjs(a["json"] as string)) {
        const obj = item(raw);
        const iid = "id" in obj ? obj["id"] : null;
        delete obj["id"];
        if (!truthy(iid)) throw new PyExit(`kn: bulk update object without id: ${repr(obj)}`);
        const change = this.patchKeys(obj);
        this.editItem(this.find(items, iid), ...change);
        done.push(iid);
      }
    }
    this.checkOrDie(seat, items, archive);
    this.dump(kp, items);
    this.print(`updated ${done.length}: ` + done.map(str).join(" "));
    if (!a["no_render"]) this.render(seat);
  }

  cmdSupersede(a: Namespace) {
    const seat = a["seat"] as string;
    const [kp, ap] = this.paths(seat);
    const items = this.load(kp);
    const archive = this.load(ap);
    const old = this.find(items, a["id"]);
    let neu: PyDict;
    if (truthy(a["by"])) {
      if (truthy(a["replace"]) || truthy(this.argDrops(a)) || truthy(a["json"])) {
        throw new PyExit("kn: --by links an existing item; change it with `kn update` instead (no --json, --replace or --drop-*)");
      }
      neu = this.find(items, a["by"]);
    } else if (truthy(a["drop_cite"])) {
      throw new PyExit("kn: supersede starts the new item with no citations, so there is nothing to --drop-cite; "
        + "give its citations with --cite");
    } else {
      neu = {};
      for (const [k, v] of Object.entries(old)) {
        if (["kind", "tier", "tags", "watch_paths", "volatility", "rederive"].includes(k)) neu[k] = v;
      }
      this.editItem(neu, ...this.changeFromArgs(a));
      neu["status"] = "active";
      const nid = this.nextId(seat, at(neu, "kind"), items, archive); // setdefault evaluates it either way
      if (!("id" in neu)) neu["id"] = nid;
      items.push(neu);
    }
    const p = neu["supersedes"] ?? null;
    const prev: PyValue[] = Array.isArray(p) ? p : truthy(p) ? [p] : [];
    if (!contains(prev, at(old, "id"))) prev.push(old["id"]);
    neu["supersedes"] = prev.length === 1 ? prev[0] : prev;
    old["status"] = "superseded";
    old["superseded_by"] = at(neu, "id");
    items.sort(byId);
    this.checkOrDie(seat, items, archive);
    this.dump(kp, items);
    this.print(`${str(old["id"])} superseded by ${str(neu["id"])}`);
    if (!a["no_render"]) this.render(seat);
  }

  cmdRetire(a: Namespace) {
    const seat = a["seat"] as string;
    const [kp, ap] = this.paths(seat);
    const items = this.load(kp);
    const archive = this.load(ap);
    const it = this.find(items, a["id"]);
    it["status"] = "retired";
    it["retire_reason"] = a["reason"] as string;
    it["retired_at"] = (a["at"] as string) || PyDate.today().isoformat();
    this.checkOrDie(seat, items, archive);
    this.dump(kp, items);
    this.print(`retired ${a["id"]}`);
    if (!a["no_render"]) this.render(seat);
  }

  cmdArchive(a: Namespace) {
    const seat = a["seat"] as string;
    const [kp, ap] = this.paths(seat);
    const items = this.load(kp);
    const archive = this.load(ap);
    const moved = items.filter((it) => at(item(it), "status") !== "active");
    const keep = items.filter((it) => at(item(it), "status") === "active");
    this.checkOrDie(seat, keep, [...archive, ...moved]);
    this.dump(ap, [...archive, ...moved]);
    this.dump(kp, keep);
    this.print(`archived ${moved.length} item(s) to ${basename(ap)}`);
  }

  // ---------- render ----------
  fmtCite(c: PyDict, compact = false): string {
    let s = str(at(c, "ref"));
    if (compact && (c["type"] === "code" || c["type"] === "doc") && s.split("/").length - 1 > 1) s = s.split("/").slice(-2).join("/");
    if (truthy(c["sha"])) s += ` @${head(str(c["sha"]), 8)}`;
    return s;
  }

  renderLines(seat: string, items: PyValue[], shortIds: ReadonlySet<string> = new Set()): string[] {
    const active = items.map((x) => item(x)).filter((it) => at(it, "status") === "active");
    const core = active.filter((it) => at(it, "tier") === "core");
    const ref = active.filter((it) => at(it, "tier") === "reference");
    const verified = active.filter((it) => truthy(it["verified_at"])).map((it) => item(it["verified_at"]));
    const shas = counter(verified.map((va) => str(at(va, "sha"))));
    const dates = verified.map((va) => str(at(va, "date")));
    const headSha = shas.length ? shas[0][0] : "unknown";
    const others = shas.filter(([s]) => s !== headSha).reduce((n, [, c]) => n + c, 0);
    const shim = this.paseo(), run = shim ? ".team/bin/kn" : "python3 .team/bin/kn.py";
    const script = existsSync(join(this.team, run.slice(run.indexOf("bin/"))));
    const out = [`# Knowledge: ${seat}`,
      !script ? `> ${GENERATED_PLAIN}. Do not edit; save what you learn with your report.`
        : shim ? `> ${GENERATED_SHIM} from knowledge.jsonl. Do not edit; use \`.team/bin/kn\`.`
          : `> ${GENERATED} from knowledge.jsonl. Do not edit; use kn.py.`,
      `verified @ ${seat}:${headSha} on ${dates.length ? sortedStr(dates).at(-1) : "unknown"}`
        + (others ? ` (${others} item(s) verified at other shas)` : ""), ""];
    for (const kind of RENDER_ORDER) {
      const group = core.filter((it) => at(it, "kind") === kind);
      if (!group.length) continue;
      out.push(`## ${HEADINGS[kind] ?? capitalize(kind.replace(/_/g, " "))}`);
      for (const it of group) {
        const text = shortIds.has(str(at(it, "id"))) ? at(it, "short") : at(it, "statement");
        const cite = truthy(it["citations"]) ? this.fmtCite(item((it["citations"] as PyValue[])[0]), true) : "uncited";
        const asof = truthy(it["as_of"]) ? ` [as of ${str(it["as_of"])}]` : "";
        const due = truthy(it["due"]) ? ` [due ${str(it["due"])}]` : "";
        out.push(`- [${str(it["id"])}] ${str(text)}${asof}${due} (${cite})`);
      }
      out.push("");
    }
    const nSup = items.filter((it) => at(item(it), "status") === "superseded").length;
    const nRet = items.filter((it) => at(item(it), "status") === "retired").length;
    const kinds = counter(ref.map((it) => str(at(it, "kind")))).map(([k, n]) => `${k} ${n}`).join(", ");
    out.push("---");
    out.push(`Reference items not shown: ${ref.length}` + (kinds ? ` (${kinds})` : "") + `. Superseded: ${nSup}. Retired: ${nRet}.`);
    out.push(script ? `Query: \`${run} query --seat ${seat} --tier reference [--kind K] [--tag T] [--text S]\``
      : "Search them with the lookup tool: words, or an item's id.");
    return out;
  }

  render(seat: string, dryRun = false) {
    const [kp, ap, mp] = this.paths(seat);
    const items = this.load(kp);
    this.checkOrDie(seat, items, this.load(ap));
    const shortIds = new Set<string>();
    let lines = this.renderLines(seat, items);
    let text = lines.join("\n") + "\n";
    const over = () => lines.length > BUDGET_LINES || utf8len(text) > BUDGET_BYTES;
    // Over budget: switch to `short` one item at a time, biggest saving first, until it fits.
    const cands = items.map((x) => item(x)).filter((it) => it["status"] === "active" && it["tier"] === "core" && truthy(it["short"]))
      .map((it) => ({ it, k: utf8len(str(it["short"])) - utf8len(str(it["statement"])) }))
      .sort((x, y) => x.k - y.k).map((x) => x.it);
    for (const it of cands) {
      if (!over()) break;
      shortIds.add(str(it["id"]));
      lines = this.renderLines(seat, items, shortIds);
      text = lines.join("\n") + "\n";
    }
    if (dryRun) {
      const core = items.map((x) => item(x)).filter((it) => it["status"] === "active" && it["tier"] === "core");
      const sizes = core.map((it) => [utf8len(`- [${str(it["id"])}] ` + str(it["statement"])), str(it["id"]), truthy(it["short"])] as const)
        .sort((x, y) => y[0] - x[0] || cmpStr(y[1], x[1]) || Number(y[2]) - Number(x[2]));
      this.print(`dry-run ${seat}: ${lines.length} lines, ${utf8len(text)} bytes `
        + `(budget ${BUDGET_LINES} lines / ${BUDGET_BYTES} bytes); ${shortIds.size} item(s) shortened`);
      this.print("largest core items (bytes, id, has short):");
      for (const [b, iid, has] of sizes.slice(0, 15)) this.print(`  ${String(b).padStart(4)}  ${iid}  ${has ? "short" : "-"}`);
      return;
    }
    if (over()) {
      this.eprint(`warn: ${seat} render is ${lines.length} lines / ${utf8len(text)} bytes, over budget `
        + `(${BUDGET_LINES} lines / ${BUDGET_BYTES} bytes) even with \`short\`. Move items to tier=reference or add \`short\`.`);
    }
    writeTextAtomic(mp, text);
    this.print(`rendered ${relative(dirname(this.team), mp)}: ${lines.length} lines, ${utf8len(text)} bytes`
      + (shortIds.size ? `, ${shortIds.size} shortened` : ""));
  }

  jsonlSeats(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.seats);
    } catch {
      return [];
    }
    return sortedStr(names.filter((n) => existsSync(join(this.seats, n, "knowledge.jsonl"))));
  }

  cmdRender(a: Namespace) {
    for (const s of truthy(a["seat"]) ? [a["seat"] as string] : this.jsonlSeats()) this.render(s, !!a["dry_run"]);
  }

  // ---------- read commands ----------
  cmdQuery(a: Namespace) {
    const seats = truthy(a["seat"]) ? [a["seat"] as string] : this.jsonlSeats();
    let n = 0;
    for (const s of seats) {
      const [kp, ap] = this.paths(s);
      const pool = [...this.load(kp), ...(a["include_archive"] ? this.load(ap) : [])];
      for (const raw of pool) {
        const it = item(raw);
        if (truthy(a["id"])) {
          if (!contains(a["id"] as string[], at(it, "id"))) continue;
        } else if (!eq(at(it, "status"), (a["status"] as string) || "active")) continue;
        if (truthy(a["kind"]) && !eq(at(it, "kind"), a["kind"])) continue;
        if (truthy(a["tier"]) && !eq(at(it, "tier"), a["tier"])) continue;
        if (truthy(a["tag"])) {
          const tags = it["tags"] ?? [];
          if (typeof tags === "string" ? !tags.includes(a["tag"] as string) : !contains(iter(tags), a["tag"])) continue;
        }
        if (truthy(a["text"])) {
          const hay = (str(at(it, "statement")) + " " + iter(it["tags"] ?? []).map(str).join(" ")).toLowerCase();
          if (!hay.includes((a["text"] as string).toLowerCase())) continue;
        }
        n++;
        if (a["json"]) this.print(dumps(it));
        else {
          const cite = truthy(it["citations"]) ? this.fmtCite(item((it["citations"] as PyValue[])[0])) : "uncited";
          this.print(`[${str(it["id"])}] (${str(at(it, "kind"))}/${str(at(it, "tier"))}) ${str(at(it, "statement"))} (${cite})`);
        }
      }
    }
    this.eprint(`-- ${n} item(s) across ${seats.length} seat(s)`);
  }

  git(repo: string, ...args: string[]): [number, string, string] {
    const r = spawnSync("git", ["-C", repo, ...args], { cwd: this.io.cwd, env: this.io.env, encoding: "utf8" });
    if (r.error) throw new PyCrash("FileNotFoundError", "[Errno 2] No such file or directory: 'git'");
    return [r.status ?? 1, strip(r.stdout), strip(r.stderr)];
  }

  cmdStale(a: Namespace) {
    const seat = a["seat"] as string;
    const repo = a["repo"] as string;
    const [kp] = this.paths(seat);
    const items = this.load(kp).map((x) => item(x)).filter((it) => at(it, "status") === "active" && truthy(it["watch_paths"]));
    if (a["fetch"]) this.git(repo, "fetch", "--quiet", "origin");
    let target: string;
    if (truthy(a["base"])) target = a["base"] as string; // any ref, e.g. a local branch
    else {
      let def = a["default"] as string | null;
      if (!def) {
        const [rc, out] = this.git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
        def = rc === 0 && out.includes("/") ? out.slice(out.indexOf("/") + 1) : "master";
      }
      target = `origin/${def}`;
    }
    const [rc, headSha, err] = this.git(repo, "rev-parse", "--short", target);
    if (rc) throw new PyExit(`kn: cannot resolve ${target} in ${repo}: ${err}`);
    const stale: string[] = [];
    const nobase: string[] = [];
    const badsha: string[] = [];
    let ok = 0;
    const cache = new Map<string, [number, string, string]>();
    for (const it of items) {
      const va = it["verified_at"];
      if (!truthy(va)) {
        nobase.push(str(at(it, "id")));
        continue;
      }
      const sha = str(at(item(va), "sha"));
      const watch = iter(it["watch_paths"]).map(str);
      const k = JSON.stringify([sha, watch]);
      if (!cache.has(k)) cache.set(k, this.git(repo, "diff", "--name-only", `${sha}..${target}`, "--", ...watch));
      const [drc, out, derr] = cache.get(k)!;
      if (drc) badsha.push(`${str(it["id"])} (${sha}: ${derr ? splitlines(derr)[0] : "unknown sha"})`);
      else if (out) {
        const files = splitlines(out);
        stale.push(`[${str(it["id"])}] ${files.length} file(s) changed since ${head(sha, 8)}: `
          + files.slice(0, 5).join(", ") + (files.length > 5 ? " ..." : ""));
      } else ok++;
    }
    this.print(`stale check ${seat} vs ${target} @ ${headSha}: ${items.length} watched, ${ok} fresh, `
      + `${stale.length} stale, ${nobase.length} without verified_at, ${badsha.length} unknown sha`);
    for (const s of stale) this.print("  STALE " + s);
    for (const s of badsha) this.print("  BADSHA " + s);
    if (nobase.length) this.print("  NOBASE " + nobase.join(" "));
    this.print("Report only. Re-verify each STALE item in code, then `kn update --id <id> --verified-sha <sha>`.");
  }

  cmdDue(a: Namespace) {
    const seats = truthy(a["seat"]) ? [a["seat"] as string] : this.jsonlSeats();
    const today = truthy(a["today"]) ? PyDate.fromisoformat(a["today"]) : PyDate.today();
    const horizon = today.addDays(a["within"] as number);
    const rows: [PyDate, string, PyDict][] = [];
    for (const s of seats) {
      const [kp] = this.paths(s);
      for (const raw of this.load(kp)) {
        const it = item(raw);
        if (at(it, "status") !== "active" || !truthy(it["due"])) continue;
        const d = PyDate.fromisoformat(it["due"]);
        if (d.cmp(horizon) <= 0) rows.push([d, s, it]);
      }
    }
    rows.sort((x, y) => x[0].cmp(y[0]) || cmpStr(x[1], y[1]) || cmpStr(str(at(x[2], "id")), str(at(y[2], "id"))));
    for (const [d, s, it] of rows) {
      const tag = d.cmp(today) < 0 ? "OVERDUE" : "DUE";
      this.print(`${tag} ${d.isoformat()} [${str(it["id"])}] (${s}) ${str(at(it, "statement"))}`);
    }
    this.eprint(`-- ${rows.length} item(s) due by ${horizon.isoformat()} across ${seats.length} seat(s)`);
  }

  cmdValidate(a: Namespace): number {
    let total = 0;
    for (const s of truthy(a["seat"]) ? [a["seat"] as string] : this.jsonlSeats()) {
      const [kp, ap] = this.paths(s);
      const items = this.load(kp);
      const archive = this.load(ap);
      const [errs, warns] = this.validateItems(s, items, archive);
      for (const w of warns) this.print(`warn: ${w}`);
      for (const e of errs) this.print(`error: ${e}`);
      total += errs.length;
      this.print(`${s}: ${items.length} item(s), ${archive.length} archived, ${errs.length} error(s), `
        + `${warns.length} warning(s) [leak patterns: ${LEAK_PATTERN_SOURCE}]`);
    }
    return total ? 1 : 0;
  }

  // ---------- import-md ----------
  /** Move a seat's hand-written knowledge.md onto kn: one observed item per bullet, cited to the kept original. */
  cmdImportMd(a: Namespace) {
    const seat = a["seat"] as string;
    const source = a["source"] as string | null;
    if (source && this.cfgSeats().some((x) => x["name"] === seat)) mkdirSync(join(this.seats, seat), { recursive: true });
    const [kp, , mp] = this.paths(seat);
    if (this.load(kp).length) throw new PyExit(`kn: ${seat} already has knowledge.jsonl; import-md is only for a seat without one`);
    const keep = join(dirname(mp), PRE_KN);
    const [src, shown] = source ? [this.abs(source), pathStr(source)] : existsSync(keep) ? [keep, keep] : [mp, mp];
    if (!existsSync(src)) throw new PyExit(`kn: no ${shown} to import`);
    const text = universal(readFileSync(src, "utf8"));
    if ([GENERATED, GENERATED_SHIM, GENERATED_PLAIN].some((mark) => text.includes(mark))) throw new PyExit(`kn: ${shown} was generated by kn render; nothing to import`);
    const hits = findLeaks(text);
    if (hits.length) {
      for (const [label, where] of hits) this.eprint(`error: ${seat}: POSSIBLE SECRET (${label}) at ${where}; value not shown`);
      throw new PyExit(`kn: ${hits.length} validation error(s); nothing written`);
    }
    const [blocks, hdr] = parsePlainMd(text);
    if (!blocks.length) throw new PyExit(`kn: no bullets or paragraphs found in ${shown}`);
    const items: PyDict[] = [];
    const kinds = new Map<string, number>();
    let cut = 0;
    for (const b of blocks) {
      const [stmt, trunc] = clip(b.text);
      const kind = kindFor(b.head);
      const tags: string[] = ["import-md", ...(trunc ? ["import-truncated"] : [])];
      const sec = head(b.head.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), 40);
      if (sec) tags.push(`section:${sec}`);
      const it: PyDict = {
        id: this.nextId(seat, kind, items, []), kind, tier: "core", status: "active",
        statement: stmt, confidence: "observed", tags,
        citations: [{ type: "doc", ref: `seats/${seat}/${PRE_KN}:L${b.line}` }],
      };
      if (hdr) {
        it["as_of"] = hdr.date;
        it["verified_at"] = { sha: hdr.sha, date: hdr.date };
      }
      items.push(it);
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      if (trunc) cut++;
    }
    items.sort(byId);
    this.checkOrDie(seat, items, []);
    const summary = sortedStr(kinds.keys()).map((k) => `${k} ${kinds.get(k)}`).join(", ");
    if (a["dry_run"]) {
      this.print(`would import ${items.length} item(s) (${summary}); ${cut} truncated`);
      return;
    }
    if (realOrSelf(src) !== realOrSelf(keep)) writeTextAtomic(keep, text);
    this.dump(kp, items);
    this.render(seat);
    this.print(`imported ${items.length} item(s) (${summary}); ${cut} truncated (tag import-truncated: rewrite them); `
      + `original kept as seats/${seat}/${PRE_KN}`);
  }
}

const VERIFIED_HDR = pyRe(String.raw`verified @ [^\s:]+:([0-9a-f]{7,40}) on (\d{4}-\d{2}-\d{2})`);
const H1 = pyRe(String.raw`^#\s`);
const HN = pyRe(String.raw`^#{2,6}\s`);
const BULLET = pyRe(String.raw`^([-*+]|\d+[.)])\s+(.*)`);
const WS_RUN = pyRe(String.raw`\s+`, "g");

interface Block {
  line: number;
  head: string;
  text: string;
}

/** Items from a hand-written knowledge.md (one per top-level bullet or paragraph) and its `verified @` header. */
function parsePlainMd(text: string): [Block[], { sha: string; date: string } | null] {
  let hdr: { sha: string; date: string } | null = null;
  const out: Block[] = [];
  let hd = "";
  let cur: Block | null = null;
  const flush = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  splitlines(text).forEach((raw, i) => {
    const line = rstrip(raw);
    const s = strip(line);
    const m = VERIFIED_HDR.exec(s);
    if (m && !out.length && cur === null) {
      hdr ??= { sha: m[1], date: m[2] };
      return;
    }
    if (!s || s.startsWith("> ") || s === ">" || H1.test(s) || s.startsWith("<!--")) {
      flush();
      return;
    }
    if (HN.test(s)) {
      flush();
      hd = strip(s.replace(/^#+/, ""));
      return;
    }
    const bullet = BULLET.exec(s);
    const indent = len(line) - len(lstrip(line));
    if (bullet && indent < 2) {
      flush();
      cur = { line: i + 1, head: hd, text: strip(bullet[2]) };
    } else if (cur !== null) {
      (cur as Block).text += (bullet ? "; " : " ") + strip(bullet ? bullet[2] : s);
    } else {
      cur = { line: i + 1, head: hd, text: s };
    }
  });
  flush();
  return [out, hdr];
}

function kindFor(hd: string): string {
  const h = hd.toLowerCase();
  return HEADING_KIND.find(([k]) => h.includes(k))?.[1] ?? "fact";
}

function clip(text: string): [string, boolean] {
  text = strip(text.replace(WS_RUN, " "));
  if (len(text) <= MAX_STATEMENT) return [text, false];
  const h = head(text, MAX_STATEMENT - 1);
  const sp = h.lastIndexOf(" ");
  return [(sp >= 0 ? h.slice(0, sp) : h).replace(/[,;:]+$/, "") + "…", true];
}

export interface KnResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Whether a seat's store would be read and accepted by the next write, if its two files held these texts. Writes nothing. */
export function storeValid(io: KnIO, seat: string, active: string, archive: string): boolean {
  try {
    const kn = new Kn(io), [kp, ap] = kn.paths(seat);
    return !kn.validateItems(seat, kn.parseItems(active, kp), kn.parseItems(archive, ap))[0].length;
  } catch (e) {
    if (e instanceof PyExit || e instanceof PyCrash) return false;
    throw e;
  }
}

/** `kn <argv>`, with an exit or an uncaught exception as the exit code. */
export function knMain(argv: readonly string[], io: KnIO): KnResult {
  let kn: Kn | undefined;
  try {
    kn = new Kn(io); // team.toml is read before argv is parsed
    const k = kn;
    const a = parseArgs(KN_ARGSPEC, argv);
    const cmd = a["cmd"] as string;
    const fns: Record<string, (a: Namespace) => number | void> = {
      add: (x) => k.cmdAdd(x), update: (x) => k.cmdUpdate(x), supersede: (x) => k.cmdSupersede(x),
      retire: (x) => k.cmdRetire(x), archive: (x) => k.cmdArchive(x), render: (x) => k.cmdRender(x),
      query: (x) => k.cmdQuery(x), stale: (x) => k.cmdStale(x), due: (x) => k.cmdDue(x),
      "import-md": (x) => k.cmdImportMd(x), validate: (x) => k.cmdValidate(x),
    };
    let code: number | void;
    if (WRITERS.has(cmd)) {
      const lock = new StoreLock(k.team);
      lock.acquire(); // load -> check -> dump happens inside one lock
      try {
        code = fns[cmd](a);
      } finally {
        lock.release();
      }
    } else code = fns[cmd](a);
    return { code: code ?? 0, stdout: k.out, stderr: k.err };
  } catch (e) {
    const out = kn?.out ?? "";
    const err = kn?.err ?? "";
    if (e instanceof ArgparseExit) return { code: e.code, stdout: out + e.stdout, stderr: err + e.stderr };
    if (e instanceof PyExit) return { code: e.code, stdout: out, stderr: err + e.message + "\n" };
    if (e instanceof PyCrash) return { code: 1, stdout: out, stderr: err + e.stderr };
    throw e;
  }
}
