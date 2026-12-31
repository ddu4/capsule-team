// Events at work: Capsule's own look runs the commands that are due and wakes the supervisor for what they found.
// A team without a trigger costs one look for a file that is not there.
import type { PaseoApi } from "@getpaseo/client";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import type { Compactor } from "./compaction.ts";
import { isClosedStatus, type Board } from "./core/board.ts";
import { seatTool } from "./tool-name.ts";
import { fingerprint, needsApproval, run, RUN, runEnv } from "./event-run.ts";
import { hasStore, readSettings, readStore, writeSettings, writeStore, type Settings } from "./event-store.ts";
import { confirm, gapped, isOpen, isUrgent, line, message, parse, pick, reminder, reopen, RULES, take, tidy, weigh, type Event, type Item, type Recall, type Store, type Trigger, type Why } from "./events.ts";
import { passesOn, type Lock } from "./origin.ts";
import { onlyReads } from "./reads.ts";
import { queueHeld, reach, receiverOf, takeBack, toRecall, toSupervisor, waitsForChat, type Reach } from "./receivers.ts";
import { answered } from "./queue.ts";
import { chatDue, deliverRequests, reconcile } from "./requests.ts";
import { agentOf, deliver, openTeam, waitsAfterClose } from "./team.ts";
import { budgetStops, changeBudget, readBudget, upToDate } from "./budget.ts";

/** What the engine asks of the watch: a team that waits for Continue, a supervisor the user stopped, and whether a message is missing. */
export type Seams = {
  holds(root: string): boolean; halted(root: string, agentId: string): boolean;
  /** undefined: it could not be told. */ lost(paseo: PaseoApi, agentId: string, text: string, since: number): Promise<boolean | undefined>;
  /** A turn of this agent was seen to start and not to end. */ running(agentId: string): boolean;
  lockOf(paseo: PaseoApi, agentId: string): Promise<Lock | undefined>;
  /** When its last turn started. */ ranAt(root: string, agentId: string): number | undefined;
};
const MARK = "[notice: events]";

/** A message is taken back by its text, so none may be found in, or hold, another one remembered for the member. */
function apart(store: Store, to: string, text: string): string {
  const others = [...(store.recalls ?? []).filter((c) => c.name === to), ...(store.messages?.[to] ?? [])].map((m) => m.text);
  let own = text;
  // The number goes at the end of the first line.
  for (let n = 2; others.some((other) => own.includes(other) || other.includes(own)); n++) own = text.replace(/\.(?=\n)/, ` (${n}).`);
  return own;
}

export class Events {
  private readonly running = new Map<string, Promise<void>>();
  /** Teams with a message under way. */
  private readonly sending = new Set<string>();
  /** When the user was last told that a team's stored files cannot be read. */
  private readonly unread = new Map<string, number>();
  /** Take-backs under way, one for each copy. */
  private readonly recalling = new Set<string>();
  private readonly stopping = new AbortController();
  private readonly notifications: PluginNotifications;
  private readonly compactor: Compactor;
  private readonly seams: Seams;

  constructor(notifications: PluginNotifications, compactor: Compactor, seams: Seams) {
    this.notifications = notifications;
    this.compactor = compactor;
    this.seams = seams;
  }

  /** Starts what is due, without waiting for it, and sends what has gathered. */
  async look(paseo: PaseoApi, board: Board, root: string) {
    try {
      // What members brought needs no trigger, and switching events off does not hold it.
      const brought = hasStore(root) && (await this.requests(paseo, board, root));
      // Also while events are off or the team waits for Continue: the copy must be gone before the member goes on.
      if (hasStore(root)) await this.recall(paseo, root);
      const settings = readSettings(root);
      if (!settings || settings.off) {
        if (brought) await this.overdue(board, root);
        return;
      }
      const store = readStore(root), now = Date.now();
      // Written before any run starts: a run writes too, and its first steps are at once.
      let changed = tidy(store, now);
      // Closing an assignment marks its events in the same step, so what is left on a closed one did not come that way.
      if (store.events.some((e) => e.status === "working")) {
        const open = new Set(board.rows().filter((r) => !isClosedStatus(r.status)).map((r) => r.id));
        changed = reopen(store, (id) => open.has(id), now) || changed;
      }
      if (changed) writeStore(root, store);
      for (const t of settings.triggers) {
        const state = store.state[t.name];
        // Counted from the start of the last run, with room for the timer between two looks: every minute is every minute.
        if (!t.on || state?.paused || (state?.ran !== undefined && now - state.ran < t.every * 60_000 - 5000)) continue;
        void this.start(board, root, t);
      }
      await this.deliver(paseo, board, root, settings);
      this.broken(root, settings);
      await this.announce(board, root);
      await this.overdue(board, root);
    } catch (e) {
      console.error(`[capsule] events in ${root}:`, e);
      // A damaged file is left as it is; nothing runs until somebody mends it.
      if (/cannot be read/.test((e as Error).message) && Date.now() - (this.unread.get(root) ?? 0) > RULES.day && (await this.notify(board, "unread", "Events are paused", (e as Error).message))) this.unread.set(root, Date.now());
    }
  }

  /** Keeps what members brought in step, and says what is to be said. False if there is none. */
  private async requests(paseo: PaseoApi, board: Board, root: string): Promise<boolean> {
    const key = `requests ${root}`, store = readStore(root);
    if (!store.events.some((e) => e.member)) return false;
    if (this.sending.has(key)) return true;
    this.sending.add(key);
    try {
      if (reconcile(board, store, Date.now())) writeStore(root, store);
      await deliverRequests({
        paseo, compactor: this.compactor, board, root,
        stopped: (agentId) => this.seams.halted(root, agentId) || this.seams.holds(root) || budgetStops(root),
        lost: (agentId, text, since) => this.seams.lost(paseo, agentId, text, since),
      });
    } finally {
      this.sending.delete(key);
    }
    return true;
  }

  /** The run of a trigger, the one under way if there is one. */
  private start(board: Board, root: string, t: Trigger, byUser = false): Promise<void> {
    const key = `${root}\n${t.name}`;
    let run = this.running.get(key);
    if (!run) this.running.set(key, (run = this.check(board, root, t, byUser).catch((e) => console.error(`[capsule] the trigger ${t.name} could not be run:`, e)).finally(() => this.running.delete(key))));
    return run;
  }

  /** The user's "Check now". */
  async checkNow(board: Board, root: string, name: string) {
    const settings = readSettings(root), t = settings?.triggers.find((x) => x.name === name);
    if (!t || !t.on || settings!.off || readStore(root).state[name]?.paused) throw new Error("It is switched off or paused.");
    await this.start(board, root, t, true);
  }

  /** Whether the user stopped the supervisor, so that events wait. */
  halted(root: string, agentId: string) {
    return this.seams.halted(root, agentId);
  }

  /** Resolves once the commands that are running have ended. */
  async settled() {
    await Promise.all(this.running.values());
  }

  stop() {
    this.stopping.abort();
  }

  /** `byUser`: asked for between the checks, so it does not count for the alert rule. */
  private async check(board: Board, root: string, t: Trigger, byUser: boolean) {
    const why = t.approved ? undefined : needsApproval(board, root, t.command);
    if (why) return this.pause(root, t, `the supervisor would need your approval for this (${why})`);
    const scripts = fingerprint(t.command, root);
    // What only reads runs nothing, also where it was approved by an older rule that had it wait.
    if (t.scripts && t.scripts !== scripts && onlyReads(t.command, runEnv())) return this.pause(root, t, "a file it runs or names has changed");
    if (!t.scripts) this.remember(root, t.name, scripts);
    const started = Date.now();
    const ran = await run(t.command, root, this.stopping.signal);
    if (this.stopping.signal.aborted) return;
    // The trigger may have been changed, switched off or removed meanwhile.
    const settings = readSettings(root), current = settings?.triggers.find((x) => x.name === t.name);
    if (!current?.on || settings!.off || current.command !== t.command) return;
    const found = ran.error === undefined ? parse(ran.out) : undefined;
    const error = ran.error ?? (found!.items.length > RUN.events ? `listed more than ${RUN.events} events` : undefined);
    const store = readStore(root), at = Date.now(), state = (store.state[t.name] ??= {});
    if (!byUser && state.ran !== undefined && gapped(state.ran, started, current.every)) {
      // Triggers that stopped together make one gap.
      const old = store.gap;
      store.gap = old && state.ran <= old.to ? { from: Math.min(old.from, state.ran), to: Math.max(old.to, started) } : { from: state.ran, to: started };
    }
    // A run the user asked for does not move the checks.
    if (byUser) state.checked = started;
    else state.ran = started;
    if (error !== undefined) {
      state.fails = (state.fails ?? 0) + 1;
      state.since ??= at;
      state.error = line(error, 500);
      // The supervisor hears first and may repair it; the user only if it goes on (see `broken`).
      if (state.fails === 3) take(store, current, [{ id: "failing", title: `failing: ${line(error, 140)}. Repair it with trigger (test, change).` }], at, { own: true });
    } else {
      const { items, bad } = found!;
      delete state.fails; delete state.error; delete state.since; delete state.told; delete state.notices?.failing;
      state.bad = bad.length || undefined;
      // With a rule, only what is listed often enough is an event, and what stops being one is gone.
      // An answer that cannot be read whole says nothing about what it leaves out, so it is no check.
      const weighed = current.alert && !bad.length && !byUser ? weigh(state.window, current.alert, items, started, current.every) : undefined;
      state.window = current.alert ? weighed?.window ?? state.window : undefined;
      const fits = take(store, current, current.alert ? weighed?.alerts ?? [] : items, at, current.alert
        ? { complete: !!weighed?.decided && !weighed.dropped }
        : { quiet: !state.listed && !current.sendFirst, complete: current.complete && !bad.length });
      const own: Item[] = [
        ...(bad.length ? [{ id: "bad", title: line(`${bad.length} line${bad.length === 1 ? "" : "s"} could not be read; the first: ${bad[0]}`) }] : []),
        ...(weighed?.dropped ? [{ id: "many", title: `more than ${RULES.followed} things to follow, so some alerts may be missed. Narrow the command with trigger (change).` }] : []),
      ];
      take(store, current, own, at, { own: true, complete: true });
      state.listed = true;
      if (!fits && !state.full) (state.notices ??= {}).full = ["Too many events are open", `${RULES.events} events are open. New ones from ${t.name} wait until some are closed or dropped.`];
      state.full = !fits || undefined;
    }
    writeStore(root, store);
  }

  /** A trigger that still fails an hour after the supervisor was told of it is the user's to hear of, once. */
  private broken(root: string, settings: Settings) {
    const store = readStore(root), now = Date.now();
    let changed = false;
    for (const t of settings.triggers) {
      const state = store.state[t.name];
      if (!t.on || !state || state.told || (state.fails ?? 0) < 3) continue;
      // Sent in this run of failures, not in an earlier one.
      const told = store.events.find((e) => e.n === store.seen[`${t.name}\rfailing`]?.event)?.sent;
      if (told === undefined || told < state.since! || now - told < RULES.broken) continue;
      const what = t.watches || t.name;
      (state.notices ??= {}).failing = [`Not watching: ${line(what, 80)}`, line(`It has not worked since ${new Date(state.since!).toTimeString().slice(0, 5)}: ${line(state.error ?? "", 250)}. If it needs a sign-in or a program, set that up on this computer; or ask the supervisor to change or remove the trigger ${t.name}.`, 400)];
      state.told = changed = true;
    }
    if (changed) writeStore(root, store);
  }

  /** A notification about a trigger is kept until it has gone out. */
  private async announce(board: Board, root: string) {
    for (const [name, { notices }] of Object.entries(readStore(root).state)) {
      for (const [kind, notice] of Object.entries(notices ?? {}) as ["paused" | "failing" | "full", [string, string]][]) {
        if (!(await this.notify(board, `${name}-${kind}`, ...notice))) continue;
        const store = readStore(root), state = store.state[name];
        if (state?.notices?.[kind]?.[1] !== notice[1]) continue;
        delete state.notices[kind];
        writeStore(root, store);
      }
    }
  }

  private remember(root: string, name: string, scripts: string) {
    const settings = readSettings(root), t = settings?.triggers.find((x) => x.name === name);
    if (!t) return;
    t.scripts = scripts;
    writeSettings(root, settings!);
  }

  private pause(root: string, t: Trigger, why: string) {
    const store = readStore(root), state = (store.state[t.name] ??= {});
    state.paused = why;
    (state.notices ??= {}).paused = [`The trigger ${t.name} is paused`, why];
    take(store, t, [{ id: "paused", title: line(`paused: ${why}`) }], Date.now(), { own: true });
    writeStore(root, store);
  }

  /**
   * One message to each recipient with all that waits for it. It is recorded before it goes out, so that a stop of the plugin in
   * between repeats nothing and loses nothing. The receiver of a trigger is looked up now; the supervisor gets what it cannot.
   */
  private async deliver(paseo: PaseoApi, board: Board, root: string, settings: Settings) {
    const supervisor = board.local().supervisor;
    if (!supervisor || this.sending.has(root)) return;
    this.sending.add(root);
    try {
      // One chat that fails holds up only its own: what it was sent stays recorded.
      const failed = (to: string | undefined) => (e: unknown) => console.error(`[capsule] events for ${to ?? "the supervisor"} in ${root}:`, e);
      for (const to of [undefined, ...Object.keys(readStore(root).handed ?? {})]) await this.landed(paseo, board, root, to).catch(failed(to));
      // A team that waits for Continue waits as a whole.
      if (this.seams.holds(root) && waitsAfterClose(board)) return;
      // Out of budget: nothing is routed, marked or reminded, so the order and the one reminder are as they were when the team goes on.
      await upToDate(root);
      if (budgetStops(root)) return await this.budgetAlerts(board, root, settings);
      const names = new Set<string>(), receiver = (e: Event) => settings.triggers.find((t) => t.name === e.trigger)?.to;
      /** The member an event would go to now. Capsule's own events and what the supervisor took on stay with it. */
      const wanted = (e: Event): { name?: string; none?: string } => {
        if (e.own || e.assignment) return {};
        const to = e.tell?.to;
        if (to) return to === "supervisor" ? {} : { name: to };
        // What someone was told stays with them: the trigger's receiver, as it is now, is for what nobody was told or what comes back.
        if (e.holder) return { name: e.holder };
        return e.sent !== undefined && e.status !== "new" ? {} : receiverOf(board, receiver(e));
      };
      for (const e of readStore(root).events.filter(isOpen)) {
        if (e.holder) names.add(e.holder);
        const name = e.tell && !e.member ? wanted(e).name : undefined;
        if (name) names.add(name);
      }
      const reached = new Map<string, Reach>();
      for (const name of names) {
        // One chat that cannot be asked about holds up only its own.
        reached.set(name, await reach(paseo, board, name, {
          halted: (agentId) => this.seams.halted(root, agentId), chatDue: (agentId) => chatDue(board, name, agentId),
        }).catch((e) => (console.error(`[capsule] the chat of ${name} could not be looked at:`, e), { later: true as const })));
      }
      const urgent = (e: Event) => isUrgent(settings.triggers, e);
      // Who is in a turn or about to be: an event's text must not reach a turn that may change things.
      const work = new Map<string, "locked" | "open">();
      for (const [name, r] of reached) {
        if (!("agent" in r) || !r.agent) continue;
        const at = await this.atWork(paseo, r.agent).catch((e) => (console.error(`[capsule] the turn of ${name} could not be looked at:`, e), "open" as const));
        if (at) work.set(name, at);
      }
      // A chat that kept this many copies gets nothing new, so that they cannot gather without end.
      const full = (name: string, agent: string) => (readStore(root).recalls ?? []).filter((c) => c.name === name && c.agent === agent).length >= RULES.copies;
      const before = readStore(root);
      const { changed, left } = takeBack(before, reached, urgent, board.local().seats ?? {}, full, Date.now(), (name) => work.has(name));
      for (const [name, moved] of left) toRecall(before, name, board.local().seats?.[name], moved);
      if (changed) writeStore(root, before);
      if (left.size) await this.recall(paseo, root);
      for (const [name, r] of reached) if ("agent" in r && full(name, r.agent)) reached.set(name, { no: `earlier messages to ${name} could not be taken back` });

      const notes = new Map<number, string>();
      /** undefined: the supervisor; null: nobody yet. */
      const route = (store: Store, e: Event): string | null | undefined => {
        // Under way to somebody already.
        if ([store.sending, ...Object.values(store.handed ?? {})].some((s) => s?.told.some(([n]) => n === e.n))) return null;
        const { name, none } = wanted(e);
        if (none) notes.set(e.n, `for ${receiver(e)!.replace("kind:", "")}: ${none}`);
        if (!name) return undefined;
        const r = reached.get(name);
        if (!r) return null;
        if ("agent" in r) {
          const at = work.get(name);
          if (!at) return name;
          // In a turn an event started it is queued and gets a locked turn of its own; another turn may change things.
          if (!urgent(e)) return null;
          if (at === "locked") return name;
          notes.set(e.n, `for ${name}: it is at work on something else`);
          return undefined;
        }
        // Its holder keeps it while that may pass; `takeBack` says when it does not.
        if ("no" in r && e.holder === name) return null;
        // A chat that is about to be reopened gets it then, unless it cannot wait.
        if ("later" in r && waitsForChat(urgent(e), e.tell!.since, Date.now())) return null;
        notes.set(e.n, `for ${name}: ${"no" in r ? r.no : `the chat of ${name} is not ready`}`);
        return undefined;
      };
      for (const to of [undefined, ...[...reached].flatMap(([name, r]) => ("agent" in r ? [name] : []))]) {
        await this.send(paseo, board, root, settings, to, (store, e) => route(store, e) === to, notes).catch(failed(to));
      }
      for (const [name, r] of reached) if ("agent" in r && r.agent && !work.has(name)) await this.remind(paseo, board, root, name, r.agent).catch(failed(name));
    } finally {
      this.sending.delete(root);
    }
  }

  /** An urgent event that the budget keeps from starting is told to the user, once for each stop. */
  private async budgetAlerts(board: Board, root: string, settings: Settings) {
    const b = readBudget(root);
    if (!b || b === "unreadable") return;
    for (const e of readStore(root).events.filter((e) => isOpen(e) && !e.member && isUrgent(settings.triggers, e) && !b.alerts?.includes(e.n))) {
      if (!(await this.notify(board, `budget-${e.n}`, `${board.config().team.name}: urgent alert, not started`, `${e.title}. The budget is used up.`))) continue;
      changeBudget(root, (now) => { (now.alerts ??= []).push(e.n); });
    }
  }

  private async atWork(paseo: PaseoApi, agentId: string): Promise<"locked" | "open" | undefined> {
    const agent = await agentOf(paseo, agentId);
    const busy = agent?.status === "running" || agent?.status === "initializing" || !!agent?.pendingPermissions.length || this.seams.running(agentId)
      || this.compactor.active(agentId) || this.compactor.holds(agentId, "") || !!(await paseo.agents.ref(agentId).queue.list()).items.length;
    // Only a turn that Capsule saw start and knows to be an event's is safe to send into.
    return busy ? (this.seams.running(agentId) && passesOn(await this.seams.lockOf(paseo, agentId)) ? "locked" : "open") : undefined;
  }

  /** A member whose turn ended with an event it was told still open hears of that once. */
  private async remind(paseo: PaseoApi, board: Board, root: string, name: string, agentId: string) {
    const store = readStore(root), ran = this.seams.ranAt(root, agentId), now = Date.now();
    if (store.handed?.[name] || this.seams.halted(root, agentId) || (this.seams.holds(root) && waitsAfterClose(board))) return;
    const open = store.events.filter((e) => e.holder === name && isOpen(e) && !e.member && e.status !== "working" && !e.tell && e.reminded === undefined && e.sent !== undefined && ran !== undefined && ran >= e.sent);
    if (!open.length) return;
    for (const e of open) e.reminded = now;
    writeStore(root, store);
    const how = await this.compactor.wake(paseo, agentId, reminder(name, open, seatTool(board, name)), false, undefined, undefined, undefined, () => (this.seams.halted(root, agentId) ? "gone" : false));
    if (how !== "not sent") return;
    const later = readStore(root);
    for (const e of later.events) if (e.holder === name && e.reminded === now) delete e.reminded;
    writeStore(root, later);
  }

  /**
   * What moved to the supervisor is taken out of the former holder's unread messages, so that it is not told to both. Other
   * messages stay. Each copy is tried at every look until its chat holds it no more, on its own: a chat that does not answer
   * holds up nothing else, so this waits only a moment for those it starts.
   */
  private async recall(paseo: PaseoApi, root: string) {
    const started = (readStore(root).recalls ?? []).flatMap((copy) => {
      const key = `${root}\n${copy.agent}\n${copy.text}`;
      if (this.recalling.has(key)) return [];
      this.recalling.add(key);
      return [this.takeCopy(paseo, root, copy)
        .catch((e: unknown) => console.error(`[capsule] the message to ${copy.name} was not taken back in ${root}:`, e))
        .finally(() => this.recalling.delete(key))];
    });
    if (!started.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(started), new Promise((done) => { timer = setTimeout(done, 500); })]);
    clearTimeout(timer);
  }

  private async takeCopy(paseo: PaseoApi, root: string, copy: Recall) {
    // A refresh that fails says nothing about the copy. Only a chat that is shown as gone or archived has none.
    const agent = (await answered(paseo.agents.ref(copy.agent).refresh()))?.agent;
    const same = (c: Recall) => c.agent === copy.agent && c.text === copy.text;
    // Saved before the copy is removed: after a stop in between, a copy that is gone says nothing about whether it was read.
    const withdrawing = (begun: boolean) => {
      const store = readStore(root), record = store.recalls?.find(same);
      if (!record || !!record.begun === begun) return;
      if (begun) record.begun = true;
      else delete record.begun;
      writeStore(root, store);
    };
    const { taken, stayed } = agent && !agent.archivedAt
      ? await this.compactor.unsay(paseo, copy.agent, (part) => part.includes(copy.text), withdrawing)
      : { taken: [], stayed: false };
    if (stayed || this.stopping.signal.aborted) return;
    const store = readStore(root), record = store.recalls?.find(same);
    // Still on its way: it may arrive yet.
    if (!record || store.handed?.[copy.name]?.text === copy.text) return;
    store.recalls = store.recalls!.filter((c) => !same(c));
    // What went with the same message was not read either, or, if an earlier withdrawal got no answer, may not have been.
    // What was told again or changed hands since, or waits to be told again, stays as it is.
    const why = taken.length ? copy.why : `${copy.why}; ${copy.name} may have read its message about it`;
    if (taken.length || record.begun) for (const e of store.events) {
      if (copy.events.includes(e.n) && e.holder === copy.name && e.sent === copy.at && !e.tell && isOpen(e) && !e.member && e.status !== "working") toSupervisor(e, copy.name, why);
    }
    const kept = store.messages?.[copy.name]?.filter((m) => m.text !== copy.text || (m.agent ?? copy.agent) !== copy.agent);
    if (kept) store.messages![copy.name] = kept;
    writeStore(root, store);
  }

  /** Finds out whether a message under way arrived; until then nothing more goes to that recipient. */
  private async landed(paseo: PaseoApi, board: Board, root: string, to: string | undefined) {
    const store = readStore(root), before = to ? store.handed?.[to] : store.sending;
    if (!before) return;
    // A new chat never got it. One that was being opened for it is whichever the member has now.
    const current = to ? board.local().seats?.[to] : board.local().supervisor, agent = before.agent || current;
    const gone = agent !== current;
    const lost = gone || !agent || (!this.compactor.holds(agent, before.text) && (await this.seams.lost(paseo, agent, before.text, before.at)));
    // Paseo may still be delivering a send that was not answered, also one of the plugin before a reload.
    if (lost === undefined ? !to || Date.now() - before.at < RULES.away : lost && !gone && Date.now() - before.at < RULES.resend) return;
    // A member's chat that cannot be read for this long does not keep its events: they are routed again.
    this.settle(board, root, lost === false, to);
  }

  private async send(paseo: PaseoApi, board: Board, root: string, settings: Settings, to: string | undefined, mine: (store: Store, e: Event) => boolean, notes: ReadonlyMap<number, string>) {
    const agentId = (to ? board.local().seats?.[to] : board.local().supervisor) ?? "";
    const stopped = () => budgetStops(root) || this.seams.halted(root, agentId) || (this.seams.holds(root) && waitsAfterClose(board));
    let unread = false;
    if (agentId) {
      const agent = await agentOf(paseo, agentId);
      if (!agent || agent.archivedAt || stopped()) return;
      const queue = await paseo.agents.ref(agentId).queue.list();
      if (queueHeld(queue)) return;
      unread = queue.items.some((i) => i.state === "queued" && i.text.includes(MARK)) || this.compactor.holds(agentId, MARK);
    } else if (stopped()) return;
    const store = readStore(root), now = Date.now();
    if (to ? store.handed?.[to] : store.sending) return;
    const events = pick(store, settings.triggers, settings, now, unread, (e) => mine(store, e), to ? store.sendsTo?.[to] ?? [] : store.sends);
    if (events === "limit") return await this.usedUp(board, root, store, settings.limit, to);
    if (!events) return;
    const written = message(store, settings.triggers, events, to, notes, seatTool(board, to)), { gone } = written;
    const text = to ? apart(store, to, written.text) : written.text;
    const sending = { text, agent: agentId, at: now, told: events.map((e): [number, number, Why] => [e.n, e.rev, e.tell!.why]), gone };
    if (to) (store.handed ??= {})[to] = sending;
    else store.sending = sending;
    writeStore(root, store);
    // A send that fails may still have arrived: the next look finds out.
    const stays = () => (stopped() ? ("gone" as const) : (false as const));
    const how = agentId
      ? await this.compactor.wake(paseo, agentId, text, false, undefined, undefined, undefined, stays)
      : await deliver(paseo, board, board.members().find((s) => s.name === to)!, text, new Set(), this.compactor, undefined, undefined, stays);
    this.settle(board, root, how !== "not sent", to);
  }

  private settle(board: Board, root: string, arrived: boolean, to?: string) {
    const store = readStore(root);
    if (arrived) confirm(store, to, to ? board.local().seats?.[to] : undefined);
    else if (to) delete store.handed?.[to];
    else delete store.sending;
    writeStore(root, store);
  }

  private async usedUp(board: Board, root: string, store: Store, limit: number, to: string | undefined) {
    if (Date.now() - ((to ? store.noticed.limits?.[to] : store.noticed.limit) ?? 0) < RULES.day) return;
    if (!(await this.notify(board, `limit-${to ?? "supervisor"}`, "Events wait", `Today's ${limit} messages about events to ${to ?? "the supervisor"} are used up (each receiver has its own). They go out with the next allowed one.`))) return;
    const now = readStore(root);
    if (to) (now.noticed.limits ??= {})[to] = Date.now();
    else now.noticed.limit = Date.now();
    writeStore(root, now);
  }

  /** Once a day at most: events that nobody has finished for a day. */
  private async overdue(board: Board, root: string) {
    const store = readStore(root), now = Date.now();
    // A backlog entry is decided; work that was closed without a word on whether it is live is not.
    const old = store.events.filter((e) => ((e.status === "new" || e.status === "passed") && !e.parked && now - e.at > RULES.day)
      || (isOpen(e) && e.finishedAt !== undefined && !e.ready && now - e.finishedAt > RULES.day));
    if (!old.length || now - (store.noticed.old ?? 0) < RULES.day) return;
    const held = old.filter((e) => e.holder && !e.member).map((e) => `E-${e.n} (${e.holder})`);
    const title = held.length ? "Events wait" : "Events wait for the supervisor";
    if (!(await this.notify(board, "old", title, `${old.length} event${old.length === 1 ? " has" : "s have"} been open for over a day with nobody working on ${old.length === 1 ? "it" : "them"}.${held.length ? ` A receiver has: ${held.slice(0, 10).join(", ")}.` : ""}`))) return;
    const later = readStore(root);
    later.noticed.old = now;
    writeStore(root, later);
  }

  private async notify(board: Board, key: string, title: string, body: string): Promise<boolean> {
    const agentId = board.local().supervisor;
    const sent = await this.notifications.send({ title, body, key: `capsule-events-${key}`, ...(agentId ? { open: { type: "agent" as const, agentId } } : {}) })
      .catch((e: unknown) => void console.error("[capsule] notification failed:", e));
    return !!sent && sent.status !== "rate_limited";
  }
}
