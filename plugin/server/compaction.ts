// Compacts a member with a cheap model just before the plugin wakes it. Every step is confirmed in the session's own event log.
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { createHostClient } from "@getpaseo/client/node";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { COMPACT, ANY_LUNA, isWaiting, shownName, type Compaction } from "../shared/team.ts";
import { asWritten, noMentions } from "./claude.ts";
import { ClaudeCompactions, lastClaude } from "./claude-compact.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { logPath, readEvents, type Event } from "./core/log.ts";
import { readJson, readLines, readValues } from "./files.ts";
import { chosen } from "./permissions.ts";
import { COMPACT_COMMAND, ASK_KNOWLEDGE, ownMessageId, receivedAssignments, resumeMessage } from "./instructions.ts";
import { bare } from "./signal-rules.ts";
import { attach, delivered } from "./signals.ts";
import { lunaWindow, shortenOf } from "./shorten.ts";
import { isInactive } from "./staff.ts";
import { chatOf } from "./windows.ts";
import { readPage } from "./timeline.ts";
import { answered, reload, StillReloading, WAIT } from "./queue.ts";
import { mentions, wholly, withEarlier } from "./stop.ts";
import { loaded } from "./supervisor.ts";
import { agentOf, findTeam, hasClaudeRules, identityOf, openTeam, paseoLocal, waitsAfterClose, type Identity } from "./team.ts";
import { budgetStops, mayStop, upToDate } from "./budget.ts";
import { isOwnMessage } from "./instructions.ts";
import { alert } from "./approvals.ts";
import { askedKnowledge, claim, goneNote, news, noteAsked, told, unsay } from "./told.ts";
import { owedSkills } from "./skills.ts";

/** The plugin's own connection. The SDK that hooks and handlers get cannot change an agent's model. */
export type Host = { client: Pick<ReturnType<typeof createHostClient>, "applyAgentConfig" | "refreshAgent" | "subscribeRawMessages" | "fetchWorkspaceSetupStatus" | "setAgentMode">; paseo: PaseoApi };
export { readEvents };
export type Overtakes = { id: string; waits?: boolean; stayed?: boolean };
type Wanted = (queue: Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["queue"]["list"]>> | undefined) => boolean;
type Apart = "compact" | "send";
/** `agent`: as it was when the message's turn to go out came. */
export type Stays = (agent?: { status: string }) => boolean | "gone";
type Reason = Compaction["reason"];
/** The start of an assignment message: its id and revision. */
const ASSIGNMENT = /^\[type: [\w-]+\] \[assignment: (A-\d+) r(\d+)\]/;
type Current = {
  id: string; at: string; agentId: string; session: string; me: Identity; reason: Reason; tokens: number;
  /** What to go back to. */
  model: string; thinking: string | null;
  /** Where this compaction starts in the event log. */
  from: number;
  step: "switching" | "compacting" | "restoring" | "delivering";
  /** Messages for this member that arrived meanwhile, in order. */
  waiting: string[];
  held: string | null; error?: string; userTook?: boolean;
  /** Its chat closed and was reloaded, and it is being tried once more. */
  retried?: boolean;
  /** A turn of the member has ended since this began. `canceled`: when the last one was cut, and no turn or reload has explained it yet. */
  ended?: boolean; canceled?: number; refreshed?: number;
  /** The user stopped it: what waits stays until its next turn. `over`: a stop ended /compact itself, so nothing more is logged of it. */
  stopped?: boolean; over?: boolean;
  /** Only messages that wait for the chat to be safe again, see `may`: nothing of a compaction is left to do. */
  gated?: boolean;
  /** Its line in compactions.jsonl is written. `kept`: the compaction is over and only the messages are left. */
  recorded?: boolean; kept?: boolean;
  /** `closed`: the chat's session may be closed, so nothing is sent before a call on it works. `reopens`: set once that was seen; how often Capsule reloaded the chat. `toldReload`: the user was asked to. */
  closed?: boolean; reopens?: number; toldReload?: boolean; /** A reload was given up on while it may still run. */ slow?: boolean;
  /** Kept for the team's budget, not for a stop of the user's: it goes out when the budget allows. */
  byBudget?: boolean;
  /** How many of what waits, from the front, a stop for the budget took back out of Paseo's queue. */
  swept?: number;
  /** By the id of the item in Paseo's queue: the text among what waits that is a copy of it, while its take-back is not confirmed: Paseo may still have it. */
  taking?: Record<string, string>;
  /** Some of what waits, sent in one message with this id, which is not known to have arrived. */
  going?: { id: string; texts: string[] };
};
/** One line per compaction in .team/run/compactions.jsonl. */
export type Entry = Compaction & { id: string; member: string; agent: string; session: string; model: string; end: number; waited: number;
  /** The first message afterwards, with the role and the open work, has gone out. */
  resumed: boolean };

/** `stop`: how long a canceled turn waits for what would show that it was no stop. `hook`: how long for the end of /compact's turn before messages go out. `look`, `limit`: how often a held chat is looked at, and how long after its turn it is sent to anyway. */
const WAITS = { poll: 500, confirm: 20_000, turn: 240_000, retry: 30_000, flush: 1_500, stop: 1_000, hook: 2_000, look: 5_000, limit: 10 * 60_000 };
const SEPARATOR = "\n\n---\n\n";
/** What a call on a chat says once its Copilot session is closed; only a reload opens it again. */
const CLOSED = /session is closed/i;
/** Also what Paseo answers when that close is what failed. */
const MAYBE_CLOSED = /session is closed|closing previous session/i;
const REOPENS = 2;
class NotReopened extends Error {}
class Unchecked extends Error {}
class OverBudget extends Error {}
const aiu = (u: any) => (u?.copilotUsage?.totalNanoAiu ?? 0) / 1e9;
const round = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const modelOf = (a: PaseoAgent) => a.runtimeInfo?.model ?? a.model;
export const sessionOf = (a: PaseoAgent) => a.persistence?.sessionId ?? a.runtimeInfo?.sessionId ?? null;
const blocked = (a: PaseoAgent) => a.status === "running" || a.status === "initializing" || a.pendingPermissions.length > 0;
const busy = (a: PaseoAgent | undefined) => a?.status === "running" || a?.status === "initializing";

/** As `readEvents`, for where a message must go out whatever the log is like: undefined, and logged, if it cannot be read. */
function tryEvents(session: string, from = 0) {
  try {
    return readEvents(session, from);
  } catch (e) {
    console.error(`[capsule] the chat log of session ${session} could not be read:`, e);
  }
}

/** Context size and cache state of a member, for the model it would be woken with. No record for that model means no cache. */
export function measure(events: readonly Event[], model: string, now = Date.now()) {
  const last = events.findLast((e) => e.type === "session.usage_record" || (e.type === "session.compaction_complete" && e.data.success !== false));
  const use = last?.data.usage;
  const tokens: number = use ? use.inputTokens + use.outputTokens : last?.data.postCompactionTokens ?? 0;
  return { tokens, warm: cacheExpiry(events, model) > now };
}

/** When Copilot said the model's cache runs out; NaN if it said nothing. */
function cacheExpiry(events: readonly Event[], model: string) {
  return Date.parse(events.findLast((e) => e.type === "session.usage_record" && e.data.usage.model === model)?.data.usage.cacheExpiresAt ?? "");
}

/** The most the model has been given in this chat, as Copilot logs it with its calls and compactions. Undefined if it never ran there. */
function windowOf(events: readonly Event[], model: string): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, data } = events[i];
    const size = type === "session.usage_record" && data.usage.model === model ? data.usage.maxPromptTokens
      : type === "session.compaction_start" && data.model === model ? data.tokenLimit : undefined;
    if (size > 0) return size;
  }
}

/** The roster is read often and a log grows large; an idle member's last call is near its end. */
const TAIL = 1024 * 1024;

const entriesFile = (root: string) => join(root, ".team", "run", "compactions.jsonl");
const currentFile = (root: string) => join(root, ".team", "run", "compacting.json");
const isEntry = (e: Entry) => e.id && e.agent;
export const entries = (root: string) => readValues<Entry>(entriesFile(root), isEntry);
export const lastEntry = (root: string, agentId: string) => entries(root).findLast((e) => e.agent === agentId);
function saveEntry(root: string, entry: Entry) {
  // What cannot be read stays in the file as it is.
  writeTextAtomic(entriesFile(root), [...readLines<Entry>(entriesFile(root), isEntry).filter(({ value }) => value?.id !== entry.id).map(({ line }) => line), JSON.stringify(entry)].map((l) => `${l}\n`).join(""));
}

/** Whether the member has what follows its last compaction. */
export function markResumed(root: string, agentId: string, resumed = true) {
  const entry = lastEntry(root, agentId);
  if (entry) saveEntry(root, { ...entry, resumed });
}
/** Whether the user wrote after a compaction before the message that follows one could go out. */
export function overtaken(root: string, agentId: string) {
  const entry = lastEntry(root, agentId);
  return !!entry?.compacted && !entry.resumed && !!tryEvents(entry.session, entry.end)?.events.some((e) => e.type === "user.message");
}

const isChat = (root: string, agentId: string) => {
  const local = openTeam(root)?.local();
  return !!local && (local.supervisor === agentId || Object.values(local.seats ?? {}).includes(agentId));
};

const whyHeld = (agent: PaseoAgent | undefined, limit: number) =>
  `${agent ? "Its Claude chat runs without Capsule's rules, as after a move to Claude in Paseo" : "Paseo does not show its chat"}, so messages to it wait until ${agent ? "Capsule has set them" : "it can be seen"}, `
  + `at the latest ${Math.round(limit / 60_000)} minutes after its turn ends; then they are sent all the same. To resume now and safely, move the chat back to Copilot in Paseo's picker.`;

const inactive = (agent: PaseoAgent | undefined) => {
  const me = identityOf(agent?.metadata);
  return me?.role === "seat" && !!openTeam(me.root)?.seats().some((s) => s.name === me.seat && isInactive(s));
};

/** Whether Paseo has a message with this text for the chat: in its queue, or in the conversation since `since`. undefined: it could not be read. */
export async function reached(paseo: PaseoApi, agentId: string, text: string, since: number): Promise<boolean | undefined> {
  try {
    const ref = paseo.agents.ref(agentId), sent = [text, noMentions(text)], has = (got: string) => sent.some((t) => got.includes(t));
    if ((await answered(ref.queue.list())).items.some((i) => has(i.text))) return true;
    return (await readPage(ref.timeline, { direction: "tail", limit: 500 })).entries.some(({ item, timestamp }) => item.type === "user_message" && has(item.text) && Date.parse(timestamp) >= since - 5000);
  } catch { return undefined; }
}

/** Whether Paseo has or had the message with this id, in its queue or in the chat. undefined: it did not show. */
async function arrived(paseo: PaseoApi, agentId: string, id: string): Promise<boolean | undefined> {
  try {
    const ref = paseo.agents.ref(agentId);
    if ((await answered(ref.queue.list())).items.some((i) => i.id === id)) return true;
    return (await readPage(ref.timeline, { direction: "tail", limit: 500 })).entries.some(({ item }) => {
      const m = item as { type: string; messageId?: string; clientMessageId?: string };
      return m.type === "user_message" && (m.messageId === id || m.clientMessageId === id);
    });
  } catch { return undefined; }
}

/** Takes one of each out of what waits: the same text may wait twice. */
function without(m: Current, texts: readonly string[]) {
  for (const t of texts) if (m.waiting.includes(t)) m.waiting.splice(m.waiting.indexOf(t), 1);
}

/** A member's two waiting lists as one, oldest first. What a sweep took back from Paseo's queue was sent before all that was kept directly. */
function joined(k: Current, c: Current): string[] {
  const n = k.swept ?? 0;
  return k.at > c.at ? [...k.waiting.slice(0, n), ...c.waiting, ...k.waiting.slice(n)] : [...k.waiting, ...c.waiting];
}

export class Compactor {
  private readonly current = new Map<string, Current>();
  /** By agent: what waits for a member that the user stopped, after its compaction. */
  private readonly kept = new Map<string, Current>();
  private readonly delivering = new Map<string, string[]>();
  private readonly lanes = new Map<string, Promise<unknown>>();
  private stopped = false;
  private readonly notifications: PluginNotifications;
  private readonly host: Promise<Host>;
  private readonly recovered = new Set<string>();
  private readonly parked = new Map<string, Current[]>();
  private readonly expiries = new Map<string, { size: number; model: string; at: number }>();
  private readonly waits: typeof WAITS;
  private readonly claude: ClaudeCompactions;
  /** A turn of a compaction was stopped; set by the watch. */
  onStop?: (agentId: string, me: Identity) => void;
  /** Set by the watch: the running turn may not change things by itself, so a message waits for its own turn and does not cut it. */
  waitsForTurn?: (paseo: PaseoApi, agentId: string) => Promise<boolean>;
  /** The team page that goes to the supervisor with its first message after a compaction; set by the plugin. */
  page?: (paseo: PaseoApi, board: Board, root: string) => Promise<string>;
  /** Sets up a chat that may not get messages, if it can now. True: only a turn can do that, so they may go. Set by the plugin. */
  repair?: (paseo: PaseoApi, agentId: string) => Promise<boolean | void>;
  /** Whose chat this is, for when Paseo does not show it. Set by the plugin. */
  whose?: (agentId: string) => Identity | undefined;
  /** By agent, while its chat is not known to be safe: since when it rests, and whether the user was told that messages wait. */
  private readonly unseen = new Map<string, { rested?: number; warned?: boolean; telling?: boolean; provider?: string }>();

  constructor(notifications: PluginNotifications, host: Promise<Host>, waits: Partial<typeof WAITS> = {}) {
    this.notifications = notifications;
    this.host = host;
    this.waits = { ...WAITS, ...waits };
    this.claude = new ClaudeCompactions((me, agentId, title, error) => void this.notifications.send({ title: title(shownName(me.seat)), body: error, key: `capsule-compact-${agentId}`, open: { type: "agent", agentId } })
      .catch((e: unknown) => console.error("[capsule] notification failed:", e)), this.waits.limit, this.waits.flush);
  }

  /** The member's turns belong to a compaction, not to its work. */
  busy(agentId: string) {
    const c = this.current.get(agentId);
    return !!c && !c.userTook && !c.held && c.step !== "delivering";
  }

  /** From the first switch to the last message handed over, also while it is on hold. */
  /** A workspace's setup, or null before it starts. Only this connection tells that apart from a project that has nothing to set up. */
  async setupOf(workspaceId: string) {
    const { client } = await answered(this.host);
    return (await answered(client.fetchWorkspaceSetupStatus(workspaceId))).snapshot;
  }

  /** Whether a failed wait is the plugin being stopped, by a reload or with the daemon, and not the thing waited for. */
  async leaving(e: unknown): Promise<boolean> {
    // A daemon that stops may drop the connection before it stops the plugin: a moment tells which it is.
    if (!this.stopped && /transport not connected|disconnect|connection closed|client (is )?closed/i.test((e as Error).message)) await new Promise((r) => setTimeout(r, 2000));
    return this.stopped;
  }

  get isStopped() {
    return this.stopped;
  }

  /** A compaction is under way. */
  active(agentId: string) {
    const c = this.current.get(agentId);
    return (!!c && !c.gated) || this.claude.active(agentId);
  }

  /** Something is under way or waits here, so the member is not left without work. */
  occupied(agentId: string) {
    return this.current.has(agentId) || this.claude.active(agentId) || !!this.kept.get(agentId)?.byBudget;
  }

  /** Messages wait because the chat is not known to be safe. */
  gated(agentId: string) {
    return !!this.current.get(agentId)?.gated || this.unseen.has(agentId);
  }

  /**
   * The one gate for what Capsule itself sends to a chat of a team, asked with the very state it is sent with. A Claude chat without Capsule's rules,
   * or one that Paseo does not show, may not get it until `limit` after its turn ended.
   */
  private may(agentId: string, agent: PaseoAgent | undefined, me = identityOf(agent?.metadata)): boolean {
    if (agent && !(agent.provider === "claude" && !agent.archivedAt && !hasClaudeRules(agent) && me && isChat(me.root, agentId) && !chosen(me.root, me.seat, "claude"))) {
      this.unseen.delete(agentId);
      return true;
    }
    const u = this.unseen.get(agentId) ?? {};
    this.unseen.set(agentId, u);
    if (agent) u.provider = agent.provider;
    if (agent && (agent.status === "running" || agent.status === "initializing")) delete u.rested;
    else u.rested ??= Date.now();
    return !!u.rested && Date.now() - u.rested >= this.waits.limit;
  }

  /** Tells the user once that messages wait, after `may` said no and a repair did not help. A warning that did not arrive is tried again. */
  private warn(agentId: string, me: Identity, agent: PaseoAgent | undefined) {
    const u = this.unseen.get(agentId);
    if (!u || u.warned || u.telling) return;
    u.telling = true;
    const board = openTeam(me.root);
    void alert(this.notifications, board && paseoLocal(board)?.workspace_id, `held-${agentId}`, `${shownName(me.seat)} holds its messages`, whyHeld(agent, this.waits.limit))
      .then((sent) => { u.warned = sent; }).finally(() => { u.telling = false; });
  }

  /** The messages wait here for the chat to be safe. Only in the member's lane. */
  private hold(agentId: string, me: Identity, agent: PaseoAgent | undefined, texts: string[]) {
    const c = this.current.get(agentId);
    if (c) c.waiting.push(...texts);
    else {
      const gated: Current = { id: randomUUID().slice(0, 8), at: new Date().toISOString(), agentId, session: "", me, reason: "asked", tokens: 0, model: COMPACT.model, thinking: null, from: 0,
        step: "delivering", waiting: texts, held: whyHeld(agent, this.waits.limit), gated: true, recorded: true, over: true, ended: true };
      this.current.set(agentId, gated);
      void this.finish(gated).catch((e) => console.error("[capsule] held messages did not go out:", e));
    }
    this.save(me.root);
  }

  /** For a send that does not go through `wake`: true if the chat may not get it now, and it waits here instead. Only in the member's lane. */
  heldBack(agentId: string, agent: PaseoAgent | undefined, text: string, cuts = false): boolean {
    const me = identityOf(agent?.metadata) ?? this.whose?.(agentId);
    if (!me || !openTeam(me.root)) return false;
    this.recover(me.root);
    if (mayStop(me.root)) {
      if (budgetStops(me.root)) {
        this.keep(agentId, me, text, true);
        return true;
      }
      // Behind the running turn it waits here: from Paseo's queue it would start a turn whatever the budget says by then.
      if (!cuts && busy(agent)) {
        this.hold(agentId, me, agent, [text]);
        return true;
      }
    }
    if (!this.current.get(agentId)?.gated && this.may(agentId, agent, me)) return false;
    this.hold(agentId, me, agent, [text]);
    return true;
  }

  /** What waits for the team's budget, by member. */
  budgetKept(root: string): { agentId: string; seat: string; waiting: string[] }[] {
    this.recover(root);
    return [...this.kept.values()].filter((c) => c.byBudget && c.me.root === root).map((c) => ({ agentId: c.agentId, seat: c.me.seat, waiting: c.waiting }));
  }

  /** What was kept for the budget goes out. One that the user stopped keeps it for when it goes on, as after any stop. */
  async unkeep(paseo: PaseoApi, agentId: string, root: string, stopped: boolean): Promise<void> {
    this.recover(root);
    await this.inLane(agentId, async () => {
      const k = this.kept.get(agentId);
      if (!k?.byBudget) return;
      await this.confirmGoing(paseo, k);
      await this.confirmTaken(paseo, k);
      delete k.byBudget;
      delete k.swept;
      this.save(root);
    });
    if (!stopped) await this.goOn(agentId, root);
  }

  /** A take-back that was not confirmed: what Paseo still has or had is left to it. Unread, it may go twice rather than not at all. */
  private async confirmTaken(paseo: PaseoApi, m: Current) {
    for (const [id, text] of Object.entries(m.taking ?? {})) {
      if (await arrived(paseo, m.agentId, id)) without(m, [text]);
      delete m.taking![id];
    }
  }

  /** Before something is taken back: what has arrived meanwhile no longer waits. What Paseo does not show stays noted. */
  private async confirmAll(paseo: PaseoApi, agentId: string) {
    for (const m of [this.current.get(agentId), this.kept.get(agentId)]) if (m?.going) await this.confirmGoing(paseo, m).catch(() => {});
  }

  /** A send that may have been cut off, as by a restart: what Paseo has is not sent again. Throws while Paseo does not show it. */
  private async confirmGoing(paseo: PaseoApi, m: Current) {
    const going = m.going;
    // Not while it is being sent right now.
    if (!going || this.delivering.has(m.agentId)) return;
    const there = await arrived(paseo, m.agentId, going.id);
    if (m.going !== going) return;
    if (there === undefined) throw new Error("Paseo did not show whether the last message arrived.");
    if (there) without(m, going.texts);
    delete m.going;
    if (this.kept.get(m.agentId) === m && !m.waiting.length) this.kept.delete(m.agentId);
    this.save(m.me.root);
  }

  /** The team has stopped: what Capsule queued in Paseo would start a turn by itself, so it is taken back and waits here. */
  sweep(paseo: PaseoApi, agentId: string): Promise<void> {
    return this.inLane(agentId, async () => {
      const agent = await answered(agentOf(paseo, agentId));
      const me = identityOf(agent?.metadata);
      if (!me) return;
      this.recover(me.root);
      const queue = paseo.agents.ref(agentId).queue, { items } = await answered(queue.list());
      const read = await this.reading(paseo, agentId, items);
      // They were sent before all that was kept here directly, but after what an earlier sweep that failed half way took.
      for (const i of items) {
        if (i.state !== "queued" || !isOwnMessage(i.id) || i.text === COMPACT_COMMAND || (!read && i.text.includes("\\@"))) continue;
        const text = bare(read ? read(i.text) : i.text);
        // Saved before it is taken back: a reply that is lost must not lose the message.
        const both = () => [this.kept.get(agentId), this.current.get(agentId)];
        // A send of what waits here that Paseo did not confirm, still in its queue: it did not reach the member, and the copy here goes out again.
        const own = this.delivering.has(agentId) ? undefined : both().find((m) => m?.going?.id === i.id);
        const noted = () => both().find((m) => m?.taking?.[i.id] !== undefined);
        if (!own && !noted()) {
          const k = this.kept.get(agentId), waiting = k?.waiting ?? [], at = Math.min(k?.swept ?? 0, waiting.length);
          const all = [...waiting.slice(0, at), text, ...waiting.slice(at)];
          this.keep(agentId, me, all.at(-1)!, true, all.slice(0, -1));
          const now = this.kept.get(agentId)!;
          now.swept = at + 1;
          (now.taking ??= {})[i.id] = text;
          this.save(me.root);
        }
        if (!(await answered(queue.withdraw(i.id))).withdrawn) continue;
        if (own) delete own.going;
        delete noted()?.taking?.[i.id];
        this.save(me.root);
      }
    });
  }

  /** What waits here for the member, for the end of a compaction or for it to go on after a stop. */
  private here(agentId: string): string[] {
    const k = this.kept.get(agentId), c = this.current.get(agentId);
    return k && c ? joined(k, c) : [...((k ?? c)?.waiting ?? [])];
  }

  /** A message with this text waits here. */
  holds(agentId: string, text: string) {
    return this.here(agentId).some((w) => w.includes(text));
  }

  /** A turn of the member begins. False: it is the compaction's own. After a canceled one, it is somebody's real turn. */
  turnBegins(agentId: string): boolean {
    delete this.unseen.get(agentId)?.rested;
    if (this.claude.active(agentId)) return false;
    const c = this.current.get(agentId);
    if (!c) return true;
    if (this.busy(agentId) && !c.canceled && !c.stopped) return false;
    c.ended = true;
    c.userTook ||= !!(c.canceled || c.stopped);
    c.canceled = undefined;
    c.stopped = false;
    this.save(c.me.root);
    return true;
  }

  /**
   * A turn of the member has ended. True: it was the compaction's own, also when a message has queued up behind it meanwhile.
   * Canceled looks the same for a stop, a message that interrupts and a reload, so it is decided a moment later.
   */
  turnOver(agentId: string, canceled: boolean): boolean {
    const u = this.unseen.get(agentId);
    if (u) u.rested = Date.now();
    if (this.claude.turnOver(agentId)) return true;
    const c = this.current.get(agentId);
    if (!c) return false;
    const own = this.busy(agentId) || !c.ended;
    c.ended = true;
    // The reload's hook can come before the end of the turn that it cancels.
    if (canceled && c.me.role === "seat" && !(Date.now() - (c.refreshed ?? 0) < this.waits.stop)) c.canceled = Date.now();
    this.save(c.me.root);
    void this.decide(c).catch((e) => console.error("[capsule] a stop was not recorded:", e));
    return own;
  }

  /** The member was reloaded, which cancels its turn too. */
  reopened(agentId: string) {
    const c = this.current.get(agentId);
    if (!c) return;
    c.refreshed = Date.now();
    if (!c.canceled || c.stopped || Date.now() - c.canceled >= this.waits.stop) return;
    c.canceled = undefined;
    this.save(c.me.root);
  }

  /** A canceled turn that nothing has explained in time is the user's stop. */
  private async decide(c: Current) {
    if (!c.canceled || c.stopped) return;
    await sleep(Math.max(0, c.canceled + this.waits.stop - Date.now()));
    if (!c.canceled || c.stopped || this.stopped) return;
    c.over = true;
    this.halt(c);
  }

  private halt(c: Current) {
    if (c.me.role !== "seat") return;
    c.stopped = true;
    this.save(c.me.root);
    this.onStop?.(c.agentId, c.me);
  }

  /** For a member that the user stopped, or for the budget: the message waits here until it goes on, instead of starting it. Only in the member's lane. */
  private keep(agentId: string, me: Identity, text: string, byBudget = false, before?: string[]): "kept" {
    const k = this.kept.get(agentId);
    if (k) {
      k.waiting = [...(before ?? k.waiting), text];
      if (!byBudget) delete k.byBudget;
    }
    // Nothing to compact or restore: only the message is left.
    else this.kept.set(agentId, { id: randomUUID(), at: new Date().toISOString(), agentId, session: "", me, reason: "asked", tokens: 0, model: COMPACT.model, thinking: null, from: 0,
      step: "delivering", waiting: [...(before ?? []), text], held: null, kept: true, stopped: true, recorded: true, over: true, ...(byBudget ? { byBudget } : {}) });
    this.save(me.root);
    return "kept";
  }

  /** The member goes on: what was kept while it was stopped goes out. */
  goOn(agentId: string, root: string): Promise<void> {
    this.recover(root);
    if (!this.kept.has(agentId)) return Promise.resolve();
    return this.inLane(agentId, async () => {
      const k = this.kept.get(agentId), c = this.current.get(agentId);
      if (!k) return;
      this.kept.delete(agentId);
      if (c) {
        c.waiting = joined(k, c);
        c.taking = { ...c.taking, ...k.taking };
        c.going ??= k.going;
        return this.save(root);
      }
      Object.assign(k, { kept: false, stopped: false, byBudget: undefined, canceled: undefined, ended: true, userTook: true, held: null });
      this.current.set(agentId, k);
      this.save(root);
      void this.finish(k).catch((e) => console.error("[capsule] kept messages did not go out:", e));
    });
  }

  view(root: string, agentId: string | undefined): { compacting: boolean; held: string | null; model: string | null; thinking: string | null; last: Compaction | null } {
    const c = agentId ? this.current.get(agentId) : undefined;
    const last = agentId ? lastEntry(root, agentId) : undefined;
    const claude = agentId ? lastClaude(root, agentId) : undefined;
    const runs = !!c && !c.held && !c.gated;
    return { compacting: runs || (!!agentId && this.claude.active(agentId)), held: c?.held ?? null, model: runs ? c.model : null, thinking: runs ? c.thinking : null,
      last: claude && !(last && last.at > claude.at) ? claude : last ?? null };
  }

  /** Whether the cache Copilot recorded for this member has run out. False when no expiry is known. */
  cacheExpired(agent: PaseoAgent, now = Date.now()): boolean {
    const session = sessionOf(agent);
    const model = modelOf(agent);
    if (agent.provider !== "copilot" || !session || !model) return false;
    const size = statSync(logPath(session), { throwIfNoEntry: false })?.size ?? 0;
    let known = this.expiries.get(session);
    if (known?.size !== size || known.model !== model) {
      known = { size, model, at: cacheExpiry(tryEvents(session, Math.max(0, size - TAIL))?.events ?? [], model) };
      this.expiries.set(session, known);
    }
    return known.at <= now;
  }

  /** Whether a message of the plugin waits here for the member to read: queued in Paseo, or held for the end of a compaction. */
  async hasNewer(paseo: PaseoApi, agentId: string): Promise<boolean> {
    const queue = await paseo.agents.ref(agentId).queue.list().catch(() => undefined);
    return !!queue?.items.some((i) => i.state === "queued" && ASSIGNMENT.test(i.text)) || this.here(agentId).some((w) => ASSIGNMENT.test(w));
  }

  /** Whether anything for this member still waits, in Paseo's queue or for the end of a compaction. After what is being sent to it now. */
  unread(paseo: PaseoApi, agentId: string): Promise<boolean> {
    return this.inLane(agentId, () => this.pendingFor(paseo, agentId));
  }

  /** Runs while nothing is sent to this member or taken back from it here. `unread` as above: the method itself would wait for `run`. */
  alone<R>(paseo: PaseoApi, agentId: string, run: (unread: () => Promise<boolean>) => Promise<R>): Promise<R> {
    return this.inLane(agentId, () => run(() => this.pendingFor(paseo, agentId)));
  }

  private async pendingFor(paseo: PaseoApi, agentId: string): Promise<boolean> {
    return this.current.has(agentId) || this.kept.has(agentId) || !!(await answered(paseo.agents.ref(agentId).queue.list())).items.length;
  }

  /** Takes back messages that wait for a member and are outdated, from the compaction and from Paseo's queue. Says whether none of them is left. `match` also gets the message with what Capsule noticed still on it. */
  drop(paseo: PaseoApi, agentId: string, match: (text: string, whole: string) => boolean): Promise<boolean> {
    return this.inLane(agentId, async () => {
      await this.confirmAll(paseo, agentId);
      const c = this.current.get(agentId), taken: string[] = [], out = (w: string) => match(w, w);
      // What may have arrived already is not known to be taken back.
      let all = ![c, this.kept.get(agentId)].some((m) => !this.delivering.has(agentId) && m?.going?.texts.some(out));
      for (const m of [c, this.kept.get(agentId)]) {
        if (!m?.waiting.some(out)) continue;
        taken.push(...m.waiting.filter(out));
        m.waiting = m.waiting.filter((w) => !out(w));
        if (m.kept && !m.waiting.length) this.kept.delete(agentId);
        this.save(m.me.root);
      }
      const queue = await answered(paseo.agents.ref(agentId).queue.list()).catch(() => undefined);
      all &&= !!queue;
      const read = await this.reading(paseo, agentId, queue?.items ?? []);
      for (const i of queue?.items ?? []) {
        if (i.state !== "queued") continue;
        // Not to be judged, so it may be one of them: the caller tries again.
        if (!read && i.text.includes("\\@")) { all = false; continue; }
        const text = read ? read(i.text) : i.text;
        if (!match(bare(text), text)) continue;
        if (await answered(paseo.agents.ref(agentId).queue.withdraw(i.id)).then((r) => r.withdrawn, () => false)) taken.push(text);
        else all = false;
      }
      if (taken.length) {
        try {
          const me = c?.me ?? identityOf((await answered(agentOf(paseo, agentId)))?.metadata), board = me && openTeam(me.root);
          if (board) unsay(board, me, agentId, taken);
        } catch (e) { console.error("[capsule] what was taken back was not noted as unsaid:", e); }
      }
      return all;
    });
  }

  /** Whether a message that `match`es still waits for the member: `held` by Capsule, `queued` in Paseo, which is undefined if Paseo did not show its queue. */
  async stillWaits(paseo: PaseoApi, agentId: string, match: (text: string) => boolean): Promise<{ held: boolean; queued: boolean | undefined }> {
    const queue = await answered(paseo.agents.ref(agentId).queue.list()).catch(() => undefined);
    const held = this.here(agentId).some(match);
    const read = await this.reading(paseo, agentId, queue?.items ?? []);
    const items = queue?.items.filter((i) => i.state === "queued");
    const found = items?.some((i) => (read ? match(bare(read(i.text))) : !i.text.includes("\\@") && match(bare(i.text))));
    return { held, queued: !found && !read && items?.some((i) => i.text.includes("\\@")) ? undefined : found };
  }

  /** How to read what waits in Paseo for a member: a Claude member was sent its text with `noMentions`, and Capsule knows it as written. undefined: the text may be changed and Paseo did not show whose it is. */
  private async reading(paseo: PaseoApi, agentId: string, items: readonly { text: string }[]) {
    const same = (text: string) => text;
    if (!items.some((i) => i.text.includes("\\@"))) return same;
    const agent = await answered(agentOf(paseo, agentId)).catch(() => undefined);
    return agent && (agent.provider === "claude" ? asWritten : same);
  }

  /**
   * The one way to wake an existing member. Messages to one member go out in order, each once; a newer message about an assignment never removes one the member has not read.
   * With `overtakes`, what Capsule has waiting that is wholly about that assignment is taken back and goes along in this one.
   * `waits`: another message about it stays where it is, which this one then says. `stayed`: one could not be taken back.
   * `wanted`: asked when the message's turn to go out has come, with Paseo's queue as it is then. False: nothing is sent.
   * `apart`: for a message that must not go out unasked. It never waits with a compaction, where it could not be asked again:
   * while one runs nothing is sent. "compact": one that is due is started first, and the message is left to the caller.
   */
  wake(paseo: PaseoApi, agentId: string, text: string, interrupt?: boolean, overtakes?: Overtakes): Promise<"sent" | "queued" | "compacting" | "budget">;
  wake(paseo: PaseoApi, agentId: string, text: string, interrupt: boolean, overtakes: Overtakes | undefined, wanted: Wanted, apart?: Apart): Promise<"sent" | "queued" | "compacting" | "budget" | "not sent">;
  /** `stays`: asked right before the message goes out. True: the user has stopped the member, so it is kept for its next turn. "gone": the message is not current any more, so it is not sent. */
  wake(paseo: PaseoApi, agentId: string, text: string, interrupt: boolean, overtakes: Overtakes | undefined, wanted: undefined, apart: undefined, stays: Stays | undefined): Promise<"sent" | "queued" | "compacting" | "budget" | "not sent" | "kept">;
  wake(paseo: PaseoApi, agentId: string, text: string, interrupt = false, overtakes?: Overtakes, wanted?: Wanted, apart?: Apart, stays?: Stays): Promise<"sent" | "queued" | "compacting" | "budget" | "not sent" | "kept"> {
    return this.inLane(agentId, async (): Promise<"sent" | "queued" | "compacting" | "budget" | "not sent" | "kept"> => {
      const agent = await answered(agentOf(paseo, agentId));
      const me = identityOf(agent?.metadata) ?? this.whose?.(agentId), root = me?.root;
      if (root) this.recover(root);
      // A turn that just ended is counted first, so that the budget is looked at with it.
      if (root) await upToDate(root);
      if (inactive(agent)) return apart ? "not sent" : "sent";
      const queue = paseo.agents.ref(agentId).queue;
      if (apart) {
        const host = apart === "compact" && (await answered(this.host).catch(() => null));
        const now = await answered(queue.list()).catch(() => undefined);
        // Looked at last: nothing is awaited from here to the send.
        if (this.current.has(agentId) || !wanted!(now)) return "not sent";
        // Paseo would queue it behind the running turn and start it then, whatever the budget says by that time.
        if (me && mayStop(me.root) && (budgetStops(me.root) || busy(agent))) return "not sent";
        // What must not go out unasked is never held: the caller asks again.
        if (me && !this.may(agentId, agent, me)) {
          // Nobody waits for it: `paseo` is one that stays open, also where a screen call came here.
          void Promise.resolve(this.repair?.(paseo, agentId)).then(async () => {
            const now = await agentOf(paseo, agentId);
            if (!this.may(agentId, now, me)) this.warn(agentId, me, now);
          }).catch((e) => console.error("[capsule] a chat was not set up:", e));
          return "not sent";
        }
        if (host && agent && !blocked(agent) && this.start(agent, [text], true)) return "not sent";
        try { await this.send(paseo, agentId, agent, text, false, answered); }
        catch (e) {
          if (e instanceof OverBudget) return "not sent";
          throw e;
        }
        return agent?.status === "running" ? "queued" : "sent";
      }
      if (wanted && !wanted(await answered(queue.list()).catch(() => undefined))) return "not sent";
      const list = overtakes ? await answered(queue.list()).catch(() => undefined) : { items: [] };
      if (!list) throw new Error("Paseo did not show what waits for the member, so nothing was sent. Try again.");
      const taken = (t: string) => !!overtakes && wholly(t, overtakes.id);
      const read = await this.reading(paseo, agentId, list.items);
      if (!read) throw new Error("Paseo did not show the member, so nothing was sent. Try again.");
      const waiting = list.items.flatMap((i) => (i.state === "queued" ? [{ id: i.id, text: bare(read(i.text)) }] : []));
      const queued = waiting.filter((q) => taken(q.text));
      const host = agent && !blocked(agent) && (await answered(this.host).catch(() => null));
      const unconfirmed = this.kept.get(agentId);
      if (unconfirmed?.going) await this.confirmGoing(paseo, unconfirmed);
      if (unconfirmed?.taking && !(me && mayStop(me.root) && budgetStops(me.root))) await this.confirmTaken(paseo, unconfirmed);
      // What waits here is looked at after the last wait, as a held batch can go out during any of them: from here to the send, nothing is awaited.
      const c = this.current.get(agentId);
      // What was kept for a stopped member goes with what starts it again.
      const held = this.here(agentId);
      const keptNoMore = () => { if (this.kept.delete(agentId) && root) this.save(root); };
      // What is being handed over right now is on its way: not to be taken back.
      const going = (t: string) => !!this.delivering.get(agentId)?.includes(t);
      const earlier = [...queued.map((q) => q.text), ...held.filter((t) => taken(t) && !going(t))];
      if (overtakes) overtakes.waits = [...waiting.map((q) => q.text), ...held.filter((t) => !going(t))].some((t) => !taken(t) && mentions(t, overtakes.id));
      const whole = (after: boolean) => (overtakes ? withEarlier(text, overtakes.id, earlier, !!overtakes.waits, after) : text);
      // Only once the new message is on its way: a failed one loses nothing.
      const takeBack = async () => {
        for (const q of queued) {
          try {
            if (!(await answered(queue.withdraw(q.id))).withdrawn) overtakes!.stayed = true;
          } catch (e) {
            console.error("[capsule] a waiting message was not taken back:", e);
            overtakes!.stayed = true;
          }
        }
      };
      const halt = () => {
        const why = stays?.(agent ?? undefined);
        return why === "gone" ? "not sent" as const : why && me ? this.keep(agentId, me, text) : undefined;
      };
      if (c) {
        const halted = halt();
        if (halted) return halted;
        c.waiting = [...held.filter((w) => !taken(w) || going(w)), whole(false)];
        c.taking = { ...c.taking, ...this.kept.get(agentId)?.taking };
        this.kept.delete(agentId);
        this.save(c.me.root);
        await takeBack();
        return "compacting";
      }
      const along = held.filter((w) => !taken(w));
      const halted = halt();
      if (halted) return halted;
      // Near the limit, nothing goes to Paseo's queue: from there it would start a turn by itself.
      const waitForBudget = async () => {
        const all = [...along, whole(false)];
        const over = budgetStops(me!.root);
        if (over) this.keep(agentId, me!, all.at(-1)!, true, all.slice(0, -1));
        else {
          this.hold(agentId, me!, agent, all);
          keptNoMore();
        }
        await takeBack();
        return over ? "budget" as const : "queued" as const;
      };
      if (me && mayStop(me.root) && (budgetStops(me.root) || (busy(agent) && !interrupt))) return waitForBudget();
      if (agent && host && this.start(agent, [...along, whole(false)])) {
        keptNoMore();
        await takeBack();
        return "compacting";
      }
      if (me && !this.may(agentId, agent, me)) {
        this.hold(agentId, me, agent, [...along, whole(false)]);
        keptNoMore();
        await takeBack();
        return "compacting";
      }
      // Noted before it goes out: a restart before the reply must not send it a second time.
      const k = this.kept.get(agentId), id = ownMessageId();
      if (k && held.length) {
        k.going = { id, texts: held };
        this.save(k.me.root);
      }
      try { await this.send(paseo, agentId, agent, [...along, whole(true)].join(SEPARATOR), interrupt, answered, id); }
      catch (e) {
        if (!(e instanceof OverBudget)) throw e;
        delete k?.going;
        // The use was counted during a wait in `send`.
        return halt() ?? waitForBudget();
      }
      keptNoMore();
      await takeBack();
      return agent?.status === "running" && !interrupt ? "queued" : "sent";
    });
  }

  /**
   * Takes back what waits for a member unread and `matches`. `stayed`: something of it may still reach the member.
   * `withdrawing`: true before something is removed, false if Paseo then says that it was not.
   */
  unsay(paseo: PaseoApi, agentId: string, matches: (text: string) => boolean, withdrawing?: (begun: boolean) => void): Promise<{ taken: string[]; stayed: boolean }> {
    return this.inLane(agentId, async () => {
      const taken: string[] = [];
      let stayed = false;
      await this.confirmAll(paseo, agentId);
      try {
        const queue = paseo.agents.ref(agentId).queue, { items } = await answered(queue.list());
        const read = await this.reading(paseo, agentId, items);
        if (!read) throw new Error("the member was not shown");
        for (const item of items) {
          const parts = bare(read(item.text)).split(SEPARATOR);
          if (!parts.some(matches)) continue;
          // One message with other things in it stays whole: they would be lost with it.
          if (!parts.every(matches)) { stayed = true; continue; }
          withdrawing?.(true);
          if ((await answered(queue.withdraw(item.id))).withdrawn) taken.push(...parts);
          else { withdrawing?.(false); stayed = true; }
        }
      } catch (e) {
        console.error("[capsule] a waiting message was not taken back:", e);
        stayed = true;
      }
      for (const c of [this.current.get(agentId), this.kept.get(agentId)]) {
        const going = [...(this.delivering.get(agentId) ?? []), ...(c?.going?.texts ?? [])];
        const out = c?.waiting.filter((w) => matches(w) && !going.includes(w)) ?? [];
        stayed ||= going.some(matches);
        if (!c || !out.length) continue;
        withdrawing?.(true);
        c.waiting = c.waiting.filter((w) => !out.includes(w));
        taken.push(...out);
        if (this.kept.get(agentId) === c && !c.waiting.length) this.kept.delete(agentId);
        this.save(c.me.root);
      }
      return { taken, stayed };
    });
  }

  /** Compact now, from the roster. */
  compactNow(paseo: PaseoApi, agentId: string): Promise<void> {
    return this.inLane(agentId, async () => {
      const agent = await answered(agentOf(paseo, agentId));
      const problem = findTeam(identityOf(agent?.metadata)?.root ?? "")?.problem;
      if (problem) throw new Error(problem);
      const root = identityOf(agent?.metadata)?.root;
      if (root) this.recover(root);
      if (this.current.has(agentId) || this.claude.active(agentId)) throw new Error("It is already being compacted.");
      if (!agent || blocked(agent)) throw new Error("It is working or waiting for an approval. Compact it when it is idle.");
      if (agent.provider === "claude") return this.compactClaude(paseo, agent);
      await answered(this.host);
      if (agent.provider !== "copilot") throw new Error("Capsule compacts only members that run on Copilot or Claude.");
      if (!this.start(agent)) throw new Error(lastEntry(identityOf(agent.metadata)?.root ?? "", agentId)?.error ?? `It uses less than ${COMPACT.cold / 1000}k tokens, so compacting would save nothing.`);
    });
  }

  private async compactClaude(paseo: PaseoApi, agent: PaseoAgent): Promise<void> {
    const me = identityOf(agent.metadata);
    if (!me || agent.archivedAt || inactive(agent)) throw new Error("This member cannot be compacted.");
    if (budgetStops(me.root)) throw new Error("The team is out of budget, so nothing was sent.");
    // What already waits for it would take the turn that the result is read from.
    if (await this.pendingFor(paseo, agent.id)) throw new Error("A message waits for it. Compact it when it is idle.");
    // A turn may have begun while the queue was read.
    const now = await answered(agentOf(paseo, agent.id));
    if (!now || blocked(now)) throw new Error("It is working or waiting for an approval. Compact it when it is idle.");
    await this.claude.start(paseo, me, agent.id, agent.lastUsage?.contextWindowUsedTokens ?? 0);
  }

  /** Gives a member the model that team.toml names, as provider/model. */
  async apply(agentId: string, model: string) {
    const { client } = await answered(this.host), [provider, ...id] = model.split("/");
    await answered(client.applyAgentConfig(agentId, { modelId: id.join("/") }, { expectedProvider: provider }));
  }

  // Each call to Paseo in a lane is bounded by itself: a run that was given up on as a whole would go on and send.
  private inLane<R>(agentId: string, run: () => Promise<R>): Promise<R> {
    const next = (this.lanes.get(agentId) ?? Promise.resolve()).catch(() => undefined).then(run);
    this.lanes.set(agentId, next);
    return next;
  }

  /** Starts a compaction in the background if the member needs one. Without texts, a person asked for it. `apart`: the texts do not wait with it. */
  private start(agent: PaseoAgent, texts?: string[], apart = false): boolean {
    const me = identityOf(agent.metadata);
    const session = sessionOf(agent);
    const model = modelOf(agent);
    if (!me || !session || !model || agent.provider !== "copilot" || agent.archivedAt) return false;
    let measured;
    try {
      // The end of the log says it all once it has a call of this model; only otherwise is the whole log read.
      let log = readEvents(session, Math.max(0, (statSync(logPath(session), { throwIfNoEntry: false })?.size ?? 0) - TAIL));
      if (!log.events.some((e) => e.type === "session.usage_record" && e.data.usage.model === model)) log = readEvents(session);
      const at = shortenOf(me.root, me.seat, model, session).at;
      measured = { end: log.end, ...measure(log.events, model), at, window: windowOf(log.events, COMPACT.model) };
      // Above ANY_LUNA the size was offered for Luna's window under the chat's setting, so the same one counts here.
      if (at > ANY_LUNA) measured.window = lunaWindow(chatOf(session));
      // Its calls may lie further back; that matters only for a chat too large where the window is not known.
      else if (measured.window === undefined && measured.tokens > COMPACT.tooLarge) measured.window = windowOf(readEvents(session).events, COMPACT.model);
    } catch (e) {
      if (texts === undefined) throw e;
      console.error(`[capsule] ${me.seat} could not be measured, so it gets its message without a compaction:`, e);
      return false;
    }
    const { tokens, warm, at, end, window } = measured;
    if (texts === undefined ? tokens < COMPACT.cold : tokens <= (warm ? at : model === COMPACT.model ? Math.min(COMPACT.coldCheap, at) : COMPACT.cold)) return false;
    // What a compaction cannot take away must not bring on the next one. Models count differently, so only one of the same model says what was left:
    // its first call shows the real size; while there is no call at all, what Copilot reported.
    const before = warm && texts !== undefined ? entries(me.root).findLast((e) => e.agent === agent.id && e.session === session && e.compacted) : undefined;
    if (before?.model === model) {
      const calls = (tryEvents(session, before.end)?.events ?? []).filter((e) => e.type === "session.usage_record").map((e) => e.data.usage);
      const left = calls.length ? calls.find((u) => u.model === model)?.inputTokens : before.after;
      if (left != null && tokens < left + COMPACT.grown) return false;
    }
    const c: Current = { id: randomUUID().slice(0, 8), at: new Date().toISOString(), agentId: agent.id, session, me, reason: texts === undefined ? "asked" : warm ? "large" : "expired", tokens,
      model, thinking: agent.runtimeInfo?.thinkingOptionId ?? null, from: end, step: "switching", waiting: texts === undefined || apart ? [] : texts, held: null };
    if (tokens > (window ? window * (COMPACT.tooLarge / COMPACT.window) : COMPACT.tooLarge) && model !== COMPACT.model) {
      c.error = `Too large to compact: ${Math.round(tokens / 1000)}k tokens, and ${COMPACT.model} takes at most ${Math.round((window ?? COMPACT.window) / 1000)}k. Consider a new agent for this member.`;
      this.record(c, end);
      this.notify(c, "is too large to compact", c.error);
      return false;
    }
    this.current.set(agent.id, c);
    this.save(me.root);
    void this.run(c).catch((e) => console.error("[capsule] compaction stopped:", e));
    return true;
  }

  private async run(c: Current) {
    await this.shorten(c);
    if (c.closed && await this.mend(c)) await this.shorten(c);
    if (this.stopped) return;
    await this.finish(c);
  }

  /** Reloads a chat that closed on /compact, so that it can be tried once more. False: it was not reloaded, or somebody else has the chat now. */
  private async mend(c: Current): Promise<boolean> {
    const said = () => tryEvents(c.session, c.from)?.events.some((e) => e.type === "user.message");
    if (this.stopped || c.userTook || c.stopped || said()) return false;
    try {
      const { client, paseo } = await this.host;
      c.reopens = 0;
      await this.unqueueCompact(paseo, c);
      if (!(await this.reopen(client, paseo, c))) return false;
      // The reload can take minutes, in which the chat may have been taken over.
      const agent = await answered(agentOf(paseo, c.agentId));
      const queued = (await answered(paseo.agents.ref(c.agentId).queue.list())).items.some((i) => i.text !== COMPACT_COMMAND);
      await this.decide(c);
      const model = agent && modelOf(agent);
      const took = c.stopped ? "its turn was stopped" : !agent ? "Paseo does not show its chat" : this.takenBy(agent, tryEvents(c.session, c.from)?.events ?? [], queued)
        ?? (busy(agent) ? "it went on working" : model !== COMPACT.model && model !== c.model ? "the user picked another model" : null);
      if (took) {
        c.userTook = true;
        c.error = `Stopped, because ${took}.`;
        return false;
      }
    } catch (e) {
      console.error(`[capsule] the chat of ${c.me.seat} was not reloaded for another try:`, (e as Error).message);
      return false;
    }
    Object.assign(c, { closed: false, error: undefined, ended: false, canceled: undefined, retried: true, from: tryEvents(c.session, c.from)?.end ?? c.from });
    this.step(c, "switching");
    return true;
  }

  private async shorten(c: Current) {
    try {
      const { client, paseo } = await this.host;
      await upToDate(c.me.root);
      // /compact is a turn too.
      if (budgetStops(c.me.root)) throw new Error("The team's budget is used up.");
      // After a reload the chat is usually on it still.
      const now = c.retried ? await answered(agentOf(paseo, c.agentId)) : undefined;
      const there = !!now && modelOf(now) === COMPACT.model;
      if (c.model !== COMPACT.model && !there) await this.setModel(client, c, COMPACT.model, null);
      if (budgetStops(c.me.root)) throw new Error("The team's budget is used up.");
      this.step(c, "compacting");
      await paseo.agents.ref(c.agentId).send(COMPACT_COMMAND, { activeTurnBehavior: "queue", messageId: ownMessageId() });
      const done = await this.watch(client, c);
      if (done.success === false || done.compactionTokensUsed?.model !== COMPACT.model) throw new Error(`Copilot did not compact it with ${COMPACT.model}.`);
    } catch (e) {
      if (this.stopped) return;
      c.error = (e as Error).message;
      c.closed = MAYBE_CLOSED.test(c.error);
      console.error(`[capsule] ${c.me.seat} was not compacted:`, c.error);
    }
  }

  private compacted = (events: readonly Event[]) => events.find((e) => e.type === "session.compaction_complete" && e.data.trigger === "manual")?.data;

  /**
   * Whether the log has a compaction without an end, and whether a reload ended one: what was compacting does not go on in
   * a session that was resumed while not active anywhere. Copilot logs it as cancelled only when the chat is used again.
   */
  private compactions(events: readonly Event[]) {
    let open = 0, reloaded = false;
    for (const e of events) {
      if (e.type === "session.compaction_start") open++;
      else if (e.type === "session.compaction_complete") open--;
      else if (open > 0 && e.type === "session.resume" && e.data.sessionWasActive === false && e.data.alreadyInUse === false) { open = 0; reloaded = true; }
    }
    return { running: open > 0, reloaded };
  }

  /** Puts the model back after /compact and records it, so that what waits can be handed over. */
  private async endCompaction(client: Host["client"], paseo: PaseoApi, c: Current) {
    this.step(c, "restoring");
    await this.restoreOpen(client, paseo, c);
    // The user may have written while /compact was running: it still finishes. Not in a session that was closed.
    for (const stop = Date.now() + this.waits.turn; !c.over && c.reopens === undefined && Date.now() < stop && !this.stopped; await sleep(this.waits.poll)) {
      if (!this.compactions(tryEvents(c.session, c.from)?.events ?? []).running) break;
      if (c.refreshed) await this.useReloaded(client, c, await agentOf(paseo, c.agentId));
    }
    // The log shows the end of /compact a moment before Paseo says how its turn ended.
    for (const until = Date.now() + this.waits.hook; !c.ended && Date.now() < until && !this.stopped;) await sleep(this.waits.poll);
    await this.decide(c);
    if (this.stopped) return;
    const { events, end } = tryEvents(c.session, c.from) ?? { events: [], end: c.from };
    // A message that is in the log already was delivered before a restart.
    const said = events.filter((e) => e.type === "user.message").map((e) => String(e.data.content));
    if (c.me.role === "supervisor") for (const w of c.waiting) if (said.some((s) => s.includes(w))) delivered(c.me.root, w);
    c.waiting = c.waiting.filter((w) => !said.some((s) => s.includes(w)));
    if (!c.recorded) this.record(c, end);
    c.recorded = true;
    c.held = null;
    this.step(c, "delivering");
  }

  /** Goes back to the member's own model and hands over what is waiting. While that fails, everything stays here and the user is told. */
  private async finish(c: Current) {
    const { client, paseo } = await this.host;
    for (; ; await sleep(c.gated ? this.waits.look : this.waits.retry)) {
      if (this.stopped) return;
      try {
        if (!c.gated) await this.endCompaction(client, paseo, c);
        if (this.stopped) return;
        while (c.waiting.length) {
          if (c.going) {
            await this.confirmGoing(paseo, c);
            continue;
          }
          await this.decide(c);
          if (this.stopped) return;
          let agent = c.stopped ? undefined : await agentOf(paseo, c.agentId);
          // The state that passes the gate is the one it is sent with.
          if (!c.stopped && !this.may(c.agentId, agent, c.me)) {
            const byTurn = await this.repair?.(paseo, c.agentId).catch((e) => console.error("[capsule] a chat was not set up:", e));
            agent = await agentOf(paseo, c.agentId);
            if (!this.may(c.agentId, agent, c.me) && !byTurn) {
              this.warn(c.agentId, c.me, agent);
              throw new Unchecked(whyHeld(agent, this.waits.limit));
            }
          }
          // The member or the plugin may have been stopped during the lookup: nothing is awaited from here to the send.
          if (this.stopped) return;
          if (c.canceled && !c.stopped) continue;
          // It may all have been taken back while the chat was looked at.
          if (!c.waiting.length) continue;
          if (!c.stopped && mayStop(c.me.root)) {
            await upToDate(c.me.root);
            if (this.stopped) return;
            const over = budgetStops(c.me.root);
            // Into Paseo's queue it would go behind the running turn, which the budget could not stop any more.
            if (!over && busy(agent)) { await sleep(this.waits.poll); continue; }
            if (over) c.byBudget = true;
          }
          if (c.stopped || c.byBudget) {
            this.park(c);
            break;
          }
          if (Object.keys(c.taking ?? {}).length) {
            await this.confirmTaken(paseo, c);
            this.save(c.me.root);
            continue;
          }
          const batch = [...c.waiting], id = ownMessageId();
          this.delivering.set(c.agentId, batch);
          c.going = { id, texts: batch };
          this.save(c.me.root);
          try { await this.send(paseo, c.agentId, agent, batch.join(SEPARATOR), false, undefined, id); }
          catch (e) {
            // The budget filled at the last moment: looked at again above.
            if (e instanceof OverBudget) { delete c.going; continue; }
            // After a reopen the connection is not to be trusted: a send call that failed may have arrived.
            if (!MAYBE_CLOSED.test((e as Error).message) && !(c.reopens !== undefined && (e as { maybeSent?: boolean }).maybeSent)) throw e;
            this.unsure(c, batch, (e as Error).message);
          }
          finally { this.delivering.delete(c.agentId); }
          // What waits may have changed meanwhile.
          without(c, batch);
          delete c.going;
          this.save(c.me.root);
        }
        this.current.delete(c.agentId);
        return this.save(c.me.root);
      } catch (e) {
        if (this.stopped) return;
        const why = (e as Error).message;
        const waiting = `${c.waiting.length} message${c.waiting.length === 1 ? " is" : "s are"} waiting.`;
        if (e instanceof NotReopened) {
          if (!c.toldReload) this.notify(c, "needs its chat reloaded", `${why} ${waiting}`);
          c.toldReload = true;
        }
        // The user has been told by `warn`. From now on only the messages are left to do.
        else if (e instanceof Unchecked) c.gated = true;
        else if (!c.held) this.notify(c, "is held after compaction", `${why} ${waiting} Capsule tries again every ${this.waits.retry / 1000} seconds.${c.closed ? "" : ` You can also pick ${c.model} in its chat.`}`);
        c.held = why;
        this.save(c.me.root);
      }
    }
  }

  /** What waits moves to the kept entry, joined with what is there already: nothing of either is dropped. */
  private park(c: Current) {
    const k = this.kept.get(c.agentId);
    if (k) {
      c.waiting = joined(k, c);
      c.taking = { ...c.taking, ...k.taking };
      c.going ??= k.going;
      c.byBudget ||= k.byBudget;
    }
    c.swept = k?.swept;
    c.kept = true;
    this.kept.set(c.agentId, c);
  }

  /** Puts the member's model back. A chat whose session was closed under Capsule is reopened first. */
  private async restoreOpen(client: Host["client"], paseo: PaseoApi, c: Current) {
    for (;;) {
      if (c.closed) await this.unqueueCompact(paseo, c);
      try {
        await this.restore(client, paseo, c);
        c.closed = false;
        return;
      } catch (e) {
        if (!CLOSED.test((e as Error).message)) throw e;
        c.closed = true;
        c.reopens ??= 0;
        // Before the reload, so that not even the user's next message takes it along. Looked at again above.
        await this.unqueueCompact(paseo, c).catch(() => {});
        if (await this.reopen(client, paseo, c)) continue;
        if (c.reopens < REOPENS) throw e;
        const how = `"Reload agent" in the agent tab's menu, or paseo agent reload ${c.agentId}.`;
        throw new NotReopened(c.slow ? `Its chat is closed and the reload has not answered in ${WAIT.reload / 60_000} minutes. Capsule sends no second one and goes on looking. If it stays closed, reload it: ${how}`
          : `Its chat is closed and Capsule could not reopen it. Reload it: ${how}`);
      }
    }
  }

  /** Reloads a chat and waits as long as that takes (queue.ts); without the second connection, only as long as Paseo's client does. */
  async reloadChat(agentId: string, without: () => Promise<unknown>) {
    const host = await answered(this.host).catch(() => undefined);
    if (host?.client) await reload(host.client, agentId);
    else await answered(without());
  }

  /** Reloads a closed chat, at most twice for one compaction, never one that runs: that would cut off its turn. */
  private async reopen(client: Host["client"], paseo: PaseoApi, c: Current): Promise<boolean> {
    while (c.reopens! < REOPENS) {
      const status = (await answered(agentOf(paseo, c.agentId)))?.status;
      if (this.stopped || !status || status === "running" || status === "initializing") return false;
      c.reopens!++;
      this.save(c.me.root);
      try {
        await reload(client, c.agentId);
        return true;
      } catch (e) {
        if (e instanceof StillReloading) {
          c.slow = true;
          c.reopens = REOPENS;
        }
        console.error(`[capsule] the chat of ${c.me.seat} was not reopened:`, (e as Error).message);
      }
    }
    return false;
  }

  /** A /compact that Paseo still holds would reach the member as ordinary text, with whatever is sent next. */
  private async unqueueCompact(paseo: PaseoApi, c: Current) {
    const queue = paseo.agents.ref(c.agentId).queue;
    for (const i of (await answered(queue.list())).items) if (i.text === COMPACT_COMMAND) await answered(queue.withdraw(i.id));
  }

  /** A send that failed with the chat closing may still be in Paseo's queue, so it is not sent again: the text is kept and somebody is told. */
  private unsure(c: Current, batch: string[], why: string) {
    const file = join(".team", "out", `compaction-${c.id}-unsent.md`), name = shownName(c.me.seat);
    mkdirSync(join(c.me.root, ".team", "out"), { recursive: true });
    writeTextAtomic(join(c.me.root, file), `${batch.join(SEPARATOR)}\n`);
    const said = `It is not known whether a message reached ${name} (${why}). Capsule does not send it again; its text is in ${file}.`;
    this.notify(c, "may not have got a message", said);
    if (c.me.role === "supervisor") for (const w of batch) delivered(c.me.root, w);
    const supervisor = openTeam(c.me.root)?.local().supervisor;
    if (c.me.role === "seat" && supervisor) void this.host.then(({ paseo }) => this.wake(paseo, supervisor, `[notice: compaction] [capsule → supervisor] ${said}`)).catch((e) => console.error("[capsule] the supervisor was not told:", e));
  }

  private async restore(client: Host["client"], paseo: PaseoApi, c: Current) {
    const picked = tryEvents(c.session, c.from)?.events.findLast((e) => e.type === "session.model_change")?.data.newModel;
    const now = await agentOf(paseo, c.agentId);
    // Moved to another provider in Paseo: there is no Copilot chat to give a model to.
    if (now && now.provider !== "copilot") return;
    // Never left, or the user picked another model meanwhile: that choice stays.
    if (c.model === COMPACT.model || (now && modelOf(now) !== COMPACT.model && picked !== COMPACT.model)) {
      const model = now && modelOf(now);
      // Nothing to put back, but nothing may go to a closed chat: a call that changes nothing shows it. The watch may
      // have ended for another reason before it looked, so an error is looked into here too.
      if ((c.closed || now?.status === "error") && model) await client.applyAgentConfig(c.agentId, { modelId: model }, { expectedProvider: "copilot" })
        .catch((e: Error) => { if (c.closed || CLOSED.test(e.message)) throw e; });
      return;
    }
    await this.setModel(client, c, c.model, c.thinking);
  }

  private async setModel(client: Host["client"], c: Current, model: string, thinking: string | null) {
    const end = tryEvents(c.session, c.from)?.end ?? c.from;
    await client.applyAgentConfig(c.agentId, { modelId: model, ...(thinking ? { thinkingOptionId: thinking } : {}) }, { expectedProvider: "copilot" });
    const { paseo } = await this.host;
    for (const stop = Date.now() + this.waits.confirm; Date.now() < stop && !this.stopped; await sleep(this.waits.poll)) {
      const log = tryEvents(c.session, end);
      const change = log?.events.findLast((e) => e.type === "session.model_change");
      const agent = await agentOf(paseo, c.agentId);
      // Without the log, Paseo's word is all there is; waiting for the log would hold the messages.
      if (!log && agent && modelOf(agent) === model) return;
      if (change?.data.newModel !== model || !agent || modelOf(agent) !== model) continue;
      if (!thinking || change.data.reasoningEffort === thinking) return;
      // During a turn Copilot applies the effort at once but the model only afterwards, which can drop the effort.
      await client.applyAgentConfig(c.agentId, { thinkingOptionId: thinking }, { expectedProvider: "copilot" });
    }
    throw new Error(`The switch to ${model} was not confirmed.`);
  }

  /** Waits for the compaction to show up in the log. Stops at once when the user writes in the chat, stops it or picks a model. */
  private async watch(client: Host["client"], c: Current): Promise<any> {
    const { paseo } = await this.host;
    for (const stop = Date.now() + this.waits.turn; Date.now() < stop; await sleep(this.waits.poll)) {
      if (this.stopped) throw new Error("The plugin stopped.");
      const agent = await agentOf(paseo, c.agentId);
      await this.decide(c);
      if (c.stopped) throw new Error("Stopped, because its turn was stopped.");
      const { events } = readEvents(c.session, c.from);
      const items = await paseo.agents.ref(c.agentId).queue.list().then((q) => q.items.filter((i) => i.text !== COMPACT_COMMAND), () => []);
      const queued = items.length > 0;
      // What waits in a queue that Paseo does not hold goes out by itself: then somebody wrote, and nobody stopped the member.
      if (!items.some((i) => !i.held)) this.stoppedIn(c, events);
      const took = this.takenBy(agent, events, queued);
      if (took) {
        c.userTook = true;
        throw new Error(`Stopped, because ${took}.`);
      }
      // A closed session never finishes /compact, and no hook says so: a call that changes nothing does.
      if (agent?.status === "error") await answered(client.applyAgentConfig(c.agentId, { modelId: COMPACT.model }, { expectedProvider: "copilot" }))
        .catch((e: Error) => { if (CLOSED.test(e.message)) throw e; });
      if (this.compactions(events).running) await this.useReloaded(client, c, agent);
      const done = agent?.status === "idle" && this.compacted(events);
      if (done) return done;
      if (agent?.status === "idle" && this.compactions(events).reloaded) throw new Error("Its chat was reloaded, which ended the compaction.");
    }
    throw new Error(`The compaction did not finish in ${this.waits.turn / 1000} seconds.`);
  }

  /** Why the chat is no longer Capsule's to compact, or null. */
  private takenBy(agent: PaseoAgent | undefined, events: readonly Event[], queued: boolean): string | null {
    const model = events.findLast((e) => e.type === "session.model_change")?.data.newModel;
    return agent && agent.provider !== "copilot" ? "its chat was moved to another provider"
      : queued || events.some((e) => e.type === "user.message") ? "someone wrote in its chat"
      : model && model !== COMPACT.model ? "the user picked another model" : events.some((e) => e.type === "abort") ? "its turn was stopped" : null;
  }

  /**
   * Copilot writes a reload's session.resume only when the chat is next used. Setting what the chat has already uses it and
   * changes nothing; whether the compaction has ended is still read from the log.
   */
  private async useReloaded(client: Host["client"], c: Current, agent: PaseoAgent | undefined) {
    const model = agent && modelOf(agent), thinkingOptionId = agent?.runtimeInfo?.thinkingOptionId;
    if (!c.refreshed || agent?.status !== "idle" || !model) return;
    // The reload may still be under way; the next look tries again.
    await answered(client.applyAgentConfig(c.agentId, { modelId: model, ...(thinkingOptionId ? { thinkingOptionId } : {}) }, { expectedProvider: "copilot" }))
      .catch((e: Error) => console.error(`[capsule] the reloaded chat of ${c.me.seat} did not answer:`, e.message));
  }

  /** A stop during the compaction is one of the member's turns like any other, though nothing else looks at this turn's end. */
  private stoppedIn(c: Current, events: readonly Event[]) {
    if (events.findLast((e) => e.type === "abort" || e.type === "user.message")?.type === "abort") this.halt(c);
  }

  private record(c: Current, end: number) {
    const done = this.compacted(tryEvents(c.session, c.from)?.events ?? []);
    const ok = !!done && done.success !== false;
    if (ok) c.error = undefined;
    // Only what the log shows at the end says whether the second try failed.
    else if (c.retried && c.error) {
      c.error = `Capsule reloaded its chat and tried once more: ${c.error}`;
      this.notify(c, "was not shortened", c.error);
    }
    saveEntry(c.me.root, { id: c.id, at: c.at, member: c.me.seat, agent: c.agentId, session: c.session, model: c.model, reason: c.reason, compacted: ok, error: c.error ?? null,
      before: c.tokens, after: ok ? done.postCompactionTokens : null, aiu: round(aiu(done?.compactionTokensUsed)), seconds: Math.round((Date.now() - Date.parse(c.at)) / 1000), waited: c.waiting.length,
      first: null, resumed: !ok, end });
  }

  /** The first message after a compaction carries the role and the open work, unless the member already went on without them. Any other carries the role if it has changed. */
  private async send(paseo: PaseoApi, agentId: string, agent: PaseoAgent | undefined, text: string, interrupt = false, bound = <T>(call: Promise<T>) => call, id = ownMessageId()) {
    if (inactive(agent)) return;
    const me = agent && identityOf(agent.metadata);
    const entry = me && lastEntry(me.root, agentId);
    const board = me && openTeam(me.root);
  // "interrupt" cancels a running /compact.
  const how = { activeTurnBehavior: interrupt && !this.claude.active(agentId) && !(await this.waitsForTurn?.(paseo, agentId)) ? "interrupt" : "queue" } as const;
    // An instance that is shutting down sends nothing; the error keeps what waits saved for the next one.
    const out = (message: string) => {
      if (this.stopped) throw new Error("The plugin stopped, so nothing was sent.");
      // Without the member it is not known whether "@" must be escaped. The gate lets an unseen one through only after its limit.
      const unseen = this.unseen.get(agentId);
      if (!agent && !unseen) throw new Error("Paseo did not show the member, so nothing was sent. Try again.");
      // Nothing is awaited between this and the send. A message that was to interrupt but will queue instead would start a turn later.
      if (me && mayStop(me.root) && (budgetStops(me.root) || (interrupt && how.activeTurnBehavior === "queue" && busy(agent)))) throw new OverBudget();
      return paseo.agents.ref(agentId).send((agent ? agent.provider === "claude" : unseen!.provider !== "copilot") ? noMentions(message) : message, { ...how, messageId: id }).catch((e: Error) => { throw Object.assign(e, { maybeSent: true }); });
    };
    if (!me || !board) return bound(out(text));
    const first = entry && !entry.resumed;
    const resume = first && !tryEvents(entry.session, entry.end)?.events.some((e) => e.type === "user.message");
    const changed = resume ? undefined : news(board, me, agentId);
    const sent = changed?.sent ?? (first ? told(board, me, agentId) : undefined);
    const page = resume && me.role === "supervisor" ? await answered(this.page?.(paseo, board, me.root) ?? Promise.resolve("")).catch((e) => void console.error("[capsule] the team page could not be made:", e)) : undefined;
    // What the supervisor gets anyway carries the signals that are due. The message after a compaction has the team page instead.
    const noticed = !resume && me.role === "supervisor" ? attach(board, me.root) : undefined;
    const whole = noticed?.text ? `${text}\n\n${noticed.text}` : text;
    const ask = resume && me.role === "supervisor" && !askedKnowledge(board);
    const knows = resume && me.role === "supervisor" ? loaded(board) : "";
    // The message after a compaction repeats the role, but not the skill news that is owed.
    const owed = resume ? owedSkills(board, me.seat) : undefined;
    const release = claim(agentId);
    try {
      await bound(out(resume ? [resumeMessage({ board, me, open: openWork(board, me, entry.session, text), text, page: page || undefined, knows, note: [goneNote(board, me), ask ? ASK_KNOWLEDGE : ""].filter(Boolean).join("\n\n") }), owed?.text].filter(Boolean).join("\n\n") : changed ? `${whole}\n\n---\n\n${changed.text}` : whole));
      sent?.();
      if (ask) noteAsked(board);
      owed?.sent();
      noticed?.sent();
      if (me.role === "supervisor") delivered(me.root, text);
    } finally { release(); }
    // A supervisor that was overtaken is done only once `news` has brought it what it knows.
    if (first && (resume || me.role !== "supervisor") && openTeam(me.root)) markResumed(me.root, agentId);
  }

  /** The first turn after a compaction shows what it really saved. */
  async turnEnded(agentId: string, me: Identity) {
    if (!openTeam(me.root)) return;
    const entry = lastEntry(me.root, agentId);
    if (!entry?.compacted || entry.first || this.busy(agentId)) return;
    await sleep(this.waits.flush); // Copilot writes the last usage record just after the turn.
    if (!openTeam(me.root)) return; // a newer version may have taken over meanwhile
    const uses = (tryEvents(entry.session, entry.end)?.events ?? []).filter((e) => e.type === "session.usage_record").map((e) => e.data.usage);
    if (uses.length) saveEntry(me.root, { ...lastEntry(me.root, agentId)!, first: { input: uses[0].inputTokens, aiu: round(aiu(uses[0])), calls: uses.length, turn_aiu: round(uses.reduce((n, u) => n + aiu(u), 0)) } });
  }

  private step(c: Current, step: Current["step"]) {
    c.step = step;
    this.save(c.me.root);
  }

  private save(root: string) {
    if (this.stopped && !openTeam(root)) return;
    writeTextAtomic(currentFile(root), JSON.stringify([...this.current.values(), ...this.kept.values()].filter((c) => c.me.root === root), null, 1));
  }

  private notify(c: Current, title: string, body: string) {
    void this.notifications.send({ title: `${shownName(c.me.seat)} ${title}`, body, key: `capsule-compact-${c.id}`, open: { type: "agent", agentId: c.agentId } })
      .catch((e: unknown) => console.error("[capsule] notification failed:", e));
  }

  /** After a plugin restart: a compaction that was under way is not resumed. What it reached is kept, the model goes back and the messages go out. */
  recover(root: string) {
    if (this.recovered.has(root) || !openTeam(root)) return;
    this.recovered.add(root);
    const board = openTeam(root)!, ran = readJson<{ ranAt?: Record<string, number> }>(join(root, ".team", "run", "watch.json"), {}).ranAt ?? {};
    for (const c of readJson<Current[]>(currentFile(root), [])) {
      if (c.kept) { this.kept.set(c.agentId, c); continue; }
      this.current.set(c.agentId, c);
      // A member that was not in a turn lately (or whose team waits for the user) is not messaged at startup: its messages stay queued until a deliberate continuation.
      if (waitsAfterClose(board) || Date.now() - (ran[c.agentId] ?? 0) > 12 * 3_600_000) { (this.parked.get(root) ?? this.parked.set(root, []).get(root)!).push(c); continue; }
      this.resume(c);
    }
  }

  private resume(c: Current) {
    void (async () => {
      const { paseo } = await this.host;
      c.error = "The plugin was restarted meanwhile.";
      // Let a turn that is still running on the cheap model end first.
      for (const stop = Date.now() + this.waits.turn; Date.now() < stop && !this.stopped && (await agentOf(paseo, c.agentId))?.status === "running";) await sleep(this.waits.poll);
      this.stoppedIn(c, tryEvents(c.session, c.from)?.events ?? []);
      await this.finish(c);
    })().catch((e) => console.error("[capsule] recovery failed:", e));
  }

  /** A deliberate continuation (a real turn or the Continue button): the interrupted compactions that were left alone go on, once. */
  release(root: string) {
    for (const c of this.parked.get(root)?.splice(0) ?? []) this.resume(c);
  }

  stop() {
    this.stopped = true;
  }
}

/** The member's open work: for a seat the assignments as it received them, for the supervisor the board. */
export function openWork(board: Board, me: Identity, session: string, text: string): string[] {
  const rows = board.open().filter((r) => me.role === "supervisor" || (r.seat === me.seat && r.status !== "reported" && !isWaiting(r.status)));
  const short = () => rows.map((r) => `- ${r.id} ${r.seat} [${r.status}]: ${r.summary}`);
  if (me.role === "supervisor") return short();
  // Without a session there is no log of what was received.
  const log = session ? tryEvents(session) : undefined;
  if (!log) return short();
  // Message by message: all of them joined can be longer than a string may be.
  const said = log.events.filter((e) => e.type === "user.message").map((e) => String(e.data.content));
  return rows.flatMap((r) => [...new Set(said.flatMap((m) => receivedAssignments(m, r.id)))]).filter((w) => !text.includes(w));
}
