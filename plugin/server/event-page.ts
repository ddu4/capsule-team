// The Events page and its row in the Team view, as ready lines of text. The page only lays them out.
import type { z } from "zod";
import { dropEvents, readSettings, readStore, removeTrigger, setChecking, setNumbers, switchTrigger, type Settings } from "./event-store.ts";
import { dueFrom, isOpen, isUrgent, mayStillRead, RULES, type Alert, type Event, type Store, type Trigger } from "./events.ts";
import { goesToSupervisor, receiverLine, receiverOf, waitsForChat } from "./receivers.ts";
import { chatDue } from "./requests.ts";
import type { Board } from "./core/board.ts";
import { quoted, requestState } from "./requests.ts";
import type { eventAction, EventsPage } from "../shared/team.ts";

/** Why an event was dropped with the button of the page. */
export const BY_USER = "Dropped by you";

/** Failures in a row after which the supervisor is told. */
const TOLD = 3;

const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);
function ago(at: number, now: number): string {
  const min = Math.max(0, Math.round((now - at) / 60_000));
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}
const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const failing = (t: Trigger, store: Store) => t.on && (!!store.state[t.name]?.paused || (store.state[t.name]?.fails ?? 0) >= TOLD);

const stored = (root: string) => ({ settings: readSettings(root), store: readStore(root) });

/** The row in the Team view. */
export function eventsRow(root: string): { line: string; bad: boolean } {
  try {
    const { settings, store } = stored(root), triggers = settings?.triggers ?? [];
    const open = store.events.filter(isOpen).length, broken = triggers.filter((t) => failing(t, store)).length;
    const parts = [
      open ? `${open} open` : triggers.length || store.events.length ? "none open" : "none",
      ...(broken ? [`${many(broken, "trigger")} failing`] : []),
      ...(settings?.off && triggers.length ? ["checking off"] : []),
    ];
    return { line: `Events · ${parts.join(" · ")}`, bad: broken > 0 };
  } catch {
    return { line: "Events · cannot be read", bad: true };
  }
}

/** "9 of the last 10 checks fail", and how it stands. */
export function ruleLine(rule: Alert, window: Store["state"][string]["window"]): string {
  const need = Math.ceil((rule.percent * rule.checks) / 100), end = Math.ceil((rule.percent * rule.checks) / 200);
  const things = Object.values(window?.things ?? {}), most = Math.max(0, ...things.map((x) => x.bits.split("1").length - 1));
  const now = !window ? "no check yet" : `${things.length > 1 ? "up to " : ""}${most} of the last ${many(window.n, "check")} failed${window.n < rule.checks ? `, decides after ${rule.checks}` : ""}`;
  return `Alert when ${need} of the last ${rule.checks} checks fail, over when fewer than ${end} do. Now: ${now}.`;
}

function wrong(error: string): string {
  if (/^(a program was not found|exit (127|9009)\b)/.test(error)) return "A program it needs was not found on this computer.";
  if (/^exit /.test(error)) return "Its command ended with an error.";
  if (/^took over/.test(error)) return "Its command took too long.";
  if (/^listed nothing/.test(error)) return "Its command printed an error and listed nothing.";
  if (/^(printed|listed) more than/.test(error)) return "Its command lists more than Capsule can take.";
  return "Its command did not work.";
}

function card(t: Trigger, store: Store, off: boolean, now: number, board?: Board): EventsPage["triggers"][number] {
  const state = store.state[t.name] ?? {}, open = store.events.filter((e) => e.trigger === t.name && isOpen(e)).length;
  const by = t.by === "user" ? "you" : "the supervisor";
  const not = t.to && board ? goesToSupervisor(board, t.to) : undefined;
  const to = t.to ? `for ${receiverLine(board, t.to)}${not ? ` (goes to the supervisor: ${not})` : ""} · ` : "";
  let status: string, trouble: string | undefined;
  if (!t.on) status = `Off, switched off by ${t.offBy === "user" ? "you" : "the supervisor"}`;
  else if (state.paused) {
    status = `Paused: ${state.paused}`;
    trouble = /approval/.test(state.paused) ? "Ask the supervisor to change it." : "Switch it on to run it as it is now, or ask the supervisor to change it.";
  } else if (state.fails) {
    status = `Failing since ${clock(state.since ?? now)}`;
    const e = store.events.find((x) => x.n === store.seen[`${t.name}\rfailing`]?.event && isOpen(x));
    const supervisor = state.fails < TOLD ? "It tries again; after three failures the supervisor is told."
      : state.told ? "The supervisor has not repaired it."
        : e?.status === "working" ? `The supervisor is having it looked into (${e.assignment}).`
          : e?.sent !== undefined ? "The supervisor has been told and can repair it." : "The supervisor will be told.";
    trouble = `${wrong(state.error ?? "")} ${supervisor} If it needs a sign-in or a program, set that up on this computer; or ask the supervisor to change or remove the trigger.`;
  } else {
    const last = Math.max(state.ran ?? 0, state.checked ?? 0);
    status = last ? `Checked ${ago(last, now)} · ${open ? `${open} open` : "nothing open"}` : "Not checked yet";
  }
  if (t.on && state.bad) status += ` · ${many(state.bad, "line")} could not be read`;
  if (t.on && state.full) status += ` · ${RULES.events} events open; new ones wait`;
  return {
    name: t.name, what: t.watches || t.name, status, bad: failing(t, store) || (t.on && !!state.fails),
    how: `${to}every ${t.every} min · ${t.urgent.length ? `urgent: ${t.urgent.join(", ")}` : "nothing is urgent"} · added by ${by}`,
    on: t.on && !state.paused, check: t.on && !state.paused && !off,
    command: t.command, ...(t.do ? { do: t.do } : {}), ...(t.alert ? { rule: ruleLine(t.alert, state.window) } : {}),
    ...(trouble ? { trouble } : {}), ...(state.fails && state.error ? { error: state.error } : {}),
  };
}

/** `answered` is a link to the reply, or why there is none. A bracket at its end stays if it closes one in the link. */
function replyLink(e: Event): { reply?: string } {
  let url = e.status === "done" ? /https?:\/\/[^\s<>"]+/i.exec(e.answered ?? "")?.[0] : undefined;
  const more = (open: string, close: string) => url!.split(close).length > url!.split(open).length;
  while (url && (/[.,;:!?']$/.test(url) || (url.endsWith(")") && more("(", ")")) || (url.endsWith("]") && more("[", "]")))) url = url.slice(0, -1);
  return url ? { reply: url } : {};
}

/** Rounded up, so that "in 0" is never said. */
const span = (ms: number) => (ms <= 120 * 60_000 ? `${Math.ceil(ms / 60_000)} min` : `${Math.ceil(ms / 3_600_000)} h`);

type Row = { state: string; tone: "warning" | "success" | "muted" | "info" };
type Looked = { triggers: readonly Trigger[]; settings: Settings | undefined; store: Store; stopped: boolean; held?: boolean; halted?: (name: string) => boolean; board?: Board; now: number };

/** Whom an event that waits to be told goes to, as far as is known without asking a chat; undefined: the supervisor. */
function recipient(e: Event, c: Looked, urgent: boolean): string | undefined {
  if (e.own || e.tell?.to === "supervisor") return;
  let name = e.tell?.to ?? e.holder;
  if (!name) {
    const to = c.triggers.find((t) => t.name === e.trigger)?.to;
    if ((e.sent !== undefined && e.status !== "new") || !to || !c.board || goesToSupervisor(c.board, to)) return;
    name = receiverOf(c.board, to).name;
  }
  // What a receiver cannot take goes to the supervisor, but for what it holds and may wait with.
  return name && c.halted?.(name) && (urgent || e.holder !== name) ? undefined : name;
}

/**
 * What can be said of an event that waits to be told, also if a queue that nobody here looks at is paused: no "soon", and a time
 * only as the earliest.
 */
function waiting(e: Event, c: Looked): string {
  const { settings, store, now } = c, urgent = isUrgent(c.triggers, e), name = recipient(e, c, urgent);
  if (settings?.off) return "waits: checking is off";
  if (c.held) return "waits: the team waits for Continue";
  if (!name && c.stopped) return "waits: you stopped the supervisor";
  const chat = name ? c.board!.local().seats?.[name] : undefined;
  if (chat && chatDue(c.board!, name!, chat) && waitsForChat(urgent, e.tell?.since ?? now, now)) return `waits for ${name}'s chat to be ready; goes to the supervisor if that takes too long`;
  const cap = (settings?.limit ?? 24) + (urgent ? RULES.urgentExtra : 0);
  const freed = (sends: readonly number[]) => {
    const used = sends.filter((at) => now - at < RULES.day);
    return used.length >= cap ? used[used.length - cap] + RULES.day : 0;
  };
  // A receiver's event may go to the supervisor after all, so a used-up day counts only if it stops both.
  const full = name ? Math.min(freed(store.sendsTo?.[name] ?? []), freed(store.sends)) : freed(store.sends);
  const from = dueFrom(e);
  if (full) return `waits: today's messages are used up, none for another ${span(Math.max(full, from) - now)}`;
  return from > now ? `not sent again for ${span(from - now)}` : "waits to be sent";
}

function stateLine(e: Event, c: Looked): Row {
  const { now } = c;
  if (e.member) return requestState(e);
  if (e.status === "working") return { state: `Being worked on · ${e.assignment}`, tone: "info" };
  if (e.status === "done") return { state: e.ended === "handled" && e.by ? `Done · dealt with by ${e.by}: ${e.note}` : `Done · checked live: ${e.live}${e.reporter ? ` · ${e.answered ? `answered: ${e.answered}` : "not answered"}` : ""}`, tone: "success" };
  if (e.status === "dropped") return { state: e.why === BY_USER ? BY_USER : `Dropped: ${e.why}`, tone: "muted" };
  if (!e.holder && e.status !== "passed") return { state: `New · ${waiting(e, c)}`, tone: "warning" };
  const base: Row = e.holder ? { state: `Has it · told ${ago(e.sent ?? e.at, now)}`, tone: "info" } : { state: `Passed on ${ago(e.sent ?? e.at, now)}`, tone: "muted" };
  if (!e.tell) return base;
  if (c.stopped && !recipient(e, c, isUrgent(c.triggers, e))) return { state: "Open · waits: you stopped the supervisor", tone: "warning" };
  // An urgent one that waits to be told again says so.
  if (!isUrgent(c.triggers, e)) return base;
  const why = waiting(e, c);
  return { state: `${base.state} · ${why}`, tone: why.startsWith("waits:") ? "warning" : base.tone };
}

const warned = (row: ReturnType<typeof stateLine>, stale: string | undefined) => (stale ? { state: `${row.state} · ${stale}`, tone: "warning" as const } : row);

/** `all`: also done and dropped ones. `shown`: how many rows. `stopped`: the user stopped the supervisor. */
export function eventsPage(root: string, { all, shown, stopped, held, halted, seatOf, board }: { all: boolean; shown: number; stopped: boolean; /** The team waits for Continue. */ held?: boolean; /** Whether the user stopped this member. */ halted?: (name: string) => boolean; /** Who has an assignment. */ seatOf?: (id: string) => string | undefined; /** To say who gets a trigger's events. */ board?: Board }, now = Date.now()): EventsPage {
  const empty: EventsPage = { on: true, gather: 10, limit: 24, rows: [], more: 0, triggers: [] };
  let read: ReturnType<typeof stored>;
  try { read = stored(root); } catch (e) { return { ...empty, problem: (e as Error).message }; }
  const { settings, store } = read, triggers = settings?.triggers ?? [];
  const list = store.events.filter((e) => all || isOpen(e)).reverse();
  const rows = list.slice(0, shown).map((e) => {
    const has = e.status === "working" && e.assignment && !e.finishedAt ? seatOf?.(e.assignment) : e.holder && isOpen(e) ? e.holder : undefined;
    return {
      n: e.n, title: e.member ? `${e.member} asks: ${e.title}` : e.title, open: isOpen(e), ...(e.link ? { link: e.link } : {}), ...replyLink(e),
      ...(e.member ? { quote: quoted(e) } : {}),
      ...(has ? { member: has } : {}),
      meta: [`E-${e.n}`, e.member ? e.request!.size : e.trigger, (e.member ? e.request!.urgent : isUrgent(triggers, e)) ? "urgent" : undefined, ago(e.at, now)].filter(Boolean).join(" · "),
      marks: [...(e.gone ? ["gone"] : []), ...(e.times > 1 ? [`told ${e.times} times`] : [])],
      ...warned(stateLine(e, { triggers, settings, store, stopped, held, halted, board, now }), mayStillRead(store, e)),
    };
  });
  const gap = store.gap && now - store.gap.to < RULES.day ? store.gap : undefined;
  const when = (at: number) => (gap && gap.to - gap.from >= RULES.day ? `${new Date(at).toDateString().slice(4, 10)} ${clock(at)}` : clock(at));
  return {
    on: !settings?.off, gather: settings?.gather ?? 10, limit: settings?.limit ?? 24,
    ...(gap ? { gap: `Not checked from ${when(gap.from)} to ${when(gap.to)}. Paseo may have been closed, or the computer asleep.` } : {}),
    rows, more: list.length - rows.length, triggers: triggers.map((t) => card(t, store, !!settings?.off, now, board)),
  };
}

/** What the user does on the page, but "Check now". */
export function actOnEvents(root: string, a: Exclude<z.infer<typeof eventAction>, { do: "check" }>) {
  if (a.do === "drop") dropEvents(root, [a.n], BY_USER);
  else if (a.do === "switch") switchTrigger(root, a.name, a.on, "user");
  else if (a.do === "remove") removeTrigger(root, a.name, "user");
  else if (a.do === "checking") setChecking(root, a.on);
  else setNumbers(root, a.numbers);
}
