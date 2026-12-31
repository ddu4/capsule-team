// Signals: facts counted without a model, put in front of the supervisor at the right moment. The deciding part is signal-rules.ts; here the facts are gathered,
// what was told is recorded, and messages go out. State: .team/run/signals.json, optional. A team without it works as before.
import type { PaseoApi } from "@getpaseo/client";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Approvals } from "./approvals.ts";
import { waitsOf } from "./approvals.ts";
import { beforeReport, causeEntries } from "./causes.ts";
import type { Compactor } from "./compaction.ts";
import { isClosedStatus, type Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { findingsPath, gateState } from "./gates.ts";
import { gitIn, madeSince, reflogLength } from "./git.ts";
import { inGit, isOwnMessage } from "./instructions.ts";
import { readPage } from "./timeline.ts";
import { leaks } from "./knowledge.ts";
import { skillLine } from "./skills.ts";
import { detect, due, fit, limitsOf, rearm, said, type Call, type Facts, type Limits, type Name, type Signal } from "./signal-rules.ts";
import { agentOf, unreported, workOf } from "./team.ts";
import { readWatch } from "./watch.ts";

type Sent = { signal: Name; about: string[]; at: string; text: string; followed?: string };
type State = { told: Record<string, string>; sent: Sent[]; counts: Partial<Record<Name, { sent: number; followed: number }>>; pending: Signal[]; /** Wakes on their way, not yet told. */ waking: Signal[] };
const KEPT = 50;
const LABEL: Record<Name, string> = { stuck: "stuck", silent: "no sign of life", changed: "review changed files", back: "comes back", unclosed: "not closed" };
const wakeText = (s: Signal) => `Capsule signal: ${said(s)}`;

const file = (root: string) => join(root, ".team", "run", "signals.json");
/** What could not be saved, so that it is not told again while the plugin runs. */
const unsaved = new Map<string, State>();
function read(root: string): State {
  const kept = unsaved.get(root);
  if (kept) return structuredClone(kept);
  let saved: Partial<State> = {};
  try { saved = JSON.parse(readFileSync(file(root), "utf8")) ?? {}; } catch { /* none yet, or not readable: nothing was told */ }
  return { told: saved.told ?? {}, sent: saved.sent ?? [], counts: saved.counts ?? {}, pending: saved.pending ?? [], waking: saved.waking ?? [] };
}
/** Never throws: the work that a signal rides on was done, and must not be taken back for this. */
function save(root: string, change: (s: State) => void) {
  try {
    const state = read(root);
    change(state);
    try {
      mkdirSync(dirname(file(root)), { recursive: true });
      writeTextAtomic(file(root), JSON.stringify(state));
      unsaved.delete(root);
    } catch (e) {
      unsaved.set(root, state);
      throw e;
    }
  } catch (e) {
    console.error("[capsule] signals could not be saved:", e);
  }
}

export const limitsFor = (board: Board): Limits => limitsOf((board.config() as { signals?: unknown }).signals);
/** Text that somebody else wrote, safe to show. */
const quote = (s: string) => (leaks(s).length ? "(left out: it looks like it holds a secret)" : s.replace(/\s+/g, " ").trim().slice(0, 80));

/** After the message went out. */
function record(root: string, signals: readonly Signal[]) {
  save(root, (s) => {
    for (const x of signals) {
      s.told[x.key] = x.mark;
      s.sent = [...s.sent, { signal: x.signal, about: x.about, at: new Date().toISOString(), text: x.text }];
      // What nothing has followed stays, so that a late action still counts for it.
      s.sent = s.sent.filter((e, i) => !e.followed || i >= s.sent.length - KEPT);
      const n = (s.counts[x.signal] ??= { sent: 0, followed: 0 });
      n.sent++;
      s.pending = s.pending.filter((p) => p.key !== x.key || p.mark !== x.mark);
      s.waking = s.waking.filter((p) => p.key !== x.key);
    }
  });
}

/** A message to the supervisor went out: the wakes in it count as told now, also those that waited for a compaction. */
export function delivered(root: string, text: string) {
  const out = read(root).waking.filter((s) => text.includes(wakeText(s)));
  if (out.length) record(root, out);
}

const TEXT = /<command (?:started in background with shellId: ([^\s>]+)>|with shellId: (\S+) is still running)|<shellId: (\S+) completed|<command with id: (\S+) stopped/;

type Item = { type: string; callId?: string; clientMessageId?: string; name?: string; mcp?: { tool?: string }; metadata?: { title?: string }; status?: string; detail?: Record<string, unknown>; text?: string };

const PATCHED = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
/** The files an edit names. Without a path in the request Paseo puts the tool's name ("apply_patch") where the path goes: then only the patch's own headers
 * count. `newString` is the file's new text, not the patch, so it is not read. */
function pathsOf(item: Item): string[] {
  const d = item.detail ?? {};
  if (d.type !== "edit" && d.type !== "write") return [];
  const path = String(d.filePath ?? "");
  if (path && path !== "apply_patch" && path !== item.metadata?.title) return [path];
  return typeof d.unifiedDiff === "string" ? [...d.unifiedDiff.matchAll(PATCHED)].map((m) => m[1].trim()) : [];
}

/** The tool calls after `since`, in the order they started, one per call with its latest result. The canonical timeline keeps the start of each call. */
export async function readCalls(paseo: PaseoApi, agentId: string, since: number | string): Promise<Call[]> {
  const page = await readPage(paseo.agents.ref(agentId).timeline, { direction: "tail", limit: 400, projection: "canonical" }).catch(() => null);
  const found = new Map<string, Call>();
  // A string: everything after the first message that holds it.
  let open = typeof since === "number";
  for (const entry of page?.entries ?? []) {
    const item = entry.item as Item, at = Date.parse(entry.timestamp);
    if (!open && item.type === "user_message" && item.text?.includes(since as string)) open = true;
    // A compaction that is under way is work that shows nothing else.
    if (open && item.type === "compaction") {
      if (item.status === "loading") found.set("compaction", { id: "compaction", tool: "compaction", start: at, failed: false });
      else found.delete("compaction");
    }
    if (!open || item.type !== "tool_call" || !item.callId) continue;
    const d = item.detail ?? {};
    const reading = d.filePath === "Reading shell output";
    const was = found.get(item.callId);
    const running = item.status === "running";
    const output = d.type === "shell" ? d.output : reading ? d.content : d.type === "plain_text" ? d.text : "";
    const m = typeof output === "string" ? TEXT.exec(output.slice(-300)) : null;
    const paths = pathsOf(item);
    found.set(item.callId, {
      id: item.callId, tool: item.mcp?.tool ?? item.name ?? "?", start: was ? Math.min(was.start, at) : at, ...(running ? {} : { end: Math.max(was?.end ?? at, at) }), failed: item.status === "failed",
      ...(d.type === "shell" ? { command: String(d.command) } : was?.command !== undefined ? { command: was.command } : {}),
      ...(m ? { shell: m[1] ?? m[2] ?? m[3] ?? m[4], open: !!(m[1] ?? m[2]) } : {}), ...(reading ? { reading: true } : {}), ...(paths.length ? { paths } : {}),
    });
  }
  return [...found.values()].filter((c) => typeof since === "string" || c.start >= since - 5_000);
}

/**
 * Whether the member was only asked the same again: the timeline shows the call `since`, then the asking call `now`, no other call after `since`,
 * and no message but Capsule's own after `since` or in Paseo's queue. False also where that cannot be told: a page without the asking call may
 * lack what ran before it too.
 */
export async function nothingSince(paseo: PaseoApi, agentId: string, since: string, now: string): Promise<boolean> {
  const ref = paseo.agents.ref(agentId);
  try {
    const wrote = async () => (await ref.refresh())?.agent.lastUserMessageAt;
    const first = await wrote();
    // A message that arrives during a look calls for another one, which has to show it.
    for (let before = first, look = 0; look < 3; look++) {
      const entries = (await readPage(ref.timeline, { direction: "tail", limit: 400, projection: "canonical" })).entries;
      const from = entries.findIndex((e) => (e.item as Item).type === "tool_call" && (e.item as Item).callId === since);
      if (from < 0) return false;
      const after = entries.slice(from + 1).map((e) => ({ ...(e.item as Item), at: Date.parse(e.timestamp) }));
      const calls = [since, ...after.flatMap((i) => (i.type === "tool_call" && i.callId ? [i.callId] : []))];
      const messages = after.filter((i) => i.type === "user_message");
      if (!calls.includes(now) || calls.some((id) => id !== since && id !== now) || !messages.every((i) => isOwnMessage(i.clientMessageId))) return false;
      // A message to a member at work may wait in the queue, which is read after the timeline.
      if (!(await ref.queue.list()).items.every((i) => isOwnMessage(i.id))) return false;
      const last = await wrote();
      if (last === before) return before === first || messages.some((i) => i.at > (first ? Date.parse(first) : 0));
      before = last;
    }
    return false;
  } catch { return false; }
}

/** What the board and the files say, without the timeline. */
function boardFacts(board: Board, root: string, now: number): Facts {
  const rows = board.rows(), gates = gateState(board), causes = causeEntries(board);
  const reviewing = new Set(rows.filter((r) => r.type === "review" || r.type === "consult").map((r) => r.id));
  const counted = rows.filter((r) => r.type !== "fyi" && r.seat !== "supervisor" && !reviewing.has(r.id) && !/^cancelled/.test(r.status));
  const returns = counted.map((r) => {
    // A follow-up before any report only changes the request: the work has not come back.
    const follow = causes.filter((e) => e.assignment === r.id && e.by === "supervisor" && e.revision > 1);
    const early = follow.filter(beforeReport).length;
    const linked = causes.filter((e) => e.of === r.id && e.cause === "first" && !reviewing.has(e.assignment));
    const rounds = workOf(board, r.id).revision - 1 - early - follow.filter((e) => e.cause === "answer" && !beforeReport(e)).length;
    // A stopped gate's findings are a return too, though no new revision went to the author for them.
    // A follow-up starts the gate over, so the rounds that stopped it are counted as they happen; an older gate only shows its present one.
    const g = gates.gates[r.id], stops = Math.max(g?.stops ?? 0, new Set(g?.settled?.items.map((i) => i.step)).size + (g?.stop ? 1 : 0));
    const open = !isClosedStatus(r.status) || linked.some((e) => !isClosedStatus(rows.find((x) => x.id === e.assignment)?.status ?? "done"));
    // The notice of a stopped gate has said that it keeps coming back.
    const said = !!g?.stop && !follow.length && !linked.length;
    return { id: r.id, times: rounds + stops + linked.length, open, said };
  });
  // What waits in a gate is not "reported".
  const unclosed = rows.filter((r) => r.status === "reported" && r.seat !== "supervisor").flatMap((r) => {
    try { return [{ id: r.id, since: statSync(join(board.team, "out", `${r.id}-${r.seat}.md`)).mtimeMs }]; } catch { return []; }
  });
  return { now, returns, unclosed };
}

/** The signals that are due from the board, those found at a review's report included. */
function boardDue(board: Board, root: string, now = Date.now()) {
  const limits = limitsFor(board), facts = boardFacts(board, root, now), state = read(root);
  const told = rearm(facts, limits, state.told);
  if (told !== state.told) save(root, (s) => { s.told = told; });
  const fresh = due(detect(facts, limits, quote), told);
  return [...state.pending.filter((p) => told[p.key] !== p.mark), ...fresh];
}

/** The lines for the end of a message the supervisor gets anyway. Call `sent` once it went out: only then does it count as told. */
export function attach(board: Board, root: string): { text: string; sent: () => void } {
  const nothing = { text: "", sent: () => {} };
  try {
    const { taken, text } = fit(boardDue(board, root));
    return taken.length ? { text: [text, skillLine(board, "unblock")].filter(Boolean).join("\n"), sent: () => record(root, taken) } : nothing;
  } catch (e) {
    console.error("[capsule] signals failed:", e);
    return nothing;
  }
}

/** Signals that were found when something happened and wait for a message to ride on. */
export const waiting = (root: string) => read(root).pending;

/** The turn a seat is in: when it started, how long the reflog was then, and the assignments it was open for or has reported since. Kept in memory only and
 * dropped when the turn ends: a turn whose start was not seen is unknown, and an older turn's note can never pass for it. */
const turns = new Map<string, { at: number; reflog?: number; handled: string[] }>();
const turnKey = (root: string, agentId: string) => `${root}\n${agentId}`;
export const noteTurn = (root: string, agentId: string, open: string[]) => void turns.set(turnKey(root, agentId), { at: Date.now(), reflog: reflogLength(root), handled: open });
export const noteReport = (root: string, agentId: string, id: string) => void turns.get(turnKey(root, agentId))?.handled.push(id);
export const endTurn = (root: string, agentId: string) => void turns.delete(turnKey(root, agentId));

/** At the report of a review or consult: what it changed or committed for this revision, in the turn that reports it. Nothing if that turn is unknown or also
 * handled another assignment: rather miss a change than blame a review for other work. Capsule's own files and the findings file it handed in are not counted. */
export async function noteChanges(paseo: PaseoApi, board: Board, root: string, o: { id: string; member: string; type: string; agentId: string; of?: string; findings?: string;
  /** By call: the files of the edits that were allowed, for calls whose timeline entry names none. */ allowed?: ReadonlyMap<string, ReadonlySet<string>> }) {
  const { revision } = workOf(board, o.id), turn = turns.get(turnKey(root, o.agentId));
  if (!turn || [...turn.handled, ...unreported(board, o.member).map((r) => r.id)].some((id) => id !== o.id)) return;
  const local = (p: string) => relative(root, resolve(root, p)).replace(/\\/g, "/");
  const given = o.findings ? findingsPath(board, o.findings.trim()) : undefined;
  const reports = new Set(board.rows().map((r) => `.team/out/${r.id}-${r.seat}.md`));
  const own = (p: string) => p.startsWith("../") || isAbsolute(p) || p === given || reports.has(p) || /^\.team\/(board\.md$|team\.local\.json$|seats\/|run\/|out\/A-\d+-(?:review|check)-[^/]+-text\d+\.md$)/.test(p);
  const calls = await readCalls(paseo, o.agentId, `[assignment: ${o.id} r${revision}]`);
  const edited = calls.filter((c) => c.end !== undefined && !c.failed && c.start >= turn.at).flatMap((c) => [...(c.paths ?? []), ...(o.allowed?.get(c.id) ?? [])]).map(local);
  const committed = madeSince(root, o.member, turn.reflog).flatMap((h) => gitIn(root, "show", "--name-only", "--format=", h)?.split("\n").filter(Boolean) ?? []);
  const mine = [...new Set([...edited, ...committed])].filter((f) => !own(f));
  // Scratch files that git ignores are nobody's work. Capsule's folder is ignored too, but what a review writes there counts.
  const ignored = new Set(mine.length ? gitIn(root, "-c", "core.quotePath=false", "check-ignore", "--", ...mine)?.split("\n") : []);
  const files = mine.filter((f) => !ignored.has(f) || f.startsWith(".team/"));
  if (!files.length) return;
  const [signal] = detect({ now: Date.now(), changed: [{ id: o.id, member: o.member, type: o.type, revision, files: files.map(quote), of: o.of, git: inGit(root) }] }, limitsFor(board));
  if (!signal) return;
  save(root, (s) => { if (s.told[signal.key] !== signal.mark) s.pending = [...s.pending.filter((p) => p.key !== signal.key), signal]; });
}

/** Looks come every half minute. A longer gap than this adds nothing to a member's silence: the computer may have slept. */
const STEP = 60_000;
/** By member: what was last seen of it, when it was looked at, and how long it has been silent. In memory only: after a restart the count starts over. */
const silences = new Map<string, { sign: string; at: number; ms: number }>();
/** The sign of life is the agent's `updatedAt`, which Paseo moves with every piece of the answer, every tool update and every token count. */
function silence(key: string, sign: string, busy: boolean, now: number) {
  const was = silences.get(key);
  const gap = was ? now - was.at : 0;
  const ms = !busy && was?.sign === sign ? was.ms + (gap > STEP ? 0 : gap) : 0;
  silences.set(key, { sign, at: now, ms });
  return { ms, since: sign };
}

/** Seats that are inside a turn, and what their timeline says. */
async function members(paseo: PaseoApi, board: Board, root: string, approvals: Approvals, compactor: Compactor, now: number) {
  const local = board.local(), { ranAt } = readWatch(root);
  const ids: [string, boolean, string | undefined][] = [["supervisor", true, local.supervisor], ...board.seats().map((s) => [s.name, false, local.seats?.[s.name]] as [string, boolean, string | undefined])];
  const asking = approvals.pending(root);
  return (await Promise.all(ids.map(async ([name, supervisor, id]) => {
    // Without a recorded start of the turn, an older call could pass for one that is running now.
    const turn = id ? ranAt?.[id] : undefined;
    if (!id || !turn || compactor.occupied(id) || approvals.reported.has(id)) return [];
    const agent = await agentOf(paseo, id);
    if (!agent || agent.archivedAt || agent.status !== "running") return [];
    const mine = asking.filter((a) => a.agentId === id);
    const waits = [...waitsOf(root, name), ...mine.map((a) => [a.since, now] as [number, number])];
    const waiting = !!mine.length || !!agent.pendingPermissions?.length, calls = await readCalls(paseo, id, turn);
    const silent = silence(turnKey(root, id), `${turn} ${agent.updatedAt}`, waiting || calls.some((c) => c.end === undefined), now);
    return [{ name, supervisor, turn, waits, asking: waiting, calls, silent }];
  }))).flat();
}

/** The look of every half minute: a stuck or silent seat is the supervisor's to hear about, in its own message.
 * Returns the supervisor's own silence, which only the user can be told. */
export async function lookForStuck(paseo: PaseoApi, board: Board, root: string, approvals: Approvals, compactor: Compactor, now = Date.now()): Promise<Signal | undefined> {
  const limits = limitsFor(board), supervisor = board.local().supervisor;
  if (!supervisor || compactor.occupied(supervisor) || (!limits.command_minutes && !limits.failures && !limits.silent_minutes)) return;
  const found = detect({ now, members: await members(paseo, board, root, approvals, compactor, now) }, limits, quote);
  for (const s of due(found, read(root).told)) {
    // The page shows the supervisor's own.
    if (s.level !== "wake") continue;
    save(root, (st) => { st.waking = [...st.waking.filter((w) => w.key !== s.key), s]; });
    await compactor.wake(paseo, supervisor, [wakeText(s), skillLine(board, "unblock")].filter(Boolean).join("\n"));
  }
  return found.find((s) => s.signal === "silent" && s.level === "page");
}

/** The supervisor did something: it follows every signal about the same subject that nothing has followed yet. */
export function acted(root: string, what: "closed" | "cancelled" | "follow-up" | "new assignment", ids: readonly (string | undefined)[]) {
  try {
    // A normal close is what happens anyway: it says nothing about a review's changes or a stuck member.
    const hit = (s: Sent) => !s.followed && s.about.some((a) => ids.includes(a)) && !(what === "closed" && (s.signal === "changed" || s.signal === "stuck" || s.signal === "silent"));
    if (!read(root).sent.some(hit)) return;
    save(root, (state) => {
      for (const s of state.sent) if (hit(s)) {
        s.followed = `${what} ${ids[0]}`;
        const n = state.counts[s.signal];
        if (n) n.followed++;
      }
    });
  } catch (e) {
    console.error("[capsule] signals failed:", e);
  }
}

/** For the Team view: how often each signal was sent and how often something followed, and the latest ones. */
export function sentLines(root: string, now = Date.now()): string[] {
  const { counts, sent } = read(root);
  if (!sent.length) return [];
  const ago = (at: string) => { const m = Math.max(1, Math.round((now - Date.parse(at)) / 60_000)); return m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  return [
    `In all: ${Object.entries(counts).map(([n, c]) => `${LABEL[n as Name]} ${c.sent} sent, ${c.followed} followed`).join("; ")}`,
    ...sent.slice(-5).reverse().map((s) => `${ago(s.at)}, ${LABEL[s.signal]} (${s.about.join(", ")}), ${s.followed ? `followed: ${s.followed}` : "nothing followed yet"}`),
  ];
}
