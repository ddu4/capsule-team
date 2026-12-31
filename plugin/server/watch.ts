// Notices members that need a push: a seat that stopped without a report, messages that do not get through, and requests the user has not answered.
// It uses no model and no subscriptions: Paseo's turn hooks, and a look at each team every half minute. The queue check and its thresholds follow the idea
// of paseo-team-manager (github.com/kogekiplay/paseo-team-manager).
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { shownName, type Trouble } from "../shared/team.ts";
import type { Approvals } from "./approvals.ts";
import { noMentions } from "./claude.ts";
import type { Compactor, Host } from "./compaction.ts";
import { budgetStops, waitingForBudget } from "./budget.ts";
import type { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { Events } from "./event-engine.ts";
import { readJson } from "./files.ts";
import { readPage } from "./timeline.ts";
import { flushAll, gateView, held, heldSince, stalled, type Hand } from "./gates.ts";
import { deliver, leftUnanswered, overdue, timing, waitingFor } from "./questions.ts";
import { lookAtQuestion, lookAtStill, moved, question, turnDone } from "./asks.ts";
import { asksView } from "./event-tools.ts";
import { anyoneWaits, failed, left, LONG, pause, refusal, succeeded, tidy, TRIES, waitsForProvider, type Away } from "./away.ts";
import { gateNotice, reminder, restartNotice, restartSupervisor, retryNotice, silentNotice, waitNotice } from "./instructions.ts";
import { seatTool } from "./tool-name.ts";
import { skillLine } from "./skills.ts";
import { isInactive, modelRefused, settleStaff, staffState, syncModel } from "./staff.ts";
import { bare, type Signal } from "./signal-rules.ts";
import { endTurn, lookForStuck, noteTurn } from "./signals.ts";
import { agentOf, findTeam, identityOf, openTeam, paseoLocal, unreported, waitsAfterClose, workOf, type Identity } from "./team.ts";
import { receives } from "./receivers.ts";
import { reloadForTools } from "./requests.ts";
import { chatsOf } from "./switched.ts";
import { settledOf } from "./waiting.ts";

/** settle: after a turn ends, time for a next message to start a new one. */
const LIMITS = { settle: 5_000, look: 30_000, queue: 120_000, permission: 300_000, gate: 30 * 60_000 };
const RECENT = 12 * 3_600_000;
type Mark = "stopped" | "reminded" | "told";
/** .team/run/watch.json, so that a restart repeats nothing. silent: by assignment and revision. stuck: what the user was told about. */
type State = { /** Optional. Turns that failed with the model provider. */ away?: Away; silent: Record<string, Mark>; stuck: string[]; /** Optional. By agent: what the message after a Paseo restart was about, until the member's next turn starts. */ woke?: Record<string, string>; /** Optional. Members inside a turn, and when each last started one: only a member cut off in a turn shortly before a stop goes on after it. */ running?: Record<string, true>; ranAt?: Record<string, number>; /** Optional. The reports (id and revision) that were open when a supervisor turn last ended: it has seen and answered them. */ acted?: string[]; /** Optional. Turns started by each agent, and at which count a "told" mark was set: a later real turn ends that escalation. */ turns?: Record<string, number>; toldAt?: Record<string, number>; /** Optional. Agents whose restart message was being sent: if the plugin stopped then, the next start checks whether it arrived. */ sending?: Record<string, number | true>; /** Optional. Agents whose last turn the user stopped, also with nothing open; until their next turn starts. */ halted?: Record<string, true>; /** Optional. By request: whose it is, since when it has waited for the user, and whether the supervisor was told. */ waits?: Record<string, { since: number; agent: string; told?: true }>; /** Optional. The last message about waits, to take back if it is unread when one of them ends. */ waitNotice?: { text: string; ids: string[] } };
type Ended = { me: Identity; at: number; stopped: boolean };
export type Ran = { provider: string; failed?: { message: string; code?: string } };
const awaitsTry = (state: State, agentId: string) => Object.values(state.away?.out ?? {}).some((o) => agentId in o.waiting);

/** An outage with nothing left to it leaves no record. */
function keep(state: State, away: Away, now: number) {
  tidy(away, now);
  if (Object.keys(away.out ?? {}).length || Object.keys(away.refused ?? {}).length) state.away = away;
  else delete state.away;
}

export const watchFile = (root: string) => join(root, ".team", "run", "watch.json");
export const readWatch = (root: string) => readJson<State>(watchFile(root), { silent: {}, stuck: [] });
/** True if any member of the team was in a turn lately. Without a record of one or after a long stop the team counts as abandoned: nothing wakes it by itself. */
export const lately = (root: string) => Object.values(readWatch(root).ranAt ?? {}).some((at) => Date.now() - at <= RECENT);
/** At startup: what the gates hold goes out only for a team that was in a turn lately; the rest stays pending until a real turn starts. */
export const startupFlush = (hand: Hand, board: Board, root: string) => (mayGoOn(board, root) ? flushAll(hand, board) : Promise.resolve());
/** After a start nothing goes on by itself unless the team said so and the record is clear. */
export const mayGoOn = (board: Board, root: string) => !waitsAfterClose(board) && lately(root);
export const keyOf = (board: Board, id: string) => `${id} r${workOf(board, id).revision}`;
/** Whether the user stopped this member's last turn. Paseo holds its queue only if something waited then. */
export function stoppedByUser(board: Board, seat: string): boolean {
  const { silent, halted } = readWatch(dirname(board.team)), agent = board.local().seats?.[seat];
  return (!!agent && !!halted?.[agent]) || unreported(board, seat).some((r) => silent[keyOf(board, r.id)] === "stopped");
}
/** Programs and subcommands that may be named to the supervisor: any other word of a request can be an argument. */
const NAMED = new Set(["git push", "git commit", "git reset", "git clean", "git rebase", "gh pr", "gh release", "gh api", "npm publish", "npm install", "docker push", "kubectl apply", "kubectl delete", "terraform apply", "terraform destroy",
  "git", "gh", "npm", "npx", "docker", "kubectl", "terraform", "az", "aws", "gcloud", "vercel", "curl", "wget", "ssh", "scp", "rm", "mv", "cp", "make", "node", "python", "bash", "sh"]);
/** What a request waits for, in one short line that holds none of its arguments. */
function waitFor(title: string): string {
  const ran = /^wants to run (.+)$/s.exec(title)?.[1];
  if (ran !== undefined) {
    const known = ran.split(/, | and /).filter((p) => NAMED.has(p));
    return `wants to run ${known.join(", ") || "a command"}`;
  }
  if (/^wants to (edit|delete|move|write) /.test(title)) return "wants to change files";
  if (/^wants to read /.test(title)) return "wants to read files";
  if (/^wants to use /.test(title)) return "wants to use a tool";
  return ["wants to reach files outside the workspace", "has a question", "has a plan to approve"].includes(title) ? title : "asks for something";
}
const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);
/** Undefined when Paseo did not answer; `agent` is missing when it has none by this id. */
const refreshed = async (paseo: PaseoApi, id: string): Promise<{ agent?: PaseoAgent } | undefined> => {
  try { return { agent: (await paseo.agents.ref(id).refresh())?.agent ?? undefined }; } catch { return undefined; }
};
const minutes = (ms: number) => `${Math.floor(ms / 60_000)} minutes`;
/** How long nothing has to move before the user is told. */
const STILL = 5 * 60_000;
const waiting = (n: number) => `${n} message${n === 1 ? " is" : "s are"} waiting`;

export class Watch {
  /** Seats whose last turn has ended and that have not been looked at since. */
  private readonly ended = new Map<string, Ended>();
  private readonly stuck = new Map<string, Trouble[]>();
  private readonly roots = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private looking = false;
  /** Teams that were left alone at the start: nothing is sent to them until the user continues them or starts a turn. */
  private readonly holding = new Set<string>();
  /** The plugin is being stopped: what Paseo does to its turns then is not the user. */
  private down = false;
  /** The reports a supervisor had when its turn began: only those can have been read in it. */
  private began = new Map<string, string[]>();
  private readonly pending = new Set<Promise<unknown>>();
  /** By team: the look at its waits that is under way. */
  private readonly telling = new Map<string, Promise<unknown>>();
  private readonly retrying = new Map<string, Promise<unknown>>();
  private readonly going = new Set<string>();
  private readonly every: ReturnType<typeof setInterval>;
  private readonly notifications: PluginNotifications;
  private readonly host: Promise<Pick<Host, "paseo"> & Partial<Pick<Host, "client">>>;
  private readonly approvals: Approvals;
  private readonly compactor: Compactor;
  private readonly limits: typeof LIMITS;
  /** Starts assignments whose wait is over. Set by the tools, which know how to send one. */
  startWaiting?: (paseo: PaseoApi, board: Board, root: string) => Promise<void>;
  /** Stops the team, warns, or sends on what waited for the budget. Set by the plugin. */
  lookBudget?: (paseo: PaseoApi, board: Board, root: string) => Promise<void>;
  /** Looks whether a chat was moved to another provider in Paseo and is safe there; set by the plugin. */
  keepChat?: (paseo: PaseoApi, board: Board, name: string, agentId: string) => Promise<void>;
  /** Closes the fyis a member has read. Set by the tools, which know how to close one. */
  readFyis?: (paseo: PaseoApi, board: Board, root: string, seat: string, agentId: string) => Promise<void>;
  /** Runs the triggers of a team and wakes its supervisor for what they find. */
  readonly events: Events;

  constructor(notifications: PluginNotifications, host: Promise<Pick<Host, "paseo"> & Partial<Pick<Host, "client">>>, approvals: Approvals, compactor: Compactor, limits = LIMITS) {
    this.notifications = notifications;
    this.host = host;
    this.approvals = approvals;
    this.compactor = compactor;
    this.limits = limits;
    this.events = new Events(notifications, compactor, {
      holds: (root) => this.holds(root),
      halted: (root, agentId) => !!readWatch(root).halted?.[agentId],
      lost: (paseo, agentId, text, since) => this.lost(paseo, agentId, text, since),
      running: (agentId) => approvals.origins.running(agentId),
      lockOf: (paseo, agentId) => approvals.origins.lockOf(paseo, agentId),
      ranAt: (root, agentId) => readWatch(root).ranAt?.[agentId],
    });
    compactor.waitsForTurn = async (paseo, agentId) => {
      const me = identityOf((await agentOf(paseo, agentId))?.metadata), board = me && openTeam(me.root);
      return !!board && me.role === "seat" && receives(me.root, board, me.seat) && !!(await approvals.origins.lockOf(paseo, agentId));
    };
    compactor.onStop = (agentId, me) => this.stoppedInCompaction(agentId, me);
    approvals.inTurn = (paseo, agentId, send) => compactor.alone(paseo, agentId, send);
    approvals.heldBack = (agentId, agent, text, cuts) => compactor.heldBack(agentId, agent, text, cuts);
    approvals.onAnswered = (root) => void this.host.then(({ paseo }) => this.tellWaits(paseo, root)).catch((e) => console.error("[capsule] the waits could not be looked at:", e));
    this.every = setInterval(() => void this.look().catch((e) => console.error("[capsule] watch failed:", e)), limits.look);
  }

  add(root: string) {
    this.roots.add(root);
  }

  /** The member whose current chat this is, in a team that is watched. */
  whose(agentId: string): Identity | undefined {
    for (const root of this.roots) {
      const board = openTeam(root), [seat] = (board && chatsOf(board).find(([, id]) => id === agentId)) ?? [];
      if (seat) return { root, seat, role: seat === "supervisor" ? "supervisor" : "seat" };
    }
  }

  /** `change` edits the saved state of a team and writes it only if it did something. */
  private save(root: string, change: (state: State) => boolean | void) {
    if (!openTeam(root)) return;
    const state = readWatch(root);
    if (change(state) !== false) writeTextAtomic(watchFile(root), JSON.stringify(state));
  }

  turnStarted(agentId: string, me: Identity) {
    if (this.down) return;
    this.ended.delete(agentId);
    if (me.role === "supervisor") this.holding.delete(me.root);
    this.save(me.root, (s) => {
      let changed = true;
      (s.turns ??= {})[agentId] = (s.turns[agentId] ?? 0) + 1;
      if (s.woke?.[agentId]) { delete s.woke[agentId]; changed = true; }
      delete s.halted?.[agentId];
      (s.running ??= {})[agentId] = true;
      (s.ranAt ??= {})[agentId] = Date.now();
      return changed;
    });
    const team = openTeam(me.root);
    if (team) moved(team);
    void this.compactor.goOn(agentId, me.root).catch((e) => console.error("[capsule] kept messages did not go out:", e));
    if (me.role === "supervisor" && team) this.began.set(agentId, team.open().filter((r) => r.status === "reported").map((r) => keyOf(team, r.id)));
    const board = me.role === "seat" && existsSync(watchFile(me.root)) && openTeam(me.root);
    // Somebody let it go on after a stop.
    if (!board) return;
    const open = unreported(board, me.seat).map((r) => r.id);
    noteTurn(me.root, agentId, open);
    this.mark(board, me.root, open.filter((id) => readWatch(me.root).silent[keyOf(board, id)] === "stopped"), null);
    // An answer that was kept while the user had it stopped goes out now.
    void this.host.then(({ paseo }) => deliver({ paseo, compactor: this.compactor }, board, me.seat)).catch((e) => console.error("[capsule] a question's message did not go out:", e));
  }

  /** What a supervisor turn has read: the reports it had at the start, except those still waiting unread in its queue. */
  private supervisorEnded(agentId: string, me: Identity) {
    const seen = this.began.get(agentId) ?? [];
    this.began.delete(agentId);
    this.save(me.root, (s) => void delete s.running?.[agentId]);
    const task = (async () => {
      let unread: string[] = [];
      if (seen.length) try {
        const { paseo } = await this.host;
        const texts = (await paseo.agents.ref(agentId).queue.list()).items.filter((i) => i.state === "queued").map((i) => bare(i.text));
        unread = seen.filter((k) => texts.some((t) => new RegExp(`(?<![\\w-])${k.split(" ")[0]}(?!\\d)`).test(t)));
      } catch { /* not readable: as read */ }
      this.save(me.root, (s) => { const b = openTeam(me.root); const open = b ? b.open().filter((r) => r.status === "reported").map((r) => keyOf(b, r.id)) : []; s.acted = [...new Set([...(s.acted ?? []), ...seen.filter((k) => !unread.includes(k))])].filter((k) => open.includes(k)); });
    })().catch((e) => console.error("[capsule] watch failed:", e)).finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** At startup. A turn that ended while the plugin was stopped fired no hook; but a team that is left alone gets no reminder. */
  pickUp(agent: PaseoAgent, me: Identity) {
    if (agent.status === "idle" && !this.holding.has(me.root)) this.turnEnded(agent.id, me, false);
    else this.add(me.root);
  }

  /** Kept until the member's next turn, as after any turn that the user stopped. */
  private stoppedInCompaction(agentId: string, me: Identity) {
    if (this.down) return;
    this.add(me.root);
    this.save(me.root, (s) => {
      (s.halted ??= {})[agentId] = true;
      delete s.running?.[agentId];
    });
    const board = me.role === "seat" && openTeam(me.root);
    if (board) this.mark(board, me.root, unreported(board, me.seat).map((r) => r.id), "stopped");
  }

  /** `stopped`: somebody stopped the turn, so nothing pushes the seat to go on. `done`: the turn ran to its end. `ran`: the provider it ran on, and why it failed. */
  turnEnded(agentId: string, me: Identity, stopped: boolean, turnId?: string | null, done = false, ran?: Ran) {
    if (this.down) return;
    this.add(me.root);
    const failure = stopped ? undefined : ran?.failed;
    if (ran) this.save(me.root, (s) => {
      if (!s.away && !failure) return false;
      const away = s.away ?? {}, now = Date.now();
      if (failure) failed(away, agentId, me.seat, ran.provider, refusal(failure.message, failure.code), now);
      else if (stopped) left(away, agentId);
      else if (done) succeeded(away, agentId, ran.provider, now);
      else return false;
      keep(s, away, now);
    });
    // Whoever else waits for this provider need not wait for the next look.
    if (done && anyoneWaits(readWatch(me.root).away)) void this.host.then(({ paseo }) => this.retry(paseo, me.root)).catch((e) => console.error("[capsule] a failed turn could not be tried again:", e));
    if (me.role !== "seat") {
      // No event wakes a supervisor the user stopped.
      if (stopped) this.save(me.root, (s) => void ((s.halted ??= {})[agentId] = true));
      this.showQuestion(agentId, me, stopped);
      if (!failure) return void this.supervisorEnded(agentId, me);
      // A turn that failed has not seen the reports it began with.
      this.began.delete(agentId);
      return void this.save(me.root, (s) => void delete s.running?.[agentId]);
    }
    endTurn(me.root, agentId);
    this.save(me.root, (s) => {
      if (stopped) (s.halted ??= {})[agentId] = true;
      else if (!s.running?.[agentId]) return false;
      delete s.running?.[agentId];
    });
    // No reminder: the member is tried again, or waits for the user.
    if (failure) return void this.ended.delete(agentId);
    // A seat the user stopped stays stopped, also if Paseo is restarted before the look below.
    if (stopped) { const board = openTeam(me.root); if (board) this.mark(board, me.root, unreported(board, me.seat).map((r) => r.id), "stopped"); }
    this.ended.set(agentId, { me, at: Date.now(), stopped });
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.host.then(async ({ paseo }) => {
        // Before the reminder, which would start a new turn.
        const board = !this.holding.has(me.root) && openTeam(me.root);
        // What a plugin that ended in the middle of a send left behind.
        if (board) await deliver({ paseo, compactor: this.compactor }, board).catch((e) => console.error("[capsule] a question's message did not go out:", e));
        // A stopped turn may have been cut by a message that the member is still busy with.
        if (board) await leftUnanswered({ paseo, compactor: this.compactor }, board, me.seat, stopped ? undefined : turnId ?? undefined).catch((e) => console.error("[capsule] questions could not be looked at:", e));
        await this.silent(paseo, agentId);
        if (done && board) await this.readFyis?.(paseo, board, me.root, me.seat, agentId).catch((e) => console.error("[capsule] read fyis could not be closed:", e));
      }).catch((e) => console.error("[capsule] watch failed:", e));
    }, this.limits.settle);
    this.timers.add(timer);
  }

  /** A question the supervisor had for the user is shown once its turn has ended. */
  private showQuestion(agentId: string, me: Identity, stopped: boolean) {
    const board = openTeam(me.root);
    // What this turn asked, read now: the next turn may have begun by the time the chats are read.
    const ended = board && question(board);
    if (!board || !ended) return;
    const task = this.host.then(async ({ paseo }) => {
      // First: a question asked again after the user had written is a new one.
      await lookAtQuestion(paseo, board).catch((e) => console.error("[capsule] the question could not be looked at:", e));
      const ask = turnDone(board, ended);
      // A user who stopped the turn is there already.
      if (ask && !stopped) await this.notify(agentId, `ask-${ask.at}`, `${board.config().team.name}: the supervisor asks you`, ask.questions.join("\n"));
    }).catch((e) => console.error("[capsule] watch failed:", e)).finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** Takes back an answered question, and tells the user once of a team that stands still with open work. */
  private async lookAtStanding(paseo: PaseoApi, root: string) {
    const board = openTeam(root), supervisor = board?.local().supervisor;
    if (!board || !supervisor) return;
    await lookAtQuestion(paseo, board);
    const text = await lookAtStill(paseo, board, await this.quiet(paseo, root, board), STILL);
    if (text) await this.notify(supervisor, `still-${Date.now()}`, `${board.config().team.name}: nothing is moving`, text);
  }

  /** Whether nothing is under way, nothing waits for its time, and no card already asks the user. */
  private async quiet(paseo: PaseoApi, root: string, board: Board): Promise<boolean> {
    // A team that its budget stops stands still for a reason, which the Team view says.
    if (!lately(root) || this.holding.has(root) || budgetStops(root)) return false;
    const local = board.local(), halted = readWatch(root).halted ?? {};
    const working = new Set(board.open().map((r) => r.seat));
    // A member the user stopped is his to set going again.
    if (halted[local.supervisor!] || Object.entries(local.seats ?? {}).some(([name, id]) => working.has(name) && halted[id])) return false;
    // A provider that does not answer has its own notification.
    const away = readWatch(root).away;
    if (Object.values(away?.out ?? {}).some((o) => Object.keys(o.waiting).length) || Object.values(away?.refused ?? {}).some((r) => r.seat === "supervisor" || working.has(r.seat))) return false;
    if (held(board) || this.approvals.pending(root, true).length || gateView(board).skips.length || asksView(root).length || staffState(board).card?.length || timing(board, Date.now())) return false;
    const found: { agent: PaseoAgent; me: Identity }[] = [];
    for (const [seat, id] of Object.entries({ supervisor: local.supervisor!, ...local.seats })) {
      const agent = await agentOf(paseo, id);
      if (!agent || agent.archivedAt) continue;
      if (agent.status === "running" || agent.status === "initializing" || agent.backgroundWork?.count || agent.pendingPermissions.length) return false;
      if (this.compactor.active(id) || (await this.compactor.unread(paseo, id))) return false;
      found.push({ agent, me: { root, role: seat === "supervisor" ? "supervisor" : "seat", seat } });
    }
    return !this.interrupted(board, root, found);
  }

  /** See `reloadForTools`. A reload that fails is tried again at a later look, and holds nothing back. */
  reopen(paseo: PaseoApi, root: string, next?: string) {
    return reloadForTools(paseo, this.host, this.compactor, root, (agentId) => this.events.halted(root, agentId), next)
      .catch((e) => void console.error("[capsule] a chat could not be reloaded:", e));
  }

  /** Members whose turn failed with the provider: who is tried again now, and what the user is told. */
  private retry(paseo: PaseoApi, root: string): Promise<void> {
    const next = (this.retrying.get(root) ?? Promise.resolve()).catch(() => undefined).then(() => this.lookAtAway(paseo, root));
    this.retrying.set(root, next);
    return next;
  }

  private async lookAtAway(paseo: PaseoApi, root: string) {
    const board = openTeam(root), recorded = readWatch(root).away;
    if (this.down || !board || !recorded) return;
    const local = board.local(), off = new Set(board.seats().filter(isInactive).map((s) => s.name));
    const members = new Map([...Object.values(recorded.out ?? {}).flatMap((o) => Object.entries(o.waiting)), ...Object.entries(recorded.refused ?? {}).map(([id, r]) => [id, r.seat] as const)]);
    const gone = new Set<string>(), busy = new Set<string>();
    for (const [id, seat] of members) {
      // A refusal is kept and told also without work: only a try needs some.
      const still = seat === "supervisor" ? local.supervisor === id : local.seats?.[seat] === id && !off.has(seat) && (!!recorded.refused?.[id] || unreported(board, seat).length > 0);
      const found = still ? await refreshed(paseo, id) : {};
      if (!found) busy.add(id);
      else if (!found.agent || found.agent.archivedAt) gone.add(id);
      else if (found.agent.status === "running" || found.agent.status === "initializing" || found.agent.pendingPermissions.length || this.compactor.occupied(id)) busy.add(id);
    }
    if (this.down) return;
    const sends: { id: string; seat: string; provider: string; turns?: number }[] = [];
    this.save(root, (s) => {
      const away = s.away, now = Date.now();
      if (!away) return false;
      for (const id of members.keys()) if (gone.has(id) || s.halted?.[id]) left(away, id);
      for (const [provider, o] of Object.entries(away.out ?? {})) {
        const ids = Object.keys(o.waiting).sort((a) => (a === local.supervisor ? -1 : 1));
        if (!ids.length || o.over || this.holding.has(root)) continue;
        const may = ids.filter((id) => members.has(id) && !busy.has(id) && this.awake(root, id));
        // It answers again: all go on, each once without a try, so that brief answers cost no more than the tries.
        const free = o.ok ? may.filter((id) => !o.sent?.[id]) : [];
        for (const id of free) {
          sends.push({ id, seat: o.waiting[id], provider, turns: s.turns?.[id] });
          delete o.waiting[id];
          (o.sent ??= {})[id] = true;
        }
        // One is tried for all. While one of them is in a turn, its end says what the provider does.
        if (!free.length && o.next !== undefined && now >= o.next && may.length && !ids.some((id) => busy.has(id))) {
          if (o.tries >= TRIES) { o.over = true; delete o.next; delete o.probe; continue; }
          o.tries++;
          o.probe = may[0];
          o.next = now + pause(o.tries);
          sends.push({ id: may[0], seat: o.waiting[may[0]], provider, turns: s.turns?.[may[0]] });
        }
      }
      keep(s, away, now);
    });
    for (const { id, seat, provider, turns } of sends) {
      const text = retryNotice(seat, seat === "supervisor" ? [] : unreported(board, seat).map((r) => r.id));
      const started = () => readWatch(root).turns?.[id] !== turns;
      // Asked at delivery: a turn that has begun meanwhile takes the place of the try, and work that has ended needs none.
      const stays = (agent?: { status: string }) => (this.awake(root, id) && !readWatch(root).halted?.[id] && !started() && agent?.status !== "running" && agent?.status !== "initializing" && this.has(root, seat, id) ? false : "gone");
      const sent = await this.compactor.wake(paseo, id, text, false, undefined, undefined, undefined, stays).catch((e) => void console.error("[capsule] a failed turn could not be tried again:", e));
      if (sent && sent !== "not sent") continue;
      // A try that did not go out is not counted.
      this.save(root, (s) => {
        const o = s.away?.out?.[provider];
        if (!o) return false;
        // After a turn that began meanwhile, its end says whether the member waits again.
        if (!started()) o.waiting[id] = seat;
        if (o.probe !== id) return void delete o.sent?.[id];
        o.tries--;
        delete o.probe;
        o.next = Date.now() + pause(o.tries);
      });
    }
    await this.tellAway(board, root);
  }

  /** Whether the agent is still the supervisor, or still has its seat and work to report there. */
  private has(root: string, seat: string, id: string) {
    const board = openTeam(root);
    if (!board) return false;
    return seat === "supervisor" ? board.local().supervisor === id : board.local().seats?.[seat] === id && unreported(board, seat).length > 0;
  }

  /** One notification for a long outage, and one for each way a provider refuses. */
  private async tellAway(board: Board, root: string) {
    const away = readWatch(root).away, team = board.config().team.name;
    if (!away) return;
    const out = Object.values(away.out ?? {}).filter((o) => !o.ok && Object.keys(o.waiting).length);
    const since = Math.min(...out.map((o) => o.since));
    if (!away.told && out.length && Date.now() - since >= LONG
      // To the Team screen: Paseo drops a notification that opens a chat the user looks at, and then it is tried again.
      && await this.approvals.alert(paseoLocal(board)?.workspace_id, `away-${since}`, `${team}: the model provider does not answer`, `Since ${clock(since)}. Capsule tries again by itself, at most ${TRIES} times in about 10 hours; the Team view shows where it stands.`)) {
      this.save(root, (s) => { if (s.away) s.away.told = true; });
    }
    const said = new Set(Object.values(away.refused ?? {}).filter((r) => r.told).map((r) => r.why));
    for (const [id, r] of Object.entries(away.refused ?? {})) {
      if (r.told) continue;
      if (!said.has(r.why) && !(await this.approvals.alert(paseoLocal(board)?.workspace_id, `refused-${id}-${r.why.replace(/\W+/g, "-")}`, `${team}: ${shownName(r.seat, board.members())} cannot go on`, `Its provider ${r.why}. Capsule does not try this again. Put it right, then write to it in its chat.`))) continue;
      said.add(r.why);
      this.save(root, (s) => { const now = s.away?.refused?.[id]; if (now) now.told = true; });
    }
  }

  /** One reminder to a seat that stopped without a report, then one message to the supervisor. */
  private async silent(paseo: PaseoApi, agentId: string) {
    const e = this.ended.get(agentId);
    if (!e || Date.now() - e.at < this.limits.settle - 50) return;
    this.ended.delete(agentId);
    // Also after a reload of the plugin: a member whose provider did not answer gets no reminder on top.
    if (waitsForProvider(readWatch(e.me.root).away, agentId)) return;
    const agent = await agentOf(paseo, agentId);
    if (!agent || agent.archivedAt || agent.status === "running" || agent.status === "initializing") return;
    const queue = await paseo.agents.ref(agentId).queue.list();
    if (agent.pendingPermissions.length || queue.items.length || agent.backgroundWork?.count || this.compactor.occupied(agentId) || budgetStops(e.me.root)) {
      // It is waiting for something. Look again later, unless a new turn starts.
      if (!this.ended.has(agentId)) this.ended.set(agentId, e);
      return;
    }
    const team = findTeam(e.me.root), board = team?.board;
    if (team?.problem) return void this.ended.set(agentId, e); // look again once its files can be read
    if (!board || board.local().seats?.[e.me.seat] !== agentId) return;
    const state = readWatch(e.me.root);
    // A seat that waits for the answer to its question is not stuck.
    const asked = waitingFor(board, e.me.seat);
    const ids = unreported(board, e.me.seat).map((r) => r.id).filter((id) => !asked.has(id) && !["told", "stopped"].includes(state.silent[keyOf(board, id)]));
    if (!ids.length) return;
    const again = ids.some((id) => state.silent[keyOf(board, id)] === "reminded");
    // Saved first: a message too few is better than a loop.
    this.mark(board, e.me.root, ids, e.stopped ? "stopped" : again ? "told" : "reminded", agentId);
    if (e.stopped) return;
    if (!again) return void (await this.compactor.wake(paseo, agentId, reminder(e.me.seat, ids, seatTool(board, e.me.seat))));
    try {
      await this.compactor.wake(paseo, board.local().supervisor!, silentNotice(e.me.seat, ids, skillLine(board, "unblock")));
    } catch {
      await this.notify(agentId, `silent-${ids.join("-")}`, `${shownName(e.me.seat, board.members())} stopped without a report`, `It has not reported on ${ids.join(", ")}, and the supervisor could not be reached.`);
    }
  }

  private mark(board: Board, root: string, ids: readonly string[], mark: Mark | null, agentId?: string) {
    if (!ids.length) return;
    const state = readWatch(root);
    const open = new Set(board.open().map((r) => keyOf(board, r.id)));
    for (const key of Object.keys(state.silent)) if (!open.has(key)) delete state.silent[key];
    for (const id of ids) if (mark) state.silent[keyOf(board, id)] = mark; else delete state.silent[keyOf(board, id)];
    if (state.toldAt) for (const key of Object.keys(state.toldAt)) if (!open.has(key)) delete state.toldAt[key];
    if (mark === "told" && agentId) for (const id of ids) (state.toldAt ??= {})[keyOf(board, id)] = state.turns?.[agentId] ?? 0;
    writeTextAtomic(watchFile(root), JSON.stringify(state));
  }

  /** Every half minute: seats that were still waiting for something, and each member's queue and requests. */
  async look() {
    if (this.looking) return;
    this.looking = true;
    try { await this.lookAtAll(); } finally { this.looking = false; }
  }

  private async lookAtAll() {
    const { paseo } = await this.host;
    // One team with a problem does not keep the others from being looked at.
    const each = async (what: string, run: () => Promise<void>) => { try { await run(); } catch (e) { console.error(`[capsule] could not look at ${what}:`, e); } };
    for (const agentId of [...this.ended.keys()]) await each(agentId, () => this.silent(paseo, agentId));
    for (const root of this.roots) await each(root, () => this.lookAtTeam(paseo, root));
  }

  private async lookAtTeam(paseo: PaseoApi, root: string) {
    const local = openTeam(root)?.local();
    if (!local) return;
    this.compactor.recover(root); // for a team that could not be read when the plugin started
    const board = openTeam(root);
    // Also when nothing ran a turn: a week starts again, and what waited goes out.
    if (board) await this.lookBudget?.(paseo, board, root);
    // A member that could not be left alone when its work was closed is tried again here.
    if (board && local.supervisor) for (const line of await settleStaff({ paseo, compactor: this.compactor }, board)) await this.approvals.tell(local.supervisor, `staff-${line.split(" ")[0]}-inactive`, "Team changed", line);
    // What waits for other assignments, also after a restart or a close that no call reported.
    if (board && lately(root) && !this.holding.has(root)) await this.startWaiting?.(paseo, board, root).catch((e) => console.error("[capsule] waiting assignments could not be looked at:", e));
    // A model that still waits, also for a member that is idle.
    if (board) for (const name of Object.keys(staffState(board).apply ?? {})) {
      const id = name === "supervisor" ? local.supervisor : local.seats?.[name], agent = await agentOf(paseo, id);
      const told = (b: Board, line: string) => this.approvals.tell(b.local().supervisor!, `staff-model-${Date.now()}`, "Team changed", line);
      if (agent) await syncModel(this.compactor, board, name, agent, modelRefused({ paseo, compactor: this.compactor }, board, told));
    }
    // Also in a team left alone for long: a chat that Capsule does not see is as open then.
    if (board) for (const [name, id] of chatsOf(board)) await this.keepChat?.(paseo, board, name, id).catch((e) => console.error(`[capsule] the chat of ${name} could not be looked at:`, e));
    // A review or check that waits too long is the supervisor's to hear about, once. Nothing waits on a seat inside a turn, so this is the only way a gate can stand still.
    const forUser = (seat: string) => {
      const id = local.seats?.[seat], r = id ? this.approvals.withUser(root, id)[0] : undefined;
      return r && `since ${clock(readWatch(root).waits?.[r.requestId]?.since ?? r.asked)}: ${waitFor(r.title)}`;
    };
    if (board && local.supervisor && lately(root) && !this.holding.has(root) && !budgetStops(root)) for (const g of stalled(board, Date.now(), this.limits.gate, forUser)) await this.compactor.wake(paseo, local.supervisor, gateNotice(g.id, `${g.text} ${skillLine(board, "unblock")}`)).catch(() => undefined);
    await this.tellWaits(paseo, root).catch((e) => console.error("[capsule] the waits could not be looked at:", e));
    await this.retry(paseo, root).catch((e) => console.error("[capsule] a failed turn could not be tried again:", e));
    // A chat takes its tools when it is opened: after "May bring in work" changed, an idle one is opened again.
    if (!this.holding.has(root)) await this.reopen(paseo, root);
    // A question without an answer goes on to the supervisor.
    if (board && local.supervisor && lately(root) && !this.holding.has(root)) await overdue({ paseo, compactor: this.compactor }, board, Date.now()).catch((e) => console.error("[capsule] questions could not be looked at:", e));
    // Also in a team left alone for long: that is what events are for.
    if (board) await this.events.look(paseo, board, root);
    let mute: Signal | undefined;
    if (board && lately(root) && !this.holding.has(root)) mute = await lookForStuck(paseo, board, root, this.approvals, this.compactor).catch((e) => void console.error("[capsule] signals failed:", e)) || undefined;
    const found: string[] = [];
    for (const [name, id] of Object.entries({ supervisor: local.supervisor, ...local.seats })) if (id) found.push(...(await this.checkStuck(paseo, root, name, id, name === "supervisor" ? mute : undefined)));
    const state = readWatch(root);
    const kept = state.stuck.filter((k) => found.includes(k));
    if (kept.length < state.stuck.length) writeTextAtomic(watchFile(root), JSON.stringify({ ...state, stuck: kept }));
    await this.lookAtStanding(paseo, root);
  }

  /** One message to the supervisor for the members that have waited for the user; taken back if it is unread when a wait ends. */
  private tellWaits(paseo: PaseoApi, root: string): Promise<void> {
    const next = (this.telling.get(root) ?? Promise.resolve()).catch(() => undefined).then(() => this.lookAtWaits(paseo, root));
    this.telling.set(root, next);
    return next;
  }

  private async lookAtWaits(paseo: PaseoApi, root: string) {
    const board = openTeam(root), local = board?.local(), supervisor = local?.supervisor;
    if (this.down || !board || !local || !supervisor) return;
    const recorded = readWatch(root);
    if (!recorded.waitNotice && !Object.keys(recorded.waits ?? {}).length && !Object.values(local.seats ?? {}).some((id) => this.approvals.withUser(root, id).length)) return;
    const off = new Set(board.seats().filter(isInactive).map((s) => s.name)), copies = board.copies();
    const open = new Set<string>(), unknown = new Set<string>(), waiting: { id: string; agentId: string; name: string; line: string; asked: number }[] = [];
    for (const [name, agentId] of Object.entries(local.seats ?? {})) {
      if (off.has(name)) continue;
      const found = await refreshed(paseo, agentId);
      if (!found) unknown.add(agentId);
      const agent = found?.agent;
      if (!agent || agent.archivedAt) continue;
      for (const r of agent.pendingPermissions) open.add(r.id);
      for (const r of this.approvals.withUser(root, agentId)) if (open.has(r.requestId)) waiting.push({ id: r.requestId, agentId, name: copies[name] ? `${name} (a clone of ${copies[name].of})` : name, line: waitFor(r.title), asked: r.asked });
    }
    const marks = { ...readWatch(root).waits };
    for (const [id, m] of Object.entries(marks)) if (!open.has(id) && !unknown.has(m.agent)) delete marks[id];
    for (const w of waiting) marks[w.id] ??= { since: w.asked, agent: w.agentId };
    const out = readWatch(root).waitNotice;
    // Capsule may have added news below the text when it sent it.
    const same = (t: string) => t.startsWith(out!.text);
    const state = out && (await this.compactor.stillWaits(paseo, supervisor, same));
    // Without the queue it is not known whether the last message was read: it stays on record, and nothing is added to it.
    if (state && state.queued === undefined) return this.save(root, (s) => void (s.waits = marks));
    const unread = !!state?.queued;
    const eligible = (id: string) => !marks[id].told && Date.now() - marks[id].since >= this.limits.permission;
    const due = waiting.some((w) => eligible(w.id));
    // By what Paseo still lists: after a reload the requests are not yet known again.
    const stale = unread && out!.ids.some((id) => !marks[id]);
    const chat = await agentOf(paseo, supervisor);
    const hears = () => mayGoOn(board, root) && !this.holding.has(root) && !readWatch(root).halted?.[supervisor] && !budgetStops(root);
    const may = !!chat && !chat.archivedAt && hears();
    // Only one message about waits stays unread: a new one takes the place of the old, with what of it still waits.
    let replaced = false;
    if (unread && (stale || (due && may))) {
      replaced = await this.compactor.drop(paseo, supervisor, same);
      // What could not be taken back stays on record, and is tried again.
      if (!replaced) return this.save(root, (s) => void (s.waits = marks));
      for (const id of out!.ids) if (marks[id]) marks[id] = { since: marks[id].since, agent: marks[id].agent };
    }
    const report = may ? waiting.filter((w) => eligible(w.id)) : [];
    for (const w of report) marks[w.id] = { ...marks[w.id], told: true };
    const text = report.length ? waitNotice(report.map((w) => `${w.name}, since ${clock(marks[w.id].since)}: ${w.line}`)) : undefined;
    const notice = text ? { text, ids: report.map((w) => w.id) } : replaced || !unread ? undefined : out;
    this.save(root, (s) => {
      if (!Object.keys(marks).length && !s.waits && !notice && !s.waitNotice) return false;
      s.waits = marks;
      s.waitNotice = notice;
    });
    if (!text) return;
    // Asked right before it goes out. It is never held over a compaction, where nothing could ask again: the next look sends what still applies.
    const still = () => hears() && report.every((w) => this.approvals.withUser(root, w.agentId).some((r) => r.requestId === w.id));
    const sent = await this.compactor.wake(paseo, supervisor, text, false, undefined, still, "compact").catch((e) => void console.error("[capsule] the supervisor was not told of a wait:", e));
    if (!sent || sent === "not sent") this.untell(root, report.map((w) => w.id));
  }

  /** These waits count as not told, and their message as gone. */
  private untell(root: string, ids: readonly string[]) {
    this.save(root, (s) => {
      for (const id of ids) delete s.waits?.[id]?.told;
      delete s.waitNotice;
    });
  }

  private async checkStuck(paseo: PaseoApi, root: string, name: string, agentId: string, mute?: Signal): Promise<string[]> {
    const agent = await agentOf(paseo, agentId);
    const cases: { key: string; title: string; text: string }[] = [];
    if (agent && !agent.archivedAt) {
      // Nobody in the team can be told that the supervisor is silent.
      if (mute) cases.push({ key: `silent-${agentId}-${mute.mark}`, title: "The supervisor shows no sign of life", text: mute.text });
      for (const r of this.approvals.withUser(root, agentId)) {
        const waited = Date.now() - r.asked;
        if (waited >= this.limits.permission) cases.push({ key: `permission-${r.id}`, title: `${shownName(name)} still waits for your approval`, text: `It has waited ${minutes(waited)} for your answer: it ${r.title}.` });
      }
      const queue = this.compactor.active(agentId) ? undefined : await paseo.agents.ref(agentId).queue.list().catch(() => undefined);
      const items = queue?.items.filter((i) => i.state === "queued") ?? [];
      if (items.length) {
        const oldest = items.reduce((a, b) => (Date.parse(a.enqueuedAt) <= Date.parse(b.enqueuedAt) ? a : b));
        const waited = Date.now() - Date.parse(oldest.enqueuedAt);
        const paused = queue!.held || items.some((i) => i.held);
        if (paused || (waited >= this.limits.queue && !this.working(agent))) {
          cases.push({ key: `queue-${oldest.id}`, title: `${shownName(name)} is not getting its messages`,
            text: paused ? `Its message queue is paused, and ${waiting(items.length)}. Write in its chat to let the queue go on.` : `It is not working, but ${waiting(items.length)}, the oldest for ${minutes(waited)}. Open its chat to see why.` });
        }
      }
    }
    this.stuck.set(agentId, cases.map((c) => ({ kind: "stuck", text: c.text })));
    for (const c of cases) if (!readWatch(root).stuck.includes(c.key) && (await this.notify(agentId, c.key, c.title, c.text))) {
      const state = readWatch(root);
      writeTextAtomic(watchFile(root), JSON.stringify({ ...state, stuck: [...state.stuck, c.key] }));
    }
    return cases.map((c) => c.key);
  }

  /** A seat that has reported but left a server running still counts as running in Paseo. One that waits for an answer is followed as a request, not as a queue. */
  private working = (a: PaseoAgent) => a.pendingPermissions.length > 0 || a.status === "initializing" || (a.status === "running" && !this.approvals.reported.has(a.id));

  private async notify(agentId: string, key: string, title: string, body: string): Promise<boolean> {
    const sent = await this.notifications.send({ title, body, key: `capsule-${key}`, open: { type: "agent", agentId } }).catch((e: unknown) => void console.error("[capsule] notification failed:", e));
    return !!sent && sent.status !== "rate_limited";
  }

  /** For the roster. */
  view(board: Board, root: string, seat: string, agent: PaseoAgent | undefined): Trouble[] {
    if (!agent || agent.archivedAt) return [];
    const { silent, away } = readWatch(root);
    const still = agent.status !== "running" && agent.status !== "initializing" && !agent.pendingPermissions.length;
    const quiet = still && !waitsForProvider(away, agent.id) ? unreported(board, seat) : [];
    const says = { stopped: "It was stopped.", reminded: "It was reminded.", told: "It was reminded once, and the supervisor was told." };
    const refused = away?.refused?.[agent.id], out = Object.values(away?.out ?? {}).find((o) => agent.id in o.waiting);
    // What still comes: a message without a try, while the provider answers and it has not had one; else a try, while any is left.
    const spent = !!out && (out.over || out.tries >= TRIES), had = !!out?.sent?.[agent.id];
    const provider = !still ? undefined : refused ? `Its provider ${refused.why}. Capsule does not try this again: put it right, then write to it in its chat.`
      : spent && had ? `Its provider did not answer since ${clock(out!.since)}. Capsule stopped trying and sends it nothing more: once the provider is back, write to it in its chat.`
        : spent && !out!.ok ? `Its provider did not answer since ${clock(out!.since)}, also after ${TRIES} tries. Capsule stopped trying: once it is back, write to the supervisor, and the others go on too. Write to one that still shows this afterwards.`
          : out ? `Its provider does not answer since ${clock(out.since)}. Capsule tries again by itself (${out.tries} of ${TRIES} tries so far).` : undefined;
    return [...(provider ? [{ kind: "stuck" as const, text: provider }] : []), ...quiet.flatMap((r) => { const m = silent[keyOf(board, r.id)]; return m ? [{ kind: "silent" as const, text: `No report on ${r.id}. ${says[m]}` }] : []; }), ...(this.stuck.get(agent.id) ?? [])];
  }

  hold(root: string) { this.holding.add(root); }
  holds(root: string) { return this.holding.has(root); }
  /** Whether a member may be sent something that starts a turn by itself: not stopped by the user, and its team not left alone. */
  awake(root: string, agentId: string) { return !this.holding.has(root) && !this.events.halted(root, agentId) && !budgetStops(root); }
  release(root: string) { this.holding.delete(root); }

  /** What a closed member would be told after a restart: the text, what it is about, and whether the record is clear (the member was in a turn shortly before the stop). */
  private plan(board: Board, agent: PaseoAgent, me: Identity) {
    const state = readWatch(me.root);
    const seen = state.ranAt?.[agent.id], clear = !!seen && Date.now() - seen <= RECENT && (me.role === "supervisor" || !!state.running?.[agent.id]);
    let text: string, key: string, ids: string[];
    if (me.role === "seat") {
      // A stale open row alone is no interruption: the seat must have been inside a turn when Paseo stopped.
      if (!state.running?.[agent.id]) return;
      // A real turn after the final escalation ends it; an explicit stop stays.
      const over = (id: string) => { const k = keyOf(board, id); return state.silent[k] === "told" && (state.turns?.[agent.id] ?? 0) > (state.toldAt?.[k] ?? 0); };
      ids = unreported(board, me.seat).map((r) => r.id).filter((id) => over(id) || !["told", "stopped"].includes(state.silent[keyOf(board, id)]));
      if (!ids.length) return;
      key = JSON.stringify(ids.map((id) => keyOf(board, id)));
      text = restartNotice(me.seat, ids);
    } else {
      const reports = board.open().filter((r) => r.status === "reported" && state.acted && !state.acted.includes(keyOf(board, r.id))).map((r) => r.id), cut = !!state.running?.[agent.id];
      if (!reports.length && !cut) return;
      ids = reports;
      key = JSON.stringify([cut, reports.map((id) => keyOf(board, id))]);
      text = restartSupervisor(cut, reports);
    }
    return { text, key, clear, ids, seen, state };
  }

  /** The members that Paseo's stop cut off and that nobody has told yet, as one line for the Team view. Nothing for a team without open work. */
  interrupted(board: Board, root: string, found: { agent: PaseoAgent; me: Identity }[]) {
    const cut = found.flatMap(({ agent, me }) => {
      if (agent.status !== "closed" || agent.archivedAt) return [];
      const p = this.plan(board, agent, me);
      return p && !awaitsTry(p.state, agent.id) && (waitsAfterClose(board) || !p.clear) && p.state.woke?.[agent.id] !== p.key ? [{ me, p }] : [];
    });
    const n = held(board);
    // A held message is pending delivery, work in its own right, whatever the board rows say.
    const heldBack = !!n && (waitsAfterClose(board) || !lately(root));
    // What waits for the budget also waits for Continue while the team is held: without this line nothing would offer it.
    const budget = this.holding.has(root) ? waitingForBudget(this.compactor, root) : 0;
    // A team that is left alone starts nothing by itself, so what no longer waits for anything open is shown.
    const { ready, stopped, cancelled } = this.holding.has(root) || !lately(root) ? settledOf(board) : { ready: [], stopped: [], cancelled: [] };
    const waited = [
      ready.length ? `${ready.join(", ")} ${ready.length > 1 ? "are" : "is"} ready to start` : "",
      stopped.length ? `${stopped.join(", ")} ${stopped.length > 1 ? "are" : "is"} stopped and need${stopped.length > 1 ? "" : "s"} the supervisor` : "",
      cancelled.length ? `${cancelled.join(", ")} will not start: what ${cancelled.length > 1 ? "they wait" : "it waits"} for was cancelled` : "",
    ].filter(Boolean);
    if (!cut.length && !heldBack && !budget && !waited.length) return null;
    const names = cut.map(({ me }) => me.seat), work = [...new Set(cut.flatMap(({ me, p }) => me.role === "seat" ? p.ids : []))];
    const at = Math.min(...cut.map(({ p }) => p.seen ?? Infinity), heldSince(board));
    const messages = n + budget ? `${n + budget} held message${n + budget === 1 ? "" : "s"} not yet sent` : "";
    const head = names.length ? [`${names.join(", ")} did not finish${work.length ? ` ${work.join(", ")}` : ""} when Paseo was closed`, messages] : [messages && `Messages are held back: ${messages}`];
    return {
      text: `${[...head, ...waited].filter(Boolean).join("; ")}.`,
      at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    };
  }

  /** After Paseo was started again, every member is closed. The ones that were cut off go on, each once; a supervisor that has reports waiting too. `forced`: the user pressed Continue, so the record and the setting do not matter. */
  async resume(paseo: PaseoApi, agent: PaseoAgent, me: Identity, forced = false) {
    // One send per member at a time: a second call while the first is under way would take it for a crashed send.
    if (this.going.has(agent.id)) return;
    this.going.add(agent.id);
    try { await this.resumeOnce(paseo, agent, me, forced); } finally { this.going.delete(agent.id); }
  }

  private async resumeOnce(paseo: PaseoApi, agent: PaseoAgent, me: Identity, forced: boolean) {
    await Promise.all([...this.pending]);
    const board = openTeam(me.root);
    if (agent.status !== "closed" || agent.archivedAt || !board || board.local().seats?.[me.seat] !== agent.id && me.role === "seat" || (me.role === "supervisor" && board.local().supervisor !== agent.id)) return;
    // Without a record of a turn shortly before the stop, the member was not cut off: an abandoned team stays asleep.
    const plan = this.plan(board, agent, me);
    // A member that waits for its provider goes on when its try is due, not because Paseo started.
    if (!plan || (!forced && (!plan.clear || waitsAfterClose(board) || awaitsTry(plan.state, agent.id)))) return;
    const { text, key, state } = plan;
    if (state.woke?.[agent.id] === key && !(state.sending?.[agent.id] && (await this.lost(paseo, agent.id, text, state.sending[agent.id])))) return;
    // Saved first: a message too few is better than one twice. A send that is known to have failed is taken back.
    this.save(me.root, (s) => { (s.woke ??= {})[agent.id] = key; (s.sending ??= {})[agent.id] = Date.now(); });
    try {
      await this.compactor.wake(paseo, agent.id, text);
    } catch (e) {
      this.save(me.root, (s) => { delete s.woke?.[agent.id]; delete s.sending?.[agent.id]; });
      throw e;
    }
    this.save(me.root, (s) => void delete s.sending?.[agent.id]);
  }

  /** True only if it could be read that the message is not there, neither waiting nor in the conversation since this attempt began (the queue text may carry the role as well). undefined: it could not be read. */
  private async lost(paseo: PaseoApi, agentId: string, text: string, since: number | true) {
    try {
      const ref = paseo.agents.ref(agentId);
      const sent = [text, noMentions(text)], holds = (got: string) => sent.some((t) => got.includes(t));
      const queued = (await ref.queue.list()).items.some((i) => holds(i.text));
      const said = (await readPage(ref.timeline, { direction: "tail", limit: 500 })).entries.some(({ item, timestamp }) => item.type === "user_message" && holds(item.text) && (since === true || Date.parse(timestamp) >= since - 5000));
      return !queued && !said;
    } catch { return undefined; }
  }

  stop() {
    this.down = true;
    this.events.stop();
    clearInterval(this.every);
    for (const t of this.timers) clearTimeout(t);
  }
}
