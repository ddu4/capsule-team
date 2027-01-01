// Changes to who is on the team: the one entry for the staff tool and for screens. Stored in team.toml with optional keys, so nothing is converted.
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { aboutText, isWaiting, KINDS, SEAT_NAME, type Kind, type StaffCard } from "../shared/team.ts";
import { askedFor, type Models, type Said } from "./asked.ts";
import type { Compactor } from "./compaction.ts";
import type { Board, SeatConfig } from "./core/board.ts";
import { endCopies } from "./copies.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { gateState } from "./gates.ts";
import { overlap } from "./overlap.ts";
import { forgetMember } from "./permissions.ts";
import { answered, keeping, staffing } from "./queue.ts";
import { checkGiven, planGive } from "./skill-edit.ts";
import { skillsOf } from "./skills.ts";
import { withValue, type Where } from "./skill-toml.ts";
import { agentOf, identityOf, openTeam, prefixes, seatBlock } from "./team.ts";

export const MEMBERS = 4;
export type StaffChange = {
  action: "add" | "deactivate" | "activate" | "change";
  /** May be left out when a kind gives the name. */
  member?: string; reason: string; kind?: Kind;
  folders?: readonly string[]; subject?: string; model?: string; about?: string; skills?: readonly string[];
  /** Work that someone outside the team wants (server/requests.ts). */ brings_work?: boolean;
};
type Named = StaffChange & { member: string };
/**
 * The user's own change is bound by no limit. The supervisor goes beyond one only on their yes: their own words that ask for it (`quote`, see asked.ts),
 * the button on the Team screen (`allowed`), or else the code that stands for this very change.
 */
export type By = { who: "user"; /** Asked right before anything is written: false means what it was for has changed. */ still?: () => boolean } | { who: "allowed" } | { who: "supervisor"; said: () => Promise<Said[]>; quote?: string; listed?: () => Promise<Models | undefined> };
/** `line` is what the user is told. `asked`: nothing changed, and the user has to allow it. */
export type Staffed = { member: string; text: string; line?: string; asked?: string };
/** A change that waits for the user's button. `was`: the member as the change was worked out, `key` also names its code. */
type Waiting = { given: string; change: Named; key: string; /** Keys of the proposals this one took the place of. */ older?: string[]; was: string; /** provider/id the member would run on. */ model?: string; at: string };

/** The kind a new member starts from, if any. */
const kindOf = (c: StaffChange) => (c.action === "add" ? c.kind : undefined);
/** The kind's name, numbered if a member has it. */
function freeName(board: Board, kind: Kind) {
  const taken = new Set([...board.members().map((s) => s.name), ...Object.keys(board.copies()), ...(staffState(board).card ?? []).map((w) => w.change.member)]);
  let name: string = kind;
  for (let n = 2; taken.has(name); n++) name = `${kind}-${n}`;
  return name;
}

type Log = { at: string; by: "supervisor" | "user"; action: string; member: string; reason: string; line: string; /** Of an added member. */ kind?: string };
type State = {
  log?: Log[];
  /** What was asked of the user, with the messages they had written by then. */
  asks?: Record<string, string[]>;
  /** What waits for the user's one answer. */
  card?: Waiting[];
  /** By member: when the user last said no to a change of it. */
  denied?: Record<string, number>;
  /** What they said no to with Deny: it is not put up again before they have written. */
  saidNo?: { action: StaffChange["action"]; member: string; kind?: Kind; model?: string; at: number }[];
  /** The last model seen on each member's agent: only a change from it is the user's. */
  seen?: Record<string, string>;
  /** A model that waits for the member's turn to end. */
  apply?: Record<string, string>;
  /** Waiting models that Paseo did not take and that were said so. */
  refused?: Record<string, string>;
  /** Said once, with the member's next message. */
  tell?: Record<string, string[]>;
};
const file = (board: Board) => join(board.team, "run", "staff.json");
export const staffState = (board: Board) => readJson<State>(file(board), {});
/** The changes of members, newest first. */
export const staffLog = (board: Board) => [...(staffState(board).log ?? [])].reverse();
function edit(board: Board, change: (s: State) => void) {
  const state = staffState(board);
  change(state);
  mkdirSync(dirname(file(board)), { recursive: true });
  writeTextAtomic(file(board), JSON.stringify(state, null, 1));
}

export const isInactive = (s: SeatConfig) => s.staffing === "dormant";
/** Why the member gets no new work, or "". */
export const offDuty = (s: SeatConfig) => (isInactive(s) ? "inactive" : s.deactivating ? "deactivating" : "");

type Limits = { members?: number; models?: string[] };
const toml = (board: Board) => join(board.team, "team.toml");
const supervisorModel = (board: Board) => board.config().models?.supervisor as string | undefined;
export function limitsOf(board: Board): { members: number; models: string[] } {
  const saved = (board.config() as { limits?: Limits }).limits;
  // A team from before limits keeps the models it uses.
  const used = [supervisorModel(board), ...board.members().map((s) => s.model)].filter((m): m is string => !!m);
  return { members: saved?.members ?? MEMBERS, models: saved?.models ?? [...new Set(used)] };
}
export const fullModel = (board: Board, model: string) => (model.includes("/") ? model : `${supervisorModel(board)?.split("/")[0] ?? "copilot"}/${model}`);

/** Open work a member still has: its own assignments, and reviews or checks that wait for it. It keeps a deactivating member deactivating. */
export function busy(board: Board, name: string): string[] {
  const gates = gateState(board).gates;
  return board.open().filter((r) => {
    const g = gates[r.id];
    // One that has not started is nobody's work yet.
    if (isWaiting(r.status)) return false;
    // A passed review still counts while the work is open: a follow-up asks the same member again.
    return (r.seat === name && r.type !== "fyi") || (!!g && !g.skipped && (g.review === name || g.check === name));
  }).map((r) => r.id);
}

const same = (a: string | undefined, b: string) => !!a && a.trim().toLowerCase() === b.trim().toLowerCase();

/** `hears`: the change is about outside work, which no words of the user in a chat allow. `mustName`: the model they have to name. */
type Plan = { text: string; over: string[]; what: string; note?: string; model?: string; give?: { add: string[]; drop: string[] }; hears?: boolean; uses?: { model: string; mustName: boolean } };

/** What Paseo could not do yet: give a working member its model. Or what a member that is to be inactive still waits for. */
type Pending = { later?: boolean; waits?: string[]; /** The model that still waits to be applied. */ waiting?: string; /** The model the member's chat runs on. */ runs?: string; /** Default the supervisor. */ by?: By["who"]; /** Members that wait for the user's yes, counted as here. */ ahead?: number };

const plain = (folders: readonly string[]) => folders.filter((f) => !f.startsWith("!"));
/** A subject, or a folder entry that is not an exclusion. Blanks, as a team.toml may hold them, are neither. */
const answersFor = (folders: readonly string[] | undefined, subject: string | undefined) => !!subject?.trim() || plain(folders?.map((f) => f.trim()) ?? []).some((f) => f);

/** Checks a change against the team as it is now, and works out the new team.toml. Writes nothing. */
function plan(board: Board, c: Named, pending: Pending = {}): Plan {
  const name = c.member, seats = board.members(), seat = seats.find((s) => s.name === name);
  if (!seat && board.copies()[name]) throw new Error(`${name} is a clone, which staffing does not change: close its assignment to end it.`);
  const limits = limitsOf(board), active = seats.filter((s) => !isInactive(s)).length + (pending.ahead ?? 0);
  const over: string[] = [];
  let hearing = false;
  const full = (more: string) => { if (active >= limits.members) over.push(`${more} would make ${active + 1} active members, and the user allows ${limits.members}`); };
  const allowed = (model: string) => { if (limits.models.length && !limits.models.includes(model)) over.push(`the model ${model} is not one the user allows (${limits.models.join(", ")})`); };
  let text = readFileSync(toml(board), "utf8");
  const set = (who: Where, key: string, value: Parameters<typeof withValue>[3]) => { text = withValue(text, who, key, value); };

  // Who is heard from outside is for the user to say.
  const hears = (on = true) => { hearing = true; over.push(on ? `letting ${name} bring in work from outside is for the user to allow` : `stopping ${name} from bringing in work is for the user to allow`); };

  if (c.action === "add") {
    if (!SEAT_NAME.test(name) || name === "supervisor") throw new Error("A member's name is small letters, digits and hyphens, and not 'supervisor'.");
    if (seat) throw new Error(`There is a member ${name} already${isInactive(seat) ? ": activate it" : ""}.`);
    if (!c.model) throw new Error(`Name its model. The user allows: ${limits.models.join(", ") || "any"}.`);
    if (!answersFor(c.folders, aboutText(c.subject ?? ""))) throw new Error("Say what it answers for: folders, a subject, or both.");
  } else {
    if (!seat) throw new Error(`There is no member '${name}'. Members: ${seats.map((s) => s.name).join(", ") || "none"}.`);
  }
  if ((c.action === "add" ? c.kind : seat?.kind) === "product" && c.folders?.some((f) => f.trim())) throw new Error(`${name} is a product member and owns no product folders: give it a subject, not folders. Its notes go in .team/product/.`);
  if (c.action === "deactivate") {
    if (offDuty(seat!)) throw new Error(`${name} is ${offDuty(seat!)} already.`);
    const open = busy(board, name), waits = pending.waits ?? [];
    if (waits.length) set({ seat: name }, "deactivating", true);
    else set({ seat: name }, "staffing", "dormant");
    const until = waits.length ? `is inactive once ${waits.join(" and ")}` : "";
    return { text, over, what: `deactivated ${name}${until && `, which ${until}`}`, note: open.length ? `You are deactivating: finish ${open.join(", ")}. You get nothing new.` : undefined };
  }
  if (c.action === "activate") {
    if (!offDuty(seat!)) throw new Error(`${name} is active already.`);
    if (isInactive(seat!)) { full(`Activating ${name}`); if (seat!.model) allowed(seat!.model); }
    set({ seat: name }, "deactivating", undefined);
    set({ seat: name }, "staffing", "lazy");
    const uses = seat!.model ? { model: seat!.model, mustName: isInactive(seat!) && !!limits.models.length && !limits.models.includes(seat!.model) } : undefined;
    return { text, over, uses, what: `activated ${name}`, note: "You are active again." };
  }

  if (c.action === "change" && offDuty(seat!) === "deactivating") throw new Error(`${name} is deactivating; activate it first.`);
  const folders = c.folders?.map((f) => f.trim()).filter(Boolean), subject = c.subject === undefined ? undefined : aboutText(c.subject);
  const moved: string[] = [];
  for (const other of seats.filter((s) => s.name !== name)) {
    // For an inactive member's part, exclusions do not count as giving a path up.
    const theirs = other.owns ?? [];
    const shared = folders && (isInactive(other) ? overlap(plain(folders), plain(theirs)) : overlap(folders, theirs)), taken = !!subject && same(other.subject, subject);
    if (!shared && !taken) continue;
    if (!isInactive(other)) throw new Error(`${other.name} answers for ${shared ?? other.subject} already. Change ${other.name} first.`);
    // An inactive member's part goes to who takes it over.
    if (shared) {
      // Plain entries taken whole only: who owns what around an exclusion is not worked out.
      if ([...theirs, ...folders!].some((f) => f.startsWith("!"))) throw new Error(`${shared} is in the folders of the inactive ${other.name}, and with an exclusion ("!") it is not taken over by itself. Change ${other.name}'s folders first.`);
      const gone = theirs.filter((o) => overlap([o], folders!));
      const partly = gone.find((o) => !folders!.includes(o));
      if (partly) throw new Error(`Only part of ${partly}, which the inactive ${other.name} has, would be taken over. Change ${other.name}'s folders first, or take the entry whole, as written.`);
      set({ seat: other.name }, "owns", theirs.filter((o) => !gone.includes(o)));
    }
    if (taken) set({ seat: other.name }, "subject", undefined);
    moved.push(`${shared ? shared : other.subject} taken over from ${other.name}`);
  }
  const model = c.model === undefined ? undefined : fullModel(board, c.model.trim());
  // A model written into team.toml by hand is not yet the one the chat runs on.
  const differs = !!model && (model !== seat?.model || (!!pending.runs && model !== pending.runs));
  if (differs) allowed(model!);
  const kind = kindOf(c);
  const about = c.about !== undefined ? aboutText(c.about) : kind && KINDS[kind];
  const give = c.skills && (() => {
    const has = seat ? skillsOf(board, "seat", name) : [], want = [...new Set(c.skills.map((s) => s.trim()).filter(Boolean))];
    const add = want.filter((s) => !has.includes(s));
    add.forEach((s) => checkGiven(board, s));
    return { add, drop: has.filter((s) => !want.includes(s)) };
  })();

  if (c.action === "add") {
    full(`Adding ${name}`);
    const prefix = prefixes([name], seats.map((s) => s.prefix ?? ""))[0];
    text = `${text.replace(/\n*$/, "")}\n\n${seatBlock({ name, owns: folders ?? [], model: model!, about, subject, kind }, prefix).join("\n")}`;
    if (c.brings_work) { set({ seat: name }, "brings_work", true); hears(); }
    return { text, over, give, hears: hearing, uses: { model: model!, mustName: true }, what: `added ${name} on ${model}, for ${[...(folders ?? []), subject].filter(Boolean).join(", ")}${moved.length ? ` (${moved.join("; ")})` : ""}${c.brings_work ? ", which may bring in work" : ""}` };
  }

  const changed: string[] = [];
  if (folders && folders.join() !== (seat!.owns ?? []).join()) {
    const open = board.open().filter((r) => r.seat === name && r.status === "open" && r.type !== "fyi").map((r) => r.id);
    const lost = (seat!.owns ?? []).filter((o) => !folders.includes(o));
    if (lost.length && open.length) throw new Error(`${name} is working on ${open.join(", ")}: take folders from it after its report.`);
    set({ seat: name }, "owns", folders);
    changed.push(`folders: ${folders.join(", ") || "none"}`);
  }
  if (subject !== undefined && subject !== (seat!.subject ?? "")) { set({ seat: name }, "subject", subject || undefined); changed.push(`subject: ${subject || "none"}`); }
  // Only folders or a subject have been written to `changed` by now.
  if (changed.length && !isInactive(seat!) && !answersFor(folders ?? seat!.owns, subject ?? seat!.subject)) throw new Error(`${name} would answer for nothing. Give it folders or a subject, or deactivate it.`);
  // The same model again while it still waits to be applied: tried again.
  const newModel = differs || (!!model && model === pending.waiting);
  if (newModel) { set({ seat: name }, "model", model); changed.push(`model: ${model}`); }
  if (about !== undefined && about !== (seat!.about ?? "")) { set({ seat: name }, "about", about || undefined); changed.push(`line: ${about || "none"}`); }
  if (c.brings_work !== undefined && c.brings_work !== (seat!.brings_work === true)) {
    set({ seat: name }, "brings_work", c.brings_work || undefined);
    changed.push(c.brings_work ? "may bring in work from outside" : "may no longer bring in work");
    hears(c.brings_work);
  }
  if (give && (give.add.length || give.drop.length)) changed.push(`skills: ${[...give.add.map((s) => `+${s}`), ...give.drop.map((s) => `-${s}`)].join(" ")}`);
  if (!changed.length) throw new Error(`Nothing to change for ${name}.`);
  return { text, over, give, hears: hearing, uses: differs ? { model: model!, mustName: true } : undefined, model: newModel ? model : undefined, what: `changed ${name} (${[...changed, ...moved].join("; ")})${pending.later ? ", with the new model waiting for the end of its turn" : ""}`, note: `${pending.by === "user" ? "The user" : "Your supervisor"} changed this for you: ${changed.join("; ")}.` };
}

/** Members that wait on the card to join or come back, without `name`. */
const joining = (board: Board, name?: string) => (staffState(board).card ?? []).filter((w) => w.change.member !== name && (w.change.action === "add" || (w.change.action === "activate" && board.seats().some((s) => s.name === w.change.member && isInactive(s)))));
const memberAs = (board: Board, name: string) => print(JSON.stringify(board.seats().find((s) => s.name === name) ?? null));
const codes = (message: string): string[] => (/^allow\s+[0-9a-f]{4}(\s*(,|;|&|\+|\band\b)?\s*(allow\s+)?[0-9a-f]{4})*$/.test(flat(message)) ? flat(message).match(/\b[0-9a-f]{4}\b/g)! : []);
const requestOf = (board: Board, card: readonly Waiting[]) => print(JSON.stringify([card.map((w) => w.key), board.seats().filter((s) => !isInactive(s)).length]));

/** What waits for the user's button, as the Team screen shows it. */
export function staffCard(board: Board): StaffCard | undefined {
  const card = staffState(board).card ?? [];
  if (!card.length) return undefined;
  const limits = limitsOf(board);
  const unallowed = limits.models.length ? [...new Set(card.flatMap(({ model, change }) => { const m = model ?? change.model; return m && !limits.models.includes(m) ? [m] : []; }))] : [];
  // "claude/claude-sonnet-5-6" and "copilot/claude-sonnet-5.6" are one model through two providers.
  const plain = (m: string) => m.slice(m.indexOf("/") + 1).toLowerCase().replace(/[^a-z0-9]+/g, "-"), via = (m: string) => m.split("/")[0];
  const used = [...limits.models, ...board.seats().flatMap((s) => (s.model && !isInactive(s) ? [s.model] : [])), ...[board.config().models?.supervisor].flatMap((m) => (typeof m === "string" ? [m] : []))];
  return {
    request: requestOf(board, card), at: card[0].at, members: board.seats().filter((s) => !isInactive(s)).length + joining(board).length, allowed: limits.members,
    unallowed, otherProvider: unallowed.filter((m) => used.some((u) => via(u) !== via(m) && plain(u) === plain(m))),
    // A card may name the model in the change only.
    items: card.map(({ change: c, model = c.model }) => ({
      action: c.action, member: c.member, model, brings: c.brings_work, reason: c.reason,
      details: Object.entries(details(c)).flatMap(([k, v]) => (v === undefined || k === "model" || k === "may bring in work" ? [] : [`${k}: ${v}`])),
    })),
  };
}

function details(c: StaffChange) {
  const list = (l?: readonly string[]) => l && (l.join(", ") || "none");
  return { kind: c.kind, folders: list(c.folders), subject: c.subject, model: c.model, line: c.about, skills: list(c.skills), "may bring in work": c.brings_work === undefined ? undefined : c.brings_work ? "yes" : "no" };
}

/** Two waiting changes must not give the same part to two members: the second would fail only when it is allowed. */
function apart(board: Board, c: Named) {
  for (const { change: o } of staffState(board).card ?? []) {
    if (o.member === c.member) continue;
    const shared = c.folders && o.folders && overlap(plain(c.folders), plain(o.folders));
    if (shared || (c.subject && same(o.subject, c.subject))) throw new Error(`${o.member}, which waits for the user, would answer for ${shared || c.subject} already.`);
  }
}

/** The user's one answer to the card. `told` is for the supervisor; `problem` is why not all of it was done. */
export function answerStaff(hand: Hand, board: Board, request: string, allow: boolean): Promise<{ told: string; problem?: string }> {
  return staffing(board.team, async () => {
    const card = staffState(board).card ?? [];
    if (!card.length) throw new Error("This was already answered.");
    if (requestOf(board, card) !== request) throw new Error("The card changed while you looked. Read it again.");
    const names = card.map((w) => `${w.change.action} ${w.change.member}`).join(", ");
    const drop = (items: readonly Waiting[]) => edit(board, (s) => {
      for (const w of items) for (const k of [w.key, ...(w.older ?? [])]) delete s.asks?.[k];
      s.card = (s.card ?? []).filter((w) => !items.some((i) => i.key === w.key));
      if (!s.card.length) delete s.card;
    });
    if (!allow) {
      drop(card);
      edit(board, (s) => {
        for (const w of card) (s.denied ??= {})[w.change.member] = Date.now();
        s.saidNo = [...(s.saidNo ?? []), ...card.map((w) => ({ action: w.change.action, member: w.change.member, kind: w.change.kind, model: w.model, at: Date.now() }))].slice(-20);
      });
      return { told: `The user said no to: ${names}. Leave the team as it is, and do not ask for it again before they write to you.` };
    }
    const stale = card.flatMap((w) => {
      try {
        if (memberAs(board, w.change.member) !== w.was) return [{ w, why: `${w.change.member} was changed` }];
        plan(board, w.change);
        return [];
      } catch (e) { return [{ w, why: (e as Error).message }]; }
    });
    const waits = (items: readonly Waiting[]) => items.map((w) => `${w.change.action} ${w.change.member}`).join(", ");
    if (stale.length) {
      drop(stale.map((x) => x.w));
      const left = staffState(board).card ?? [];
      const problem = `The team changed since this was asked: ${stale.map((x) => x.why).join(" ")} Nothing was changed.${left.length ? ` Still waiting on the card: ${waits(left)}.` : ""}`;
      return { told: `${problem} Taken off the card: ${waits(stale.map((x) => x.w))}. Call staff again if it is still wanted.`, problem };
    }
    const lines: string[] = [];
    for (const [i, w] of card.entries()) {
      try { lines.push((await changeNow(hand, board, w.change, { who: "allowed" })).line!); }
      catch (e) {
        const why = (e as Error).message.replace(/,? so nothing changed\.?( Make the same call again\.)?/, ".");
        const problem = `Could not ${w.change.action} ${w.change.member}: ${why} ${i ? `Done: ${waits(card.slice(0, i))}.` : "Nothing was changed."} Still waiting on the card: ${waits(card.slice(i))}.`;
        return { told: [...lines, problem].join(" "), problem };
      }
    }
    return { told: `The user allowed it on the Team screen. ${lines.join(" ")} Go on.` };
  });
}

const print = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const flat = (s: string) => s.toLowerCase().replace(/[\s"'“”‘’`]+/g, " ").trim().replace(/[\s.!]+$/, "");

export type Hand = { paseo: PaseoApi; compactor: Compactor; reported?: Set<string> };

/** What a deactivating member still waits for. Empty when it can be inactive. */
async function waitsFor({ paseo, compactor }: Hand, board: Board, name: string): Promise<string[]> {
  const open = busy(board, name);
  const waits = open.length ? [`${open.join(", ")} is closed or handed over`] : [];
  const agentId = board.local().seats?.[name];
  if (!agentId) return waits;
  try {
    const agent = (await answered(paseo.agents.ref(agentId).refresh()))?.agent;
    if (!agent || agent.archivedAt) return waits;
    const root = identityOf(agent.metadata)?.root;
    if (root) compactor.recover(root);
    // Also at a turn's end: what Paseo shows as running may already be the next turn. The watch's look settles it.
    if (agent.status === "running" || agent.status === "initializing") waits.push("its turn is over");
    if (await compactor.unread(paseo, agentId)) waits.push("it has read what was already sent to it");
  } catch (e) {
    console.error(`[capsule] could not see what waits for ${name}:`, e);
    waits.push("Paseo shows that nothing waits for it");
  }
  return waits;
}

/** Agents whose model the tool is changing: not the user's pick, also before team.toml has it. */
const applying = new Set<string>();

/** `staff` changes a running chat's model only within its provider. Only the user's picker in Paseo moves a chat to another one (see `switched.ts`). */
function sameProvider(name: string, model: string | undefined, agent: PaseoAgent | undefined) {
  if (model && agent && !agent.archivedAt && model.split("/")[0] !== agent.provider) throw new Error(`${name} runs on ${agent.provider} and Capsule does not move a chat to ${model.split("/")[0]}. Pick a ${agent.provider} model, or deactivate it and add a new member for its part. The user can move the chat in Paseo's own picker.`);
}

export async function changeStaff(hand: Hand, board: Board, change: StaffChange, by: By): Promise<Staffed> {
  const done = await staffing(board.team, () => changeNow(hand, board, change, by));
  if (change.action !== "deactivate" || done.asked) return done;
  // Its copies end with it: once it is off duty no new one can start, and cancelling a gate takes the gates' lock, so not inside the team's queue.
  const ended = await endCopies({ ...hand, reported: hand.reported ?? new Set() }, board, done.member, `${done.member} was deactivated`);
  if (!ended.length) return done;
  const note = `Its clones were ended: ${ended.join(", ")} cancelled.`;
  if (by.who === "user") tellSeat(board, "supervisor", `The user deactivated ${done.member}. ${note}`);
  return { ...done, text: `${done.text} ${note}` };
}

/** The user's change on the Team screen: the same checks and record as the tool's, and the limits do not bind them. */
export const changeByUser = (hand: Hand, board: Board, change: Omit<StaffChange, "reason">, still?: () => boolean) => changeStaff(hand, board, { ...change, reason: "on the Team screen" }, { who: "user", still });

async function changeNow({ paseo, compactor }: Hand, board: Board, change: StaffChange, by: By): Promise<Staffed> {
  const kind = kindOf(change);
  // The same call again, also one that got its name from its kind, is the one that waits.
  const given = print(JSON.stringify({ ...change, member: change.member?.trim() || undefined, reason: undefined }));
  const waiting = () => (staffState(board).card ?? []).find((w) => w.given === given);
  const c: Named = { ...change, member: change.member?.trim() || waiting()?.change.member || (kind ? freeName(board, kind) : ""), reason: change.reason.trim().slice(0, 300),
    // Bringing in what customers want is its job. The supervisor's proposal always asks the user for that; only the user adds it switched off.
    ...(kind === "product" && (by.who === "supervisor" || change.brings_work === undefined) ? { brings_work: true } : {}) };
  if (!c.reason) throw new Error("Give the reason: the user reads it.");
  const agentNow = async () => {
    const id = board.local().seats?.[c.member];
    if (!id) return undefined;
    try { return (await answered(paseo.agents.ref(id).refresh()))?.agent ?? undefined; }
    catch (e) { throw new Error(`Paseo could not say how ${c.member} is (${(e as Error).message}), so nothing changed. Make the same call again.`); }
  };
  let agent = await agentNow();
  const pending: Pending = { waiting: staffState(board).apply?.[c.member], by: by.who };
  // Not during a compaction, which changes the model for a while.
  const see = () => {
    const model = agent && !agent.archivedAt && !compactor.active(agent.id) ? agent.model ?? agent.runtimeInfo?.model : undefined;
    pending.runs = model ? `${agent!.provider}/${model}` : undefined;
  };
  see();
  let p = plan(board, c, pending);
  sameProvider(c.member, p.model, agent);
  // What the user is asked to allow: the whole change, and what it goes beyond.
  const proposal = (over: string[]) => print(JSON.stringify([c.action, c.member, c.kind, c.folders, c.subject, c.model, c.about, c.skills, over, ...(c.brings_work === undefined ? [] : [c.brings_work])]));
  const asking = (ahead: number) => plan(board, c, { ...pending, ahead }).over;
  /** How the user's yes reads in the record. */
  let allowedBy = by.who === "allowed" ? " You allowed it on the Team screen." : "";
  const used: string[] = [];
  // The same again after their Deny: that action for that member, or a new member of that kind and model under another name.
  // Also where it is within the limits by now: a freed place is not the user writing again. Another change of the member there is not the same.
  const noes = by.who !== "supervisor" ? [] : (staffState(board).saidNo ?? []).filter((r) => r.action === c.action
    && (r.member === c.member ? c.action !== "change" || !!p.over.length || r.model === p.uses?.model : c.action === "add" && r.kind === c.kind && r.model === p.uses?.model)).map((r) => r.at);
  const refusedAgain = { member: c.member, text: `Nothing changed, and the user was not asked: they said no to this and have not written to you since. Do not call staff for it again, under this or another name, until they write. Go on without it, or tell them what cannot be done and end your turn.` };
  const unanswered = (said: readonly Said[]) => noes.length > 0 && !said.some((m) => !m.unread && m.at > Math.max(...noes));
  if (by.who === "supervisor" && noes.length && !p.over.length) {
    if (unanswered(await by.said())) return refusedAgain;
    p = plan(board, c, pending);
  }
  if (p.over.length && by.who === "supervisor") {
    const listed = by.quote && !p.hears ? await by.listed?.() : undefined;
    const agreed = print(JSON.stringify([p.what, p.over]));
    agent = await agentNow();
    see();
    // The user's messages are read last: one that comes while the rest is read counts too.
    const said = await by.said(), texts = said.map((m) => m.text);
    p = plan(board, c, pending);
    sameProvider(c.member, p.model, agent);
    if (print(JSON.stringify([p.what, p.over])) !== agreed) throw new Error("The team changed while this was checked. Call again.");
    let over = asking(joining(board, c.member).length), key = waiting()?.key ?? proposal(over);
    // A code counts while the user has written nothing but codes since, and not one written before their last Deny.
    const denied = staffState(board).denied?.[c.member];
    const fresh = said.slice(said.findLastIndex((m) => !codes(m.text).length) + 1).filter((m) => denied === undefined || m.at > denied).map((m) => m.text);
    // A code the user wrote since this was asked. With several in one message, the ones before this have made the team bigger since.
    const written = (k: string) => {
      const heard = staffState(board).asks?.[k];
      return heard && fresh.find((t) => codes(t).includes(k.slice(0, 4)) && texts.filter((x) => x === t).length > heard.filter((h) => h === print(t)).length);
    };
    const most = Math.max(0, ...texts.map((t) => codes(t).length - 1));
    const coded = [key, ...Array.from({ length: most }, (_, n) => proposal(asking(-n - 1)))].find(written);
    let why = "";
    const no = Math.max(staffState(board).denied?.[c.member] ?? 0, ...noes);
    if (coded) { allowedBy = ` You allowed it with "allow ${coded.slice(0, 4)}".`; used.push(coded); }
    else if (by.quote && !p.hears) {
      const found = askedFor(said, by.quote, { action: c.action as "add", member: c.member, kind: c.kind ?? board.seats().find((s) => s.name === c.member)?.kind as Kind | undefined, ...p.uses!, model: p.uses?.model ?? "" },
        listed, staffState(board).log ?? [], no || undefined);
      if ("words" in found) allowedBy = ` On your words: "${found.words.replace(/\s+/g, " ").slice(0, 300)}"`;
      else why = ` Your user_quote was not enough: ${found.why}.`;
    }
    if (!allowedBy && unanswered(said)) return refusedAgain;
    if (!allowedBy) {
      apart(board, c);
      const heard = staffState(board).asks?.[key];
      edit(board, (s) => {
        if (!heard) (s.asks ??= {})[key] = texts.map(print);
        const item: Waiting = { given, change: c, key, was: memberAs(board, c.member), model: p.uses?.model, at: new Date().toISOString() };
        const at = (s.card ?? []).findIndex((w) => w.change.member === c.member);
        if (at < 0) (s.card ??= []).push(item);
        // A newer wish for the same member takes the older one's place on the card. Its code still stands for what it named.
        else s.card![at] = { ...item, at: s.card![at].at, older: [...(s.card![at].older ?? []), s.card![at].key].filter((k) => k !== key) };
      });
      const card = staffState(board).card!, reasons = over.join("; and ");
      const what = Object.entries(details(c)).flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${v}`])).join("; ");
      return {
        member: c.member,
        asked: `The supervisor asks to ${c.action} ${c.member}${what ? ` (${what})` : ""}: ${c.reason}. ${reasons}. Answer on the Team screen${card.length > 1 ? `, where one button allows all ${card.length} changes` : ""}. Without it, write "${card.map((w) => `allow ${w.key.slice(0, 4)}`).join(", ")}" in the supervisor's chat.`,
        text: `Nothing changed: ${reasons}.${why} The user was asked on the Team screen, with one button for all that waits. Do not ask them for words or codes. If you want more members changed now, call staff for them too; then tell the user and end your turn. You are told their answer; if they write an allow code instead, make the same call again.`,
      };
    }
  }
  const live = agent && !agent.archivedAt ? agent : undefined;
  try {
    // What Paseo has to do comes first: nothing is saved, recorded or told before it.
    if (p.model && live) {
      if (compactor.active(live.id)) throw new Error(`${c.member} is compacting its history; change its model in a few minutes.`);
      if (live.status === "running") pending.later = true;
      else {
        applying.add(live.id);
        await compactor.apply(live.id, p.model).catch((e: Error) => { throw new Error(`Paseo did not take that model for ${c.member} (${e.message}), so nothing changed. Make the same call again.`); });
      }
    }
    if (c.action === "deactivate") pending.waits = await waitsFor({ paseo, compactor }, board, c.member);
    // Read again: the file may have been written while Paseo worked.
    p = plan(board, c, pending);
    if (by.who === "user" && by.still && !by.still()) throw new Error("what it was for has changed or is gone");

    const gives = p.give;
    if (c.action === "add") {
      mkdirSync(join(board.team, "seats", c.member), { recursive: true });
      forgetMember(join(board.team, ".."), c.member);
    }
    writeTextAtomic(toml(board), p.text);
    if (gives?.add.length) for (const name of gives.add) planGive(board, name, [c.member], true).save();
    if (gives?.drop.length) for (const name of gives.drop) planGive(board, name, [c.member], false).save();
    const line = `${by.who === "user" ? "You" : "The supervisor"} ${p.what}: ${allowedBy ? `${c.reason.replace(/[.\s]+$/, "")}.` : c.reason}${allowedBy}`;
    edit(board, (s) => {
      s.log = [...(s.log ?? []), { at: new Date().toISOString(), by: by.who === "user" ? "user" as const : "supervisor" as const, action: c.action, member: c.member, reason: c.reason, line, ...(c.action === "add" && c.kind ? { kind: c.kind } : {}) }].slice(-200);
      // Whatever waited for this member is answered by this.
      for (const w of s.card ?? []) if (w.change.member === c.member) delete s.asks?.[w.key];
      s.card = s.card?.filter((w) => w.change.member !== c.member);
      if (!s.card?.length) delete s.card;
      for (const k of [...used, proposal(p.over)]) delete s.asks?.[k];
      // A new member's first message has it all.
      // Also an archived chat: it is brought back with its old role.
      if (agent) noteFor(s, c.member, p.note && `${p.note} Reason: ${c.reason}`, c.action === "change" ? [] : DUTY);
      if (p.model && live) {
        delete s.refused?.[c.member];
        if (pending.later) (s.apply ??= {})[c.member] = p.model;
        else { delete s.apply?.[c.member]; (s.seen ??= {})[c.member] = p.model; }
      }
    });
    const next = pending.waits?.length ? " Capsule checks that by itself; to keep the member, activate it." : "";
    return { member: c.member, line, text: `${line}. The user was told.${next}` };
  } finally {
    if (live) applying.delete(live.id);
  }
}

/** Deactivating members with nothing left to wait for become inactive. Returns a line for each. */
export async function settleStaff(hand: Hand, board: Board): Promise<string[]> {
  const ready = () => board.seats().filter((s) => s.deactivating && !busy(board, s.name).length);
  // With nothing to do, a turn's end does not wait for the team's queue.
  return ready().length ? staffing(board.team, () => settleNow(hand, board, ready)) : [];
}

async function settleNow(hand: Hand, board: Board, ready: () => SeatConfig[]): Promise<string[]> {
  const quiet = new Set<string>();
  for (const s of ready()) if (!(await waitsFor(hand, board, s.name)).length) quiet.add(s.name);
  // Read again: another call may have done it while this one waited for Paseo.
  const done = ready().filter((s) => quiet.has(s.name));
  if (!done.length) return [];
  let text = readFileSync(toml(board), "utf8");
  for (const s of done) text = withValue(withValue(text, { seat: s.name }, "deactivating", undefined), { seat: s.name }, "staffing", "dormant");
  writeTextAtomic(toml(board), text);
  const lines = done.map((s) => `${s.name} is now inactive: its open work is closed or handed over, and nothing waits for it.`);
  edit(board, (s) => { s.log = [...(s.log ?? []), ...done.map((d, i) => ({ at: new Date().toISOString(), by: "supervisor" as const, action: "deactivate", member: d.name, reason: "nothing left to wait for", line: lines[i] }))].slice(-200); });
  return lines;
}

/**
 * Keeps team.toml and the member's running model the same. A change made in Paseo goes to team.toml,
 * and one that waits for the turn to end goes to the agent. `name` is a seat, or "supervisor".
 * Returns the line for the user when team.toml took a model that was not changed with the tool.
 * `refused` gets one line if Paseo does not take a waiting model, once; without it, a later call says it.
 */
export async function syncModel(compactor: Compactor, board: Board, name: string, agent: PaseoAgent, refused?: (line: string) => unknown): Promise<string | undefined> {
  // A compaction changes the model for a while. A copy has no entry in team.toml to keep.
  if (compactor.active(agent.id) || applying.has(agent.id) || board.copies()[name]) return;
  const model = agent.model ?? agent.runtimeInfo?.model;
  const now = model ? `${agent.provider}/${model}` : undefined;
  const before = staffState(board);
  if (!before.apply?.[name] && (!now || before.seen?.[name] === now)) return;
  const done = await keeping(board.team, async () => {
    // What this call was told of the agent is old if the model was dealt with while it waited.
    if (staffState(board).seen?.[name] !== before.seen?.[name] || compactor.active(agent.id)) return {};
    return keepInStep(compactor, board, name, agent, now, !!refused);
  });
  if (done.failed) await refused!(done.failed);
  return done.line;
}

async function keepInStep(compactor: Compactor, board: Board, name: string, agent: PaseoAgent, now: string | undefined, tell: boolean): Promise<{ line?: string; failed?: string }> {
  const state = staffState(board), pending = state.apply?.[name];
  // A model picked in Paseo while one was waiting is the newer choice.
  const picked = pending && now && now !== pending && state.seen?.[name] && now !== state.seen[name];
  if (picked) edit(board, (s) => { delete s.apply![name]; delete s.refused?.[name]; });
  if (pending && !picked) {
    if (!agent.archivedAt) {
      if (agent.status === "running") return {};
      try { await compactor.apply(agent.id, pending); }
      catch (e) {
        console.error(`[capsule] ${name} did not take the model ${pending}:`, e);
        if (!tell || state.refused?.[name] === pending) return {};
        edit(board, (s) => { (s.refused ??= {})[name] = pending; });
        return { failed: `Paseo did not let ${name} take the model ${pending} (${(e as Error).message}). It still runs on ${now ?? "its old one"}; Capsule tries again by itself.` };
      }
    }
    // An archived chat keeps its model: noted as seen, it would later read as the user's pick.
    edit(board, (s) => { delete s.apply![name]; delete s.refused?.[name]; if (!agent.archivedAt) (s.seen ??= {})[name] = pending; });
    return {};
  }
  if (!now || state.seen?.[name] === now) return {};
  // Nothing was recorded yet, so this is not known to be a choice of the user: team.toml stays.
  if (!state.seen?.[name]) { edit(board, (s) => { (s.seen ??= {})[name] = now; }); return {}; }
  const where: Where = name === "supervisor" ? "models" : { seat: name }, key = name === "supervisor" ? "supervisor" : "model";
  const saved = name === "supervisor" ? supervisorModel(board) : board.seats().find((s) => s.name === name)?.model;
  if (name !== "supervisor" && !board.seats().some((s) => s.name === name)) return {};
  const line = saved === now ? undefined : `team.toml now names ${now} for ${name}, the model it runs on in Paseo (it named ${saved ?? "none"}).`;
  if (line) writeTextAtomic(toml(board), withValue(readFileSync(toml(board), "utf8"), where, key, now));
  edit(board, (s) => {
    (s.seen ??= {})[name] = now;
    if (line) s.log = [...(s.log ?? []), { at: new Date().toISOString(), by: "user" as const, action: "change", member: name, reason: "picked in Paseo", line }].slice(-200);
  });
  return { line };
}

/**
 * After a confirmed move to another provider, also one that nothing was recorded before: team.toml names the model the chat runs on now.
 * A saved model of the same provider stays, also where it differs. Returns the line for the user.
 */
export function keepProvider(board: Board, name: string, now: string): Promise<string | undefined> {
  return keeping(board.team, async () => {
    const saved = name === "supervisor" ? supervisorModel(board) : board.members().find((s) => s.name === name)?.model;
    if ((name !== "supervisor" && !board.members().some((s) => s.name === name)) || saved?.split("/")[0] === now.split("/")[0]) return;
    const line = `team.toml now names ${now} for ${name}, the model it runs on in Paseo (it named ${saved ?? "none"}).`;
    writeTextAtomic(toml(board), withValue(readFileSync(toml(board), "utf8"), name === "supervisor" ? "models" : { seat: name }, name === "supervisor" ? "supervisor" : "model", now));
    edit(board, (s) => {
      // A model that waited for the old provider cannot be given any more.
      delete s.apply?.[name];
      delete s.refused?.[name];
      (s.seen ??= {})[name] = now;
      s.log = [...(s.log ?? []), { at: new Date().toISOString(), by: "user" as const, action: "change", member: name, reason: "picked in Paseo", line }].slice(-200);
    });
    return line;
  });
}

/** A model that Paseo did not take: the user and the supervisor both hear of it. */
export const modelRefused = (hand: Hand, board: Board, told: (board: Board, line: string) => unknown) => async (line: string) => {
  await told(board, line);
  const supervisor = board.local().supervisor;
  if (supervisor) await hand.compactor.wake(hand.paseo, supervisor, `[notice: staff] ${line}`).catch((e) => console.error("[capsule] the supervisor was not told:", e));
};

/** A model picked in Paseo is kept at once, also for an idle member. Returns how to stop. */
export function followModels(paseo: PaseoApi, compactor: Compactor, told: (board: Board, line: string) => unknown, changed?: (board: Board, name: string, agentId: string) => unknown): () => void {
  const last = new Map<string, string>();
  const keep = async (agent: PaseoAgent) => {
    const me = identityOf(agent.metadata), model = `${agent.provider}/${agent.model ?? agent.runtimeInfo?.model}`;
    // A mode switched in Paseo is looked at too.
    const seen = `${model} ${agent.currentModeId ?? ""}`;
    if (!me || last.get(agent.id) === seen) return;
    compactor.recover(me.root);
    if (compactor.active(agent.id)) return;
    const board = openTeam(me.root);
    // Not a chat that was replaced.
    if (!board || (me.role === "supervisor" ? board.local().supervisor : board.local().seats?.[me.seat]) !== agent.id) return;
    const now = await agentOf(paseo, agent.id);
    const line = now && (await syncModel(compactor, board, me.seat, now, modelRefused({ paseo, compactor }, board, told)));
    last.set(agent.id, seen);
    if (line) await told(board, line);
    await changed?.(board, me.seat, agent.id);
  };
  return paseo.agents.subscribe((u) => { if (u.kind === "upsert") void keep(u.agent).catch((e) => console.error("[capsule] could not keep the model in step:", e)); });
}

/** What to tell a member with its next message, and how to forget it once it went out. */
export function staffNotes(board: Board, seat: string): { lines: string[]; sent: () => void } {
  const lines = staffState(board).tell?.[seat] ?? [];
  // Only what went out: a newer note may have taken a sent one's place meanwhile.
  return { lines, sent: () => { if (lines.length) edit(board, (s) => { const rest = (s.tell?.[seat] ?? []).filter((l) => !lines.includes(l)); if (rest.length) s.tell![seat] = rest; else delete s.tell?.[seat]; }); } };
}

const DUTY = ["You are deactivating:", "You are active again."], PURPOSE = "The user changed what the team is for.";
/** Keeps what a member is told next true: a note takes the place of those that begin like `replaces`. */
function noteFor(s: State, seat: string, line: string | undefined, replaces: readonly string[]) {
  const rest = [...(s.tell?.[seat] ?? []).filter((l) => !replaces.some((start) => l.startsWith(start))), ...(line ? [line] : [])];
  if (rest.length) (s.tell ??= {})[seat] = rest; else delete s.tell?.[seat];
}
export const FROM_COPY = "added to your knowledge:";
/** What a member is told next, once. */
export const tellSeat = (board: Board, seat: string, line: string) => edit(board, (s) => noteFor(s, seat, line, []));
/** A copy is gone. */
export const forgetSeat = (board: Board, seat: string) => edit(board, (s) => { delete s.apply?.[seat]; delete s.refused?.[seat]; delete s.tell?.[seat]; delete s.seen?.[seat]; });

/** For the supervisor, whose role does not repeat the purpose. */
export const tellPurpose = (board: Board, purpose: string) => edit(board, (s) => noteFor(s, "supervisor", `${PURPOSE} It is now: ${purpose.replace(/\s+/g, " ")} This is context, not a new request.`, [PURPOSE]));

const TREES = "The user switched clones with their own worktree";
export const tellWorktrees = (board: Board, on: boolean) => edit(board, (s) => noteFor(s, "supervisor", `${TREES} ${on ? "on: your clone-member skill says when to give one `worktree: true`." : "off: start no new one. Open ones go on, and are merged when you close their assignments."} This is context, not a new request.`, [TREES]));

/** A member that starts now has its role and its model from team.toml. What its copies saved is not in either, so that note stays for its next message. */
export function started(board: Board, seat: string, model: string) {
  edit(board, (s) => {
    delete s.apply?.[seat]; delete s.refused?.[seat];
    const kept = s.tell?.[seat]?.filter((l) => l.includes(FROM_COPY));
    if (kept?.length) s.tell![seat] = kept; else delete s.tell?.[seat];
    (s.seen ??= {})[seat] = model;
  });
}
