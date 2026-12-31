// Answers the permission requests of a team: all at once, with a record, except for what waits for the user (stops.ts).
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import type { AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { denialFor, GO_ON, SCREEN, shownName, type Audit, type Judged, type PendingRequest } from "../shared/team.ts";
import { delegated, setDecides } from "./decide-setting.ts";
import type { Decides } from "./decides.ts";
import { marked, UNCHECKED } from "./decides.ts";
import { addLine, readValues } from "./files.ts";
import { ownMessageId } from "./instructions.ts";
import { noMentions } from "./claude.ts";
import { narrowed, passesOn, REFUSED, Turns } from "./origin.ts";
import { answered } from "./queue.ts";
import { hearsEvents, receives } from "./receivers.ts";
import { free } from "./permissions.ts";
import { answerable, command, describe, editedFiles, folderOf, judge, ownTool, timerRefusal } from "./rules.ts";
import { allowForGood, extraFiles, findTeam, hasClaudeRules, identityOf, openTeam, standingOf, unreported } from "./team.ts";
import { worktreeOf } from "./worktree.ts";

const GIT_GAP_MS = 2_000, RETRIES = 3, RETRY_MS = 300;
/** How long after a request arrives at the hook it is looked for again while Paseo does not list it. Paseo 0.23.0 lists it only once all plugins'
 * permission hooks have returned, each within 30 seconds. Past these, the last wait repeats for as long as the member's turn runs. */
const UNLISTED_MS = [20, 80, 300, 600, 1_000, 2_000, 4_000, 8_000, 16_000, 16_000];
/** How long a supervisor's answer is waited for before it counts as not confirmed. */
const CONFIRM_MS = 10_000;
/** How long after a denial another message is waited for: Paseo reports a request as ended before the turn of the message that ended it starts. */
const SETTLE_MS = 1_000;
/** Paseo ends the plugin's process 2 s after it asked it to stop. */
const END_MS = 1_500;
/** What Paseo and its providers give as the reason when nobody denied: a message or a stop took the request's place, or its turn ended. */
const ENDED = new Set(["Permission request canceled", "Interrupted", "Turn failed", "Session replaced after rewind", "The user answered with a message instead of approving. Their message follows."]);
/** The call that a request is for: Copilot and Claude name it differently. */
export const callOf = (r: AgentPermissionRequest) => { const id = r.metadata?.toolCallId ?? r.metadata?.toolUseId; return typeof id === "string" ? id : undefined; };
type Asking = { agent: { metadata?: PaseoAgent["metadata"] | null; cwd?: string }; request: AgentPermissionRequest };
/** Reads something that a damaged file can make fail. */
function attempt<V>(read: () => V, otherwise: V): V {
  try { return read(); } catch (e) { console.error("[capsule] went on without a part of the team's files:", e); return otherwise; }
}
const WRITES_GIT = /\bgit\b[^;|&\n]{0,1000}\s(add|commit|rm|mv|merge|rebase|reset|checkout|switch|restore|stash|cherry-pick|revert|am|apply|pull)\b/;
/** `done`: answered, waiting for Paseo to confirm. */
export type Item = PendingRequest & { root: string; /** As it came. */ asking: Asking; offer?: { key: string; text: string }; standing?: string; worth?: string; done: boolean; call?: string; /** When the user was asked. */ asked?: number; /** The member's turns when it asked. */ turn: number;
  /** It waits for the supervisor, not the user. */ judging?: boolean; /** It is from a turn that may not change things: it never goes to the user. */ locked?: PaseoApi; /** Its denial was sent once. */ refused?: true; /** Not all that it runs can be compared. */ unchecked?: boolean; /** What another answer did, when it beat the supervisor's. */ winner?: "allowed" | "denied" | "ended"; /** The user was asked after the supervisor's answer was not confirmed. */ carded?: true; /** Whether it still would do what the supervisor saw. */ same?: () => boolean; /** The supervisor passed it on, so it is not told that it waits. */ supervisorKnows?: boolean; /** A line of the supervisor's answer is on record already, so the next one is not counted. */ recorded?: true; /** The supervisor's reason for its answer. */ why?: string; /** Paseo has not listed it yet, so no card shows it here. */ unlisted?: boolean };
/** Who answered. "rule" stands for a declined request; a record may also have it for an allowed one. "unknown": the user's Allow once and the supervisor's cannot be told apart. */
type By = "auto" | "user" | "rule" | "supervisor" | "unknown";
/** A line of the log. `standing`: the permission for good that let it pass. `worth`: why it is worth a look. `why`: the supervisor's reason. */
type Line = { at: string; member: string; by: By; decision: string; title?: string; reason: string; what: string; standing?: string; worth?: string; why?: string; /** The answer to a request that has a line already. */ again?: true };
const AUDIT_ROWS = 100, JUDGED_ROWS = 20;
const shortId = (requestId: string) => createHash("sha256").update(requestId).digest("hex").slice(0, 6);
const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const logFile = (root: string) => join(root, ".team", "run", "permissions.jsonl");

const ALWAYS = "was answered with Always allow in the chat, so Copilot no longer asks about such commands there, and Capsule cannot check or record them";
const DONE: Record<string, string> = { run: "ran", use: "used", edit: "edited", delete: "deleted", move: "moved", reach: "reached" };
/** When a member waited for an answer to a request, from the log. */
export const waitsOf = (root: string, member: string): [number, number][] =>
  readValues<Line & { waited_ms?: number }>(logFile(root), (l) => l.member === member && !!l.waited_ms).map((l) => [Date.parse(l.at) - l.waited_ms!, Date.parse(l.at)]);

/** The log keeps what was asked. In the list it has happened. */
const did = (title = "") => title.replace(/^wants to (\w+)/, (all, verb: string) => DONE[verb] ?? all);
const ANSWERED: Record<string, string> = { allow: "allowed", deny: "said no", user: "passed to you", unconfirmed: "answered, not confirmed by Paseo" };
/** A record can have "supervisor" lines too, without a reason of its own. */
const decided = (l: Line) => l.by === "supervisor" && !!l.why;
const row = (l: Line) => ({ at: l.at, member: l.member, title: l.decision === "allow" || l.decision === "always" ? did(l.title) : (l.title ?? ""), what: clip(l.what, 400),
  reason: l.decision === "always" ? ALWAYS : l.worth! });
const sameAnswer = (a: AgentPermissionResponse, b: AgentPermissionResponse) => a.behavior === b.behavior &&
  (a.behavior === "deny" ? a.message === (b as typeof a).message : (b as typeof a).selectedActionId !== "allow_always");
const worthALook = (l: Line) => l.decision === "always" || (l.by === "auto" && !!l.worth);

/** A notification that opens the Team screen: Paseo drops one that opens a chat the user is looking at. True: it was sent. */
export async function alert(notifications: PluginNotifications, workspaceId: string | undefined, key: string, title: string, body: string): Promise<boolean> {
  try {
    return (await notifications.send({ title, body, key: `capsule-${key}`, open: { type: "screen", screenId: SCREEN, ...(workspaceId ? { params: { workspaceId } } : {}) } })).status === "sent";
  } catch (e) {
    console.error("[capsule] notification failed:", e);
    return false;
  }
}

export class Approvals {
  private readonly items = new Map<string, Item>();
  private readonly answeredBy = new Map<string, By>();
  /** Commands that were allowed, by whom. Copilot asks up to three times about one command: its paths, its URL, then the command. */
  private readonly allowed = new Map<string, By>();
  /** For commands the supervisor allowed: whether they would still do what it saw. */
  private readonly checks = new Map<string, () => boolean>();
  /** Seats that have reported in the turn they are in. With a server left running Paseo never sees that turn end, so new work must not queue behind it. */
  readonly reported = new Set<string>();
  /** By agent and call: the files of the edits that were allowed. For some models the timeline names no file, only the request does. */
  private readonly edited = new Map<string, Map<string, Set<string>>>();
  /** By team: when the next command that writes to git may start. Two started together collide on the shared checkout's index lock. */
  private readonly gitFree = new Map<string, number>();
  private readonly audits = new Map<string, Audit>();
  /** By agent: the turns it has started since the plugin did. */
  private readonly turns = new Map<string, number>();
  settleMs = SETTLE_MS;
  confirmMs = CONFIRM_MS;
  unlistedMs = UNLISTED_MS;
  /** Supervisor's answers on their way to Paseo. */
  private readonly awaited = new Map<string, { sent: AgentPermissionResponse; by?: By; got?: (by: By) => void }>();
  private readonly noting = new Set<Promise<void>>();
  private ending?: PaseoApi;
  private stopped = false;
  private readonly notifications: PluginNotifications;

  constructor(notifications: PluginNotifications) {
    this.notifications = notifications;
  }

  /** A request to the user that no agent can answer: it only notifies, and the answer comes from the Team screen. */
  async tell(agentId: string, key: string, title: string, body: string) {
    await this.notifications.send({ title, body, key: `capsule-${key}`, open: { type: "agent", agentId } }).catch((e: unknown) => void console.error("[capsule] notification failed:", e));
  }

  alert(workspaceId: string | undefined, key: string, title: string, body: string): Promise<boolean> {
    return alert(this.notifications, workspaceId, key, title, body);
  }

  /** What waits for the user; with `all` also what waits for the supervisor, which holds the team up as much. */
  pending(root: string, all = false): PendingRequest[] {
    return [...this.items.values()].filter((i) => i.root === root && !i.done && !i.unlisted && (all || !i.judging)).sort((a, b) => a.since - b.since)
      .map(({ root: _root, asking: _asking, done: _done, call: _call, asked: _asked, offer: _offer, standing: _standing, worth: _worth, turn: _turn, judging: _judging, locked: _locked, refused: _refused, unchecked: _unchecked, same: _same, supervisorKnows: _knows, why: _why, recorded: _recorded, unlisted: _unlisted, ...item }) => ({
        ...item, title: marked(item.title), what: marked(item.what), reason: marked(item.reason), always: item.always && marked(item.always), ...(item.passed ? { passed: marked(item.passed) } : {}),
      }));
  }

  withUser(root: string, agentId: string) {
    return [...this.items.values()].flatMap((i) => (i.root === root && i.agentId === agentId && !i.done && i.asked && !i.supervisorKnows ? [{ id: i.id, requestId: i.requestId, title: i.title, asked: i.asked }] : []));
  }

  /** Set where the team's tools are made: what the supervisor may answer. */
  decides?: Decides;

  /** What started each member's turn. */
  readonly origins = new Turns();

  /** Whether this request still waits for an answer. */
  current(item: Item) {
    return this.items.get(item.requestId) === item && !item.done;
  }

  /** The supervisor left a request to the user. */
  passed(item: Item, why: string) {
    addLine(logFile(item.root), { at: new Date().toISOString(), member: item.member, by: "supervisor", decision: "user", why, title: item.title, reason: item.reason, what: clip(item.what, 1000) } satisfies Line, "who answered a request");
    this.audits.delete(item.root);
  }

  /** Called when a request of a team was answered or ended. */
  onAnswered?: (root: string) => void;

  /** What was approved automatically, and what of it is worth a look. */
  audit(root: string): Audit {
    let a = this.audits.get(root);
    if (!a) {
      const lines = readValues<Line>(logFile(root), (l) => l.by === "auto" || l.decision === "always"), worth = lines.filter(worthALook);
      this.audits.set(root, a = { approved: lines.filter((l) => l.by === "auto").length, worth: worth.length, rows: worth.slice(-AUDIT_ROWS).reverse().map(row) });
    }
    return a;
  }

  /** What the supervisor decided or passed on, newest first. */
  judgedBySupervisor(root: string): Judged[] {
    return readValues<Line>(logFile(root), decided).slice(-JUDGED_ROWS).reverse()
      .map((l) => ({ at: l.at, member: l.member, what: clip(l.what, 300), answer: ANSWERED[l.decision] ?? l.decision, why: l.why! }));
  }

  /** The user allows for good what a waiting request asks for, in the words that its card shows. It is then judged anew, like the others that ask for the same. */
  async always(paseo: PaseoApi, root: string, requestId: string) {
    const offer = this.items.get(requestId)?.offer, board = openTeam(root);
    if (!offer || !board) throw new Error("This request was already answered.");
    allowForGood(board, offer);
    this.note(root, `allows for good: ${offer.text}`);
    for (const [id, i] of [...this.items]) if (i.root === root && !i.done && i.offer?.key === offer.key) {
      this.decides?.drop(id);
      this.decides?.allowed(root, i.member);
      this.items.delete(id);
      await this.consider(paseo, i.agentId, id, i.since, i.asking);
    }
  }

  takeBack(root: string, key: string) {
    const board = openTeam(root), was = board && standingOf(board).find((s) => s.key === key);
    if (!was) return;
    allowForGood(board, was, false);
    this.note(root, `no longer allows for good: ${was.text}`);
  }

  notePermissions(root: string, member: string, mode: string) {
    this.note(root, `permissions of ${member}: ${mode}`);
  }

  private note(root: string, what: string, where = "Team") {
    addLine(logFile(root), { at: new Date().toISOString(), member: "user", by: "setting", decision: "setting", reason: `changed on the ${where} screen`, what }, "a setting");
  }

  /** The user's choice in the team's settings or on the card. */
  async chooseDecides(root: string, on: boolean) {
    setDecides(root, on);
    this.note(root, on ? "who decides: the supervisor, and you the risky ones" : "who decides: you, everything", "Team settings");
    await this.decides?.recheck(root);
  }

  /** A request that the permission hook saw. Paseo 0.23.0 has not listed it yet, and nothing is answered before it does. */
  arrived(paseo: PaseoApi, agentId: string, asking: Asking) {
    return this.consider(paseo, agentId, asking.request.id, undefined, asking, false, true);
  }

  /**
   * A request became pending, or was found pending at startup (`restarted`: then only the user is asked). `known`: the agent and the request as they were last seen,
   * for when Paseo does not answer, unless `unlisted`: it was never seen listed. Whatever goes wrong here, the request ends with the user.
   */
  async consider(paseo: PaseoApi, agentId: string, requestId: string, since = Date.now(), known?: Asking, restarted = false, unlisted = false) {
    if (this.items.has(requestId)) return;
    // Known from the start, so that an answer from the user while Paseo is still being asked is not lost.
    const early = known && this.register(agentId, requestId, since, known);
    // A card for a request that Paseo has not listed could not be answered.
    if (early && unlisted) early.unlisted = true;
    const asking = await this.look(paseo, agentId, requestId, known, unlisted);
    // Meanwhile somebody can have answered it, or it came in another way too. If Paseo no longer lists it, its answer is on the way.
    if (this.items.get(requestId) !== early) return;
    if (!asking) { if (early) early.done = true; return; }
    const { agent, request } = asking, me = identityOf(agent.metadata), item = early ?? this.register(agentId, requestId, since, asking);
    if (!me || !item) return;
    try {
      // Without the team's files, or a part of them, there are no owners and no permissions for good. The stop list needs neither.
      const board = attempt(() => findTeam(me.root)?.board, undefined), from = <V>(read: (b: NonNullable<typeof board>) => V, none: V) => (board ? attempt(() => read(board), none) : none);
      const cwd = agent.cwd ?? me.root, tree = from((b) => worktreeOf(b, me.seat, cwd), undefined);
      // In a mode that the user picked for this member, what the mode asks is his: no rules, no supervisor. Capsule's own tools still pass.
      const own = attempt(() => free(me.root, me.seat, agent as PaseoAgent, hasClaudeRules(agent as PaseoAgent)), undefined);
      if (own && !ownTool(request) && !timerRefusal(request, { root: tree?.root ?? me.root, apart: tree?.apart, cwd, role: me.role, seat: me.seat, owners: [] })) {
        Object.assign(item, { call: undefined, reason: "", offer: undefined, always: null });
        return await this.toUser(item, request.kind === "question" ? "asks a question" : `is asked for by its provider's ${own.label} mode`);
      }
      const context = () => ({ root: tree?.root ?? me.root, apart: tree?.apart, cwd, role: me.role, seat: me.seat, owners: from((b) => b.seats().map((s) => ({ name: s.name, owns: s.owns ?? [] })), []),
        extra: from((b) => extraFiles(b, me.seat), []), standing: from(standingOf, []), decides: delegated(me.root) });
      // A member that events reach may change things by itself only in a turn that an assignment or the user started. So may any member
      // in a turn that got text of an event or of such a turn.
      const receiver = me.role === "seat" && !!board && attempt(() => receives(me.root, board, me.seat), true);
      const found = me.role === "seat" && !!board && attempt(() => hearsEvents(me.root), true) ? await this.origins.lockOf(paseo, agentId) : undefined;
      // Without knowing, a member that receives no events is held back only in a team that has one that does.
      const lock = receiver || this.origins.guarded(agentId) || passesOn(found) || (!!found?.unsure && !!from((b) => b.seats().some((s) => attempt(() => receives(me.root, b, s.name), true)), true)) ? found : undefined;
      if (this.items.get(requestId) !== item) return;
      const open = lock ? from((b) => unreported(b, me.seat).map((r) => r.id), []) : [];
      // A member in its own worktree has that as its workspace, not the team's checkout.
      const where = { cwd, root: cwd };
      const judged = () => narrowed(judge(request, context()), request, lock, open, where);
      const { deny, stop, user, production, hidden, offer, standing, worth } = judged();
      if (lock && stop && !user && stop !== judge(request, context()).stop) item.locked = paseo;
      const text = command(request), id = callOf(request), call = text && id ? `${agentId} ${id}\n${text}` : undefined, before = call && this.allowed.get(call);
      // What the supervisor allowed covers the next question about the same call only while it would still do the same.
      const waits = !!stop && before !== "user" && !(before === "supervisor" && !hidden && !user && delegated(me.root) && !!this.checks.get(call!)?.());
      Object.assign(item, { call, standing, reason: deny ? "goes around the team's own tools" : waits ? stop : standing ? `you always allow ${standing}` : "", worth: before ? undefined : worth, offer: board && waits ? offer : undefined, always: board && waits ? offer?.text ?? null : null } satisfies Partial<Item>);
      if (deny) await this.answer(paseo, item, "rule", { behavior: "deny", message: deny });
      else if (!waits) await this.allow(paseo, item);
      else if ((restarted && !item.locked) || !item.simple || !(await this.toSupervisor(paseo, item, { user: !!user, production: !!production, hidden: !!hidden, command: text ?? item.what, cwd: attempt(() => folderOf(request, cwd), cwd), root: tree?.root ?? me.root, role: me.role, again: judged }))) await this.toUser(item, stop);
    } catch (e) {
      console.error("[capsule] could not judge a request:", e);
      if (this.items.has(requestId) && !item.asked) { item.done = false; await this.toUser(item, `could not be checked (${(e as Error).message})`); }
    }
  }

  private async toSupervisor(paseo: PaseoApi, item: Item, asked: Parameters<Decides["offer"]>[2]) {
    try { return (await this.decides?.offer(paseo, item, asked)) ?? false; } catch (e) {
      console.error("[capsule] the supervisor could not be asked:", e);
      return false;
    }
  }

  private register(agentId: string, requestId: string, since: number, asking: Asking): Item | undefined {
    const { agent, request } = asking, me = identityOf(agent.metadata);
    if (!me) return;
    const about = attempt(() => describe(request, me.root), { title: "asks for something", what: request.title ?? request.name });
    const item: Item = { id: shortId(requestId), requestId, agentId, root: me.root, asking, member: me.seat, ...about, since, turn: this.turns.get(agentId) ?? 0, done: false, reason: "", always: null, simple: request.kind === "tool" && answerable(request) };
    this.items.set(requestId, item);
    return item;
  }

  /**
   * The agent and its request as Paseo has them now. Asks again if Paseo does not answer, or does not list the request yet. For an `unlisted` one it returns
   * nothing until Paseo lists it: an answer sent before that would reach the provider past whoever still holds the request back.
   */
  private async look(paseo: PaseoApi, agentId: string, requestId: string, known?: Asking, unlisted = false): Promise<Asking | undefined> {
    const early = this.items.get(requestId);
    const waits = unlisted ? this.unlistedMs : Array<number>(RETRIES).fill(RETRY_MS);
    for (let round = 0, failures = 0; ; ) {
      let failed = false;
      const agent = (await paseo.agents.ref(agentId).refresh().catch(() => void (failed = true)))?.agent, request = agent?.pendingPermissions.find((r) => r.id === requestId);
      if (agent && request) {
        if (early) delete early.unlisted;
        return { agent, request };
      }
      // Answered while we asked.
      if (this.items.get(requestId) !== early) return;
      if (unlisted) {
        if (this.stopped) return;
        const late = round >= waits.length;
        // A turn that is over takes its requests with it.
        if (late && ((this.turns.get(agentId) ?? 0) !== early?.turn || (!failed && (!agent || agent.archivedAt || !["running", "initializing"].includes(agent.status))))) return;
        await new Promise((r) => {
          const timer = setTimeout(r, waits[Math.min(round, waits.length - 1)]);
          if (late) timer.unref();
        });
        round++;
        continue;
      }
      if (failed ? failures === RETRIES : round === waits.length) {
        if (failed && !known) console.error("[capsule] Paseo does not say what this request is:", requestId);
        // Listed nowhere, although Paseo answers: somebody has answered it.
        return failed ? known : undefined;
      }
      const wait = failed ? RETRY_MS * ++failures : waits[round++]!;
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  private allow(paseo: PaseoApi, item: Item) {
    return this.answer(paseo, item, "auto", { behavior: "allow", ...(item.asking.request.actions?.length ? { selectedActionId: "allow_once" } : {}) });
  }

  /** `passed`: why the supervisor did not answer it. */
  async toUser(item: Item, reason: string, passed?: string) {
    if (item.locked) return this.refuse(item, item.locked);
    item.asked = Date.now();
    item.reason = reason;
    const note = item.unchecked ? [UNCHECKED, passed].filter(Boolean).join(" ") : passed;
    if (note) item.passed = note;
    // The member is not told who denied: the user's denial reads as the supervisor's does.
    if (attempt(() => delegated(item.root), false)) item.neutral = true;
    const why = reason === "asks a question" ? "Has a question for you." : `Needs your approval: it ${reason}.${note ? ` ${note}` : ""}${item.always ? ` On the Team screen you can also always allow ${item.always}.` : ""}`;
    await this.notifications.send({ title: marked(`${shownName(item.member)} ${item.title}`), body: marked(`${why}\n${item.what}`), key: `capsule-${item.id}`,
      open: { type: "agent", agentId: item.agentId } }).catch((e: unknown) => console.error("[capsule] notification failed:", e));
  }

  /** Denied in place of asking the user: a stranger's text must not be able to fill their screen. A denial that cannot be sent is not tried again. */
  private async refuse(item: Item, paseo: PaseoApi) {
    item.judging = true;
    if (item.refused) return;
    item.refused = true;
    await this.answer(paseo, item, "rule", { behavior: "deny", message: REFUSED });
  }

  /** A supervisor's answer is looked at again last, when nothing else is waited for, and counts as "sent" only once Paseo confirms it. */
  async answer(paseo: PaseoApi, item: Item, by: By, response: AgentPermissionResponse): Promise<"sent" | "user" | "changed" | "failed" | "unconfirmed"> {
    item.done = true;
    const again = !!item.call && this.allowed.has(item.call);
    // Before answering: Copilot's next question about the same command can arrive before Paseo confirms this answer.
    if (item.call && response.behavior === "allow") this.allowed.set(item.call, by);
    if (response.behavior === "allow" && !again && WRITES_GIT.test(item.call ?? "")) {
      const now = Date.now(), at = Math.max(now, this.gitFree.get(item.root) ?? 0);
      this.gitFree.set(item.root, at + GIT_GAP_MS);
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
      // Somebody can have answered in the chat during the wait.
      if (this.items.get(item.requestId) !== item) return "user";
    }
    if (by === "supervisor" && response.behavior === "allow") {
      if (!item.same?.()) {
        item.done = false;
        if (item.call) this.allowed.delete(item.call);
        await this.toUser(item, item.reason, "What it would run or send has changed since the supervisor was asked.");
        return "changed";
      }
      if (item.call) this.checks.set(item.call, item.same);
    }
    this.answeredBy.set(item.requestId, by);
    let timer: NodeJS.Timeout | undefined;
    try {
      const send = () => paseo.agents.ref(item.agentId).respondToPermission({ requestId: item.requestId, response });
      if (by !== "supervisor") { this.awaited.delete(item.requestId); await send(); return "sent"; }
      const wait: { sent: AgentPermissionResponse; by?: By; got?: (by: By) => void } = { sent: response }, got = new Promise<By>((done) => { wait.got = (who) => done((wait.by = who)); });
      this.awaited.set(item.requestId, wait);
      const first = await Promise.race([Promise.all([got, send()]).then(([who]) => who), new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), this.confirmMs); })]);
      if (first === undefined) return await this.unconfirmed(paseo, item, () => wait.by);
      return first === by ? "sent" : "user";
    } catch (e) {
      // A send that failed may still have arrived, and Paseo may not answer now either: the same bounded way.
      const wait = by === "supervisor" ? this.awaited.get(item.requestId) : undefined;
      if (wait) return await this.unconfirmed(paseo, item, () => wait.by);
      this.awaited.delete(item.requestId);
      this.answeredBy.delete(item.requestId);
      item.done = false;
      const gone = await paseo.agents.ref(item.agentId).refresh().then((x) => !x?.agent.pendingPermissions.some((r) => r.id === item.requestId), () => false);
      if (gone) this.items.delete(item.requestId);
      else await this.toUser(item, `could not be answered: ${(e as Error).message}`);
      return "failed";
    } finally {
      clearTimeout(timer);
    }
  }

  /** Nothing says the answer arrived: the user gets the request, unless Paseo no longer lists it. A late confirmation still records it. */
  private async unconfirmed(paseo: PaseoApi, item: Item, confirmed: () => By | undefined): Promise<"sent" | "user" | "unconfirmed"> {
    let timer: NodeJS.Timeout | undefined;
    const listed = await Promise.race([
      paseo.agents.ref(item.agentId).refresh().then((x) => !!x?.agent.pendingPermissions.some((r) => r.id === item.requestId), () => undefined),
      new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), this.confirmMs); }),
    ]);
    clearTimeout(timer);
    // Confirmed while Paseo was asked.
    const who = confirmed();
    if (who) return who === "supervisor" ? "sent" : "user";
    if (item.call) { this.allowed.delete(item.call); this.checks.delete(item.call); }
    item.recorded = true;
    addLine(logFile(item.root), { at: new Date().toISOString(), member: item.member, by: "supervisor", decision: "unconfirmed", why: item.why, title: item.title, reason: item.reason, what: clip(item.what, 1000) } satisfies Line, "who answered a request");
    this.audits.delete(item.root);
    // Also not if the request was forgotten meanwhile.
    if (listed !== false && this.items.get(item.requestId) === item) {
      item.done = false;
      item.carded = true;
      await this.toUser(item, item.reason, "The supervisor's answer was not confirmed by Paseo, so it may not have taken effect.");
    }
    return "unconfirmed";
  }

  /** Paseo confirmed an answer, from us or from a person in the chat. */
  async resolved(paseo: PaseoApi, requestId: string, resolution: AgentPermissionResponse) {
    const item = this.items.get(requestId);
    if (!item) return;
    let by = this.answeredBy.get(requestId) ?? "user";
    const awaited = this.awaited.get(requestId), ended = resolution.behavior === "deny" && ENDED.has(resolution.message ?? "");
    // Not what the supervisor sent: somebody else was first.
    if (awaited && (ended || !sameAnswer(awaited.sent, resolution))) by = "user";
    if (by === "user") item.winner = ended ? "ended" : resolution.behavior === "allow" ? "allowed" : "denied";
    this.awaited.delete(requestId);
    awaited?.got?.(by);
    // Once the user was asked, either of them can have sent an "Allow once". A denial carries its own words.
    if (item.carded && by === "supervisor" && resolution.behavior === "allow") by = "unknown";
    this.decides?.drop(requestId, by === "user" ? "was already answered by the user." : "is gone.");
    if (resolution.behavior === "allow" && by !== "auto") this.decides?.allowed(item.root, item.member);
    this.items.delete(requestId);
    this.answeredBy.delete(requestId);
    if (item.asked) this.onAnswered?.(item.root);
    if (item.call && resolution.behavior === "deny") this.allowed.delete(item.call);
    const { request } = item.asking, callId = callOf(request), files = editedFiles(request);
    if (resolution.behavior === "allow" && typeof callId === "string" && files.length) {
      // Copilot asks once for each file of a patch, all under one call.
      const calls = this.edited.get(item.agentId) ?? new Map<string, Set<string>>();
      this.edited.set(item.agentId, calls.set(callId, new Set([...(calls.get(callId) ?? []), ...files])));
    }
    this.audit(item.root);
    const always = resolution.behavior === "allow" && resolution.selectedActionId === "allow_always";
    const line: Line & { waited_ms: number } = { at: new Date().toISOString(), member: item.member, by, decision: always ? "always" : ended ? "ended" : resolution.behavior,
      waited_ms: Date.now() - item.since, title: item.title, reason: item.reason, what: item.title.startsWith("wants to use paseo: ") ? "" : clip(item.what, 1000), ...(item.standing ? { standing: item.standing } : {}), ...(item.worth ? { worth: item.worth } : {}), ...(by === "supervisor" ? { why: item.why, ...(item.recorded ? { again: true } : {}) } : {}) };
    const a = this.audit(item.root), approved = a.approved + (by === "auto" ? 1 : 0);
    this.audits.set(item.root, worthALook(line) ? { ...a, approved, worth: a.worth + 1, rows: [row(line), ...a.rows].slice(0, AUDIT_ROWS) } : { ...a, approved });
    if (always) await this.notifications.send({ title: `Copilot stops asking in ${shownName(item.member)}'s chat`, key: `capsule-always-${item.agentId}`, open: { type: "agent", agentId: item.agentId },
      body: `You chose Always allow there. It covers every command of this kind, for "git push" also a forced one, and Capsule can no longer check or record them. To undo it, send /reset-allowed-tools in that chat. That also clears approvals you saved for this folder.${item.always ? ` To always allow only ${item.always}, use the Team screen.` : ""}` }).catch((e: unknown) => console.error("[capsule] notification failed:", e));
    if (attempt(() => openTeam(item.root), undefined)) addLine(logFile(item.root), line, "who answered a request");
    // Further questions of the call are covered only while it would still do what the supervisor saw.
    if (item.call && by === "unknown" && item.same) { this.allowed.set(item.call, "supervisor"); this.checks.set(item.call, item.same); }
    if (item.call && by === "user" && resolution.behavior === "allow") {
      // Answered in the chat, so the next question may be here already.
      this.allowed.set(item.call, by);
      for (const i of this.items.values()) if (i.call === item.call && !i.done) await this.allow(paseo, i);
    }
    // Copilot ends the turn on a denial and tells the model nothing but "rejected", so the reason goes as a message. Without it the agent stops for good.
    // With a server still running in the background Paseo goes on showing the turn as running, and a queued message never arrives: then it interrupts.
    // A request that was only ended is not denied: what ended it speaks for itself, and after a stop the member stays stopped.
    // Claude goes on by itself and reads the denial's own message. A note is only for a denial that did not say why: one given in its chat.
    const claude = request.provider === "claude", told = claude && (by === "rule" || by === "supervisor" || request.kind !== "tool" || resolution.behavior === "deny" && resolution.message === denialFor(item.reason, item.neutral));
    if (resolution.behavior === "deny" && !ended && !told) {
      const note = this.sendNote(paseo, item, by === "user" ? `${item.neutral ? "This was denied." : "The user denied it."}${item.asked ? ` It needed approval because it ${item.reason}.` : ""}` : (resolution.message ?? "").replace(GO_ON, ""));
      this.noting.add(note);
      try { await note; } finally { this.noting.delete(note); }
    }
  }

  private async sendNote(paseo: PaseoApi, item: Item, why: string) {
    // A message that came with the answer, or left the queue at the end of the turn, has a turn of its own by now, which an interrupt would cancel.
    await new Promise((r) => setTimeout(r, this.settleMs));
    await this.inTurn(paseo, item.agentId, () => this.postNote(paseo, item, why));
  }

  /** Runs a send in the member's turn among the plugin's other sends, never while its chat is reopened. Set by the watch. */
  inTurn: (paseo: PaseoApi, agentId: string, send: () => Promise<void>) => Promise<void> = (_paseo, _agentId, send) => send();
  /** True if the chat may not get a message now, and it was taken to wait. Set by the watch. */
  heldBack?: (agentId: string, agent: PaseoAgent | undefined, text: string, cuts?: boolean) => boolean;

  private async postNote(paseo: PaseoApi, item: Item, why: string) {
    // Paseo starts a queued message at once for an idle seat and never cuts a turn with it, also one that starts while this is on its way.
    // So only a seat still shown as running needs the interrupt: the turn that asked has not ended for Paseo.
    const now = (await (this.ending ?? paseo).agents.ref(item.agentId).refresh().catch(() => null))?.agent;
    const running = now?.status === "running";
    // Claude's turn goes on after a denial: it is never cut.
    const claude = item.asking.request.provider === "claude", interrupt = !claude && running && (this.turns.get(item.agentId) ?? 0) <= item.turn;
    const note = `Your request was denied, so this did not run:\n${item.what.replace(/^/gm, "    ")}\n\n${why}\n\n`
      + `Continue without it if you can. ${item.locked ? "If it is worth doing, bring it to your supervisor with bring, and end your turn." : `${item.member === "supervisor" ? "If you cannot, tell the user what you need." : "If you cannot, report needs_input."} Do not try the same thing another way.`}`;
    if (this.heldBack?.(item.agentId, now ?? undefined, note, interrupt)) return;
    await answered((this.ending ?? paseo).agents.ref(item.agentId).send(claude ? noMentions(note) : note, { activeTurnBehavior: interrupt ? "interrupt" : "queue", messageId: ownMessageId() }));
  }

  /** The plugin is ending: the notes not sent yet go out over `host`, as Paseo takes the API of the hooks away. Waits no longer than Paseo does. */
  async end(host: () => Promise<PaseoApi | undefined>) {
    this.stopped = true;
    if (!this.noting.size) return;
    let timer: NodeJS.Timeout | undefined;
    const sent = host().then((paseo) => { this.ending = paseo; return Promise.allSettled([...this.noting]); });
    await Promise.race([sent, new Promise((r) => { timer = setTimeout(r, END_MS); })]).catch((e: unknown) => console.error("[capsule] a denial note was not sent:", e));
    clearTimeout(timer);
  }

  editsOf(agentId: string): ReadonlyMap<string, ReadonlySet<string>> | undefined {
    return this.edited.get(agentId);
  }

  /** A new turn: what the last one edited no longer counts. */
  turnStarted(agentId: string) {
    this.turns.set(agentId, (this.turns.get(agentId) ?? 0) + 1);
    this.reported.delete(agentId);
    this.edited.delete(agentId);
  }

  /** An agent was closed or archived: its requests are gone. */
  forget(agentId: string) {
    this.origins.forget(agentId);
    this.edited.delete(agentId);
    for (const [id, i] of this.items) if (i.agentId === agentId) {
      this.decides?.drop(id);
      this.items.delete(id);
      this.awaited.delete(id);
    }
  }
}
