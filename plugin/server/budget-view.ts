// The words the screens show for a budget.
import { budgetState, budgetStops, furthest, limitText, nextStart, ofText, readBudget, timesFull, type BudgetState, type Unit } from "./budget.ts";
import type { Board } from "./core/board.ts";
import { readSettings, readStore } from "./event-store.ts";
import { isUrgent } from "./events.ts";
import { header } from "./instructions.ts";
import { isInactive } from "./staff.ts";
import { shownName, type Roster, type RosterBudget, type SettingsBudget } from "../shared/team.ts";
import { stamp } from "../shared/format.ts";
import { blockedBy, pendingOf, waitingFor } from "./waiting.ts";

export const UNREADABLE = "The budget could not be read, so it stops nothing. Set it again in Team settings.";

const PROVIDER_NAMES: Record<string, string> = { claude: "Claude", pi: "Pi", copilot: "Copilot", codex: "Codex", opencode: "OpenCode" };
/** Whose work the figures hold, by unit (see `usedSince`). */
const COUNTED: Record<"aiu" | "usd", readonly string[]> = { aiu: ["copilot"], usd: ["pi", "claude"] };
const UNIT_WORDS = { aiu: "AIU", usd: "dollars" };

const providerOfModel = (model?: string) => model?.split("/")[0] || "copilot";
const counts = (unit: "aiu" | "usd", model?: string) => COUNTED[unit].includes(providerOfModel(model));
const staffed = (board: Board) => [{ name: "supervisor", model: board.config().models?.supervisor }, ...board.members().filter((s) => !isInactive(s))];

/** "Not counted in AIU: reviewer (Claude).", or that no one is counted at all. */
export function notCounted(board: Board, unit: "aiu" | "usd"): string | undefined {
  const members = staffed(board);
  const out = members.filter((m) => !counts(unit, m.model));
  if (!out.length) return;
  if (out.length === members.length) return `No member is counted in ${UNIT_WORDS[unit]}, so this limit is never reached.`;
  return `Not counted in ${UNIT_WORDS[unit]}: ${out.map((m) => `${shownName(m.name, board.members())} (${PROVIDER_NAMES[providerOfModel(m.model)] ?? providerOfModel(m.model)})`).join(", ")}.`;
}

/** The units that no member is counted in, and no model the supervisor may still give one. */
function unused(board: Board): ("aiu" | "usd")[] {
  const models = [...staffed(board).map((m) => m.model), ...((board.config() as { limits?: { models?: string[] } }).limits?.models ?? [])];
  return (["aiu", "usd"] as const).filter((unit) => !models.some((m) => counts(unit, m)));
}

/** Why the figures leave some members out: only for the limits that are set. */
const gaps = (board: Board, units: Unit[]) => units.flatMap((u) => (u === "hours" ? [] : [notCounted(board, u) ?? []].flat()));

/** From when the figures count. "Another X" moves one unit alone, so they are named where they differ. */
function counted(s: BudgetState): string {
  if (s.figures.every((f) => f.from === s.figures[0]!.from)) return stamp(s.figures[0]!.from);
  return s.figures.map((f) => `${stamp(f.from)} (${f.unit === "hours" ? "hours" : UNIT_WORDS[f.unit]})`).join(", ");
}

export function settingsBudget(board: Board, root: string): SettingsBudget {
  const b = readBudget(root), state = budgetState(root);
  const file = b && b !== "unreadable" ? b : undefined;
  return {
    ...file?.limits, weekly: !!file?.weekly,
    ...(state ? { since: `Counted since ${counted(state)}.` } : {}),
    ...(state && nextStart(state) ? { next: `Next start: ${stamp(nextStart(state)!)}.` } : {}),
    notes: { aiu: notCounted(board, "aiu"), usd: notCounted(board, "usd") },
    unused: unused(board),
    ...(b === "unreadable" ? { unreadable: UNREADABLE } : {}),
  };
}

/** The assignments that only wait for a start: their dependencies are done, so there is no message yet and only the budget holds them. */
const readyRows = (board: Board) => new Set(Object.entries(waitingFor(board)).filter(([, w]) => !w.stopped && !w.starting && !pendingOf(board, w.after, w.chat).length && !blockedBy(board, w.after, w.chat).length).map(([id]) => id));

const names = (text: string, id: string) => text.includes(header(id, 0).slice(0, -3));

/** A report to the supervisor, whatever stands before it in the message. */
const reports = (text: string, id: string) => new RegExp(`\\[assignment: ${id} r\\d+\\] \\[[^\\]\\n]* → supervisor\\] status:`).test(text);

type Held = readonly { seat: string; text: string }[];

/** The members whose work the budget holds. `held`: the messages that wait for it, each with whom it is for. */
function budgetHeld(board: Board, held: Held): Set<string> {
  const ready = readyRows(board);
  return new Set(board.open().filter((r) => ready.has(r.id) || held.some((h) => h.seat === r.seat && names(h.text, r.id))).map((r) => r.seat));
}

/** What waits because the team is stopped: `waiting`, the assignments whose work has still to start and how many events; `reports`, what was reported and the supervisor has not got. */
export function waitingLines(board: Board, root: string, held: Held): { waiting: string[]; reports: string[] } {
  const ready = readyRows(board), rows = board.open();
  const line = (r: (typeof rows)[number]) => `${r.id} ${r.summary} · ${shownName(r.seat, board.members())}`;
  const lines = rows.filter((r) => ready.has(r.id) || held.some((h) => h.seat === r.seat && names(h.text, r.id))).map(line);
  const unread = rows.filter((r) => held.some((h) => h.seat === "supervisor" && reports(h.text, r.id))).map(line);
  let events = 0, urgent = 0;
  try {
    const triggers = readSettings(root)?.triggers ?? [];
    const kept = readStore(root).events.filter((e) => e.status === "new" && !e.member && e.sent === undefined);
    events = kept.length;
    urgent = kept.filter((e) => isUrgent(triggers, e)).length;
  } catch (e) { console.error("[capsule] the events that wait could not be counted:", e); }
  if (events) lines.push(`${events} alert${events === 1 ? "" : "s"}${urgent ? `, ${urgent} urgent` : ""}`);
  return { waiting: lines, reports: unread };
}

const another = (s: BudgetState) => `Another ${limitText(s.stopped!.unit, s.stopped!.limit)}`;

/** Puts the budget on the roster: its card, and on each member whose work or check it holds. `held`: the messages that wait for it. */
export function addBudget(roster: Roster, board: Board, root: string, held: Held) {
  roster.budget = rosterBudget(board, root, roster.members.filter((m) => m.status === "working").length, held);
  if (!budgetStops(root)) return;
  const waits = budgetHeld(board, held), reported = new Set(board.open().filter((r) => r.status === "reported").map((r) => r.seat));
  for (const m of roster.members) {
    if (waits.has(m.name)) m.budgetWaits = true;
    if (reported.has(m.name)) m.checkWaits = true;
  }
}

/** `finishing`: members still in a turn. `held`: the messages that wait for the budget. */
export function rosterBudget(board: Board, root: string, finishing: number, held: Held): RosterBudget | undefined {
  if (readBudget(root) === "unreadable") return { warning: UNREADABLE };
  const s = budgetState(root);
  if (!s) return;
  const f = furthest(s), over = !!s.stopped;
  const bar = { text: `${ofText(f)}${over ? " · stopped" : ""}`, share: f.used / f.limit };
  const name = f.unit === "usd" ? "Dollar" : f.unit === "aiu" ? "AIU" : "Hours";
  const about = [
    `Counted from ${counted(s)}. ${s.figures.map(ofText).join(", ")}.${s.figures.length > 1 ? " The first limit reached counts." : ""}`,
    "Running turns finish and are counted at their end, so expect to go over.",
    "While stopped, reviews and checks wait too, alerts are kept, urgent ones notify you, and you can still talk to the supervisor.",
    ...(s.budget.limits.usd ? ["Dollars are an estimate at list price, not your bill."] : []),
    ...(s.budget.limits.aiu || s.budget.limits.hours ? ["At 80 % the supervisor is told to finish."] : []),
    ...gaps(board, s.figures.map((x) => x.unit)),
  ];
  if (s.stopped) {
    const left = !!s.budget.stop?.left;
    const running = finishing ? ` ${finishing} member${finishing === 1 ? " is" : "s are"} still finishing ${finishing === 1 ? "its" : "their"} turn.` : "";
    const why = !left ? (running ? "" : "The team has stopped. ") : s.stopped.manual ? "You stopped the team at this budget. " : "You left the team stopped. ";
    const next = left ? nextStart(s) : undefined;
    const card = {
      title: `${name} budget used up: ${ofText(s.stopped)}`,
      lines: [`${why}Nothing new starts.${running}`, ...(next ? [`The budget stops holding work back at its next start: ${stamp(next)}.`] : [])],
      ...waitingLines(board, root, held),
      buttons: [{ label: another(s), action: "another" as const, unit: s.stopped.unit }, { label: "Change budget", action: "change" as const }, ...(left ? [] : [{ label: "Leave it stopped", action: "leave" as const }])],
    };
    return { bar, about, ...(left ? { stopped: card } : { card }) };
  }
  if (s.asks) {
    const next = (timesFull(s.asks) + 1) * s.asks.limit;
    return { bar, about, card: {
      title: `Dollar budget used up: ${ofText(s.asks)}`,
      lines: ["An estimate at list price, not your bill. The team goes on."], waiting: [],
      buttons: [{ label: `Go on, ask again at ${limitText("usd", next)}`, action: "goOn" }, { label: "Change budget", action: "change" }, { label: "Stop the team", action: "stop" }],
    } };
  }
  return { bar, about };
}
