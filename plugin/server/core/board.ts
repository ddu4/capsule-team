// The board (assign, close, decision, rows, check). Its files are ones that other tools read, so their form is fixed:
// .team/board.md, team.toml, team.local.json (kn_at: each open assignment's knowledge baseline).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { writeTextAtomic } from "./kn.ts";

export const TYPES = ["consult", "task", "review", "incident", "request", "maintenance", "contract-change", "fyi"] as const;
export type AssignmentType = (typeof TYPES)[number];
export type Row = { id: string; type: string; seat: string; summary: string; status: string; links: string };
export type SeatConfig = { name: string; role?: string; prefix?: string; owns?: string[]; model?: string; /** Reasoning effort, known only for a clone. */ thinking?: string; staffing?: string; about?: string; subject?: string; deactivating?: boolean; kind?: string; /** May bring the supervisor work from outside. */ brings_work?: boolean; /** A temporary copy of this member, for one assignment. */ copyOf?: string };
/** `assignment` is missing only if the start of the copy was cut short. `worktree`: the folder of its own git worktree, if it works in one. `model` and `thinking`: what it was started on; without them it takes its member's. `into` marks a clone that Capsule gave a worktree: the branch it started from, on `branch` in `workspace`; `ready` once its setup was done; `reported`: its branch tip when it last reported done, missing before. */
export type Copy = { of: string; assignment?: string; worktree?: string; model?: string; thinking?: string; into?: string; workspace?: string; branch?: string; ready?: boolean; reported?: string };
/** A clone that is gone, by its assignment: whose it was and its chat. */
export type GoneClone = { of: string; agent?: string };
export type TeamConfig = { team: { name: string; goal?: string; [k: string]: unknown }; models?: Record<string, string>; seat?: SeatConfig[] };
export type Local = { supervisor?: string; seats?: Record<string, string>; kn_at?: Record<string, string>; copies?: Record<string, Copy>; gone_clones?: Record<string, GoneClone>; [k: string]: unknown };

export class BoardError extends Error {}
const die = (message: string): never => { throw new BoardError(message); };
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A row is closed when its status starts with one of these.
export const isClosedStatus = (status: string) => ["done", "closed", "cancelled"].some((x) => status.toLowerCase().startsWith(x));
const FINAL = ["done", "cancelled", "canceled", "dropped", "abandoned", "superseded", "closed", "wontfix"];

// ---------- markdown tables ----------
const cell = (s: string) => s.split(/\s+/).filter(Boolean).join(" ").replaceAll("|", "\\|");
const splitRow = (line: string) => line.trim().replace(/^\|+|\|+$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
const lines = (path: string) => {
  const all = readFileSync(path, "utf8").replace(/\r\n?/g, "\n").split("\n");
  if (all.at(-1) === "") all.pop();
  return all;
};

function tableRows(all: string[], heading: string): number[] {
  const start = all.findIndex((l) => l.startsWith("## ") && l.slice(3).trim().toLowerCase().startsWith(heading.toLowerCase()));
  if (start < 0) die(`no '## ${heading}' section`);
  const rows: number[] = [];
  for (let i = start + 1; i < all.length && !all[i].startsWith("## "); i++) if (all[i].startsWith("|")) rows.push(i);
  if (rows.length < 2) die(`'## ${heading}' has no table header`);
  return rows;
}

export class Board {
  readonly team: string;
  readonly path: string;
  readonly lockSeconds: number;
  constructor(root: string, lockSeconds = 15) {
    this.team = join(root, ".team");
    this.path = join(this.team, "board.md");
    this.lockSeconds = lockSeconds;
  }

  config(): TeamConfig {
    const file = join(this.team, "team.toml");
    if (!existsSync(file)) die(`no ${file}`);
    try {
      return parseToml(readFileSync(file, "utf8")) as TeamConfig;
    } catch (e) {
      return die(`team.toml: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  /** The members that team.toml names. */
  members(): SeatConfig[] {
    // The product member owns no product folders, whatever a hand-written team.toml says.
    return (this.config().seat ?? []).filter((s) => s.name).map((s) => (s.kind === "product" ? { ...s, owns: [] } : s));
  }
  /** Everyone who can hold an assignment: the members, then the temporary copies of them. */
  seats(): SeatConfig[] {
    const members = this.members();
    return [...members, ...Object.entries(this.copies()).flatMap(([name, c]) => {
      const of = members.find((m) => m.name === c.of);
      return of && !members.some((m) => m.name === name) ? [{ ...of, name, copyOf: of.name, model: c.model ?? of.model, thinking: c.thinking, prefix: undefined, staffing: undefined, deactivating: undefined }] : [];
    })];
  }
  copies(): Record<string, Copy> {
    return this.local().copies ?? {};
  }

  local(): Local {
    const file = join(this.team, "team.local.json");
    if (!existsSync(file)) return {};
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) die("team.local.json is not an object");
    return value as Local;
  }
  /** Changes team.local.json under the team lock. */
  updateLocal(change: (local: Local) => void) {
    this.withLock(() => this.editLocal(change));
  }
  private editLocal(change: (local: Local) => void) {
    const local = this.local();
    change(local);
    writeTextAtomic(join(this.team, "team.local.json"), JSON.stringify(local, null, 1) + "\n");
  }

  withLock<T>(fn: () => T): T {
    const lock = new TeamLock(this.team, this.lockSeconds).acquire();
    try {
      return fn();
    } finally {
      lock.release();
    }
  }

  private appendRow(heading: string, cells: string[]) {
    const all = lines(this.path);
    const rows = tableRows(all, heading);
    all.splice(rows[rows.length - 1] + 1, 0, "| " + cells.map(cell).join(" | ") + " |");
    writeTextAtomic(this.path, all.join("\n") + "\n");
  }

  rows(): Row[] {
    if (!existsSync(this.path)) return [];
    const all = lines(this.path);
    const at = tableRows(all, "Assignments");
    const head = splitRow(all[at[0]]).map((h) => h.toLowerCase());
    return at.slice(2).map((i) => {
      const c = splitRow(all[i]);
      return Object.fromEntries(head.map((h, j) => [h, (c[j] ?? "").replaceAll("\\|", "|")])) as Row;
    });
  }
  open(): Row[] {
    return this.rows().filter((r) => !isClosedStatus(r.status));
  }
  /** The Decisions table, oldest first; empty if the board has none. */
  decisions(): { at: string; decision: string; why: string; by: string }[] {
    if (!existsSync(this.path)) return [];
    const all = lines(this.path);
    let at: number[];
    try { at = tableRows(all, "Decisions"); } catch { return []; }
    return at.slice(2).map((i) => { const [at = "", decision = "", why = "", by = ""] = splitRow(all[i]).map((c) => c.replaceAll("\\|", "|")); return { at, decision, why, by }; });
  }

  /** Fingerprint of a seat's knowledge, so a close can tell whether anything was recorded. */
  knState(seat: string): string | null {
    const dir = join(this.team, "seats", seat);
    // A copy keeps no knowledge of its own, and what it adds to its member's is not the member's work.
    if (seat === "supervisor" || this.copies()[seat] || !existsSync(dir)) return null;
    const file = join(dir, "knowledge.jsonl");
    const own = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => !l.includes('"from-copy"')).join("\n") : "";
    return own.trim() ? createHash("sha256").update(own).digest("hex").slice(0, 16) : "none";
  }

  assign(a: { type: AssignmentType; seat: string; summary: string; links?: string }): string {
    if (a.seat !== "supervisor" && !this.seats().some((s) => s.name === a.seat)) die(`unknown seat '${a.seat}' (team.toml)`);
    return this.withLock(() => {
      const nums = this.rows().map((r) => /^A-(\d+)$/.exec(r.id)).filter((m) => m !== null).map((m) => Number(m[1]));
      const id = `A-${String(nums.length ? Math.max(...nums) + 1 : 1).padStart(3, "0")}`;
      const state = this.knState(a.seat);
      this.appendRow("Assignments", [id, a.type, a.seat, a.summary, "open", a.links ?? ""]);
      if (state !== null) this.editLocal((l) => { (l.kn_at ??= {})[id] = state; });
      return id;
    });
  }

  /** Sets a row's status. A done seat assignment needs the seat's knowledge changed, or a reason why it did not. */
  close(id: string, status: string, o: { links?: string; knowledge?: string; type?: string; seat?: string; summary?: string } = {}) {
    this.withLock(() => {
      const all = lines(this.path);
      const at = tableRows(all, "Assignments");
      const i = at.slice(2).find((n) => splitRow(all[n])[0] === id) ?? die(`no row '${id}' in '## Assignments'`);
      const head = splitRow(all[at[0]]).map((h) => h.toLowerCase());
      const c = splitRow(all[i]);
      while (c.length < head.length) c.push("");
      const col = (name: string) => head.indexOf(name);
      const seat = c[col("seat")];
      const base = this.local().kn_at?.[id];
      const word = /^[a-z-]+/.exec(status.trim().toLowerCase())?.[0] ?? "";
      if (word === "done" && c[col("type")] !== "fyi" && !o.knowledge && base !== undefined && this.knState(seat) === base) {
        die(`${id}: ${seat}'s knowledge has not changed since it was assigned. Ask the seat to record what it learned, `
          + 'or close with knowledge "unchanged: <why>" (e.g. a quick query that taught nothing durable).');
      }
      c[col("status")] = cell(status);
      if (o.type) c[col("type")] = cell(o.type);
      if (o.seat) c[col("seat")] = cell(o.seat);
      if (o.summary) c[col("summary")] = cell(o.summary);
      if (o.links || o.knowledge) {
        c[col("links")] = [o.links ? cell(o.links) : c[col("links")], o.knowledge ? cell(`kn: ${o.knowledge}`) : ""].filter(Boolean).join("; ");
      }
      all[i] = "| " + c.join(" | ") + " |";
      writeTextAtomic(this.path, all.join("\n") + "\n");
      // The order of closing, which the rows do not keep: the view shows the latest finished first.
      if (isClosedStatus(status)) this.editLocal((l) => { l.closed_order = [...((l.closed_order as string[] | undefined) ?? []).filter((x) => x !== id), id].slice(-20); });
      if (FINAL.includes(word) && base !== undefined) this.editLocal((l) => { delete l.kn_at![id]; });
    });
  }

  decision(text: string, why: string, by = "supervisor") {
    this.withLock(() => this.appendRow("Decisions", [new Date().toLocaleDateString("sv"), text, why, by]));
  }

  /** Problems in team.toml and the board tables, as plain sentences. */
  check(): string[] {
    const errs: string[] = [];
    const c = this.config();
    if (!c.team?.name) errs.push("[team].name missing");
    const names = new Set<string>(), prefixes = new Set<string>();
    for (const s of c.seat ?? []) {
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(s.name ?? "")) errs.push(`seat name '${s.name}' must be lowercase kebab-case`);
      if (names.has(s.name)) errs.push(`duplicate seat '${s.name}'`);
      names.add(s.name);
      if (s.prefix !== undefined && !/^[A-Z]{2,5}$/.test(s.prefix)) errs.push(`seat ${s.name}: prefix '${s.prefix}' must be 2-5 capital letters`);
      if (s.prefix !== undefined && prefixes.has(s.prefix)) errs.push(`seat ${s.name}: duplicate prefix '${s.prefix}'`);
      if (s.prefix !== undefined) prefixes.add(s.prefix);
      if (s.owns !== undefined && !(Array.isArray(s.owns) && s.owns.every((o) => typeof o === "string"))) errs.push(`seat ${s.name}: owns must be a list of globs`);
    }
    if (!existsSync(this.path)) return [...errs, "no board.md"];
    const all = lines(this.path);
    for (const heading of ["Assignments", "Decisions"]) {
      try {
        const at = tableRows(all, heading);
        const width = splitRow(all[at[0]]).length;
        for (const i of at.slice(2)) {
          const n = splitRow(all[i]).length;
          if (n !== width) errs.push(`board.md '## ${heading}' line ${i + 1}: ${n} cells, header has ${width}`);
        }
      } catch (e) {
        errs.push(`board.md: ${(e as Error).message}`);
      }
    }
    return errs;
  }
}

/** A mkdir lock, which other tools that write the same team use too. */
export class TeamLock {
  readonly path: string;
  readonly timeout: number;
  constructor(teamDir: string, timeout = 15) {
    this.path = join(teamDir, ".lock");
    this.timeout = timeout;
  }

  /** True only when the recorded pid is gone; no pid file yet, or a pid we may not signal, counts as live. */
  stale(): boolean {
    try {
      const pid = readFileSync(join(this.path, "pid"), "utf8").trim();
      if (!/^\d+$/.test(pid)) return false;
      process.kill(Number(pid), 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  // Removes a dead owner's lock under a second mkdir guard, re-checked under it.
  private reclaim() {
    const guard = this.path + ".reclaim";
    try {
      mkdirSync(guard);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(guard).mtimeMs > 10_000) rmdirSync(guard);
      } catch { /* already gone */ }
      sleep(10);
      return;
    }
    try {
      if (this.stale()) rmSync(this.path, { recursive: true, force: true });
    } finally {
      rmdirSync(guard);
    }
  }

  acquire(): this {
    const end = Date.now() + this.timeout * 1000;
    for (;;) {
      try {
        mkdirSync(this.path);
        writeFileSync(join(this.path, "pid"), String(process.pid));
        return this;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        if (this.stale()) this.reclaim();
        else sleep(100);
        if (Date.now() > end && existsSync(this.path)) {
          throw new BoardError(`locked by another writer (${this.path}); remove it if no team is running`);
        }
      }
    }
  }

  release() {
    rmSync(this.path, { recursive: true, force: true });
  }
}
