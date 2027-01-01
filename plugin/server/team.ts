// The team on disk (.team/, Capsule's formats) and its agents in Paseo.
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { aboutText, COMPACT, EARLIER_ID, IDENTITY, shownName, type Member, type Problem, type Roster, type SeatPlan, type Standing, type Suggestion } from "../shared/team.ts";
import { updated, version } from "../shared/version.ts";
import { forRoster } from "./asks.ts";
import { boundaries } from "./causes.ts";
import { noMentions } from "./claude.ts";
import { Board, isClosedStatus, type SeatConfig } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { readPage } from "./timeline.ts";
import { backupOf, bringUpToDate, currentFormat } from "./format.ts";
import type { Mark } from "./git.ts";
import { gateNotice, NOT_THE_USER, roleExtra, seatPrompt, startNow, supervisorPrompt, type Depth } from "./instructions.ts";
import { agentModeOf, chosen, entryOf, free, pickedMode, setChoice } from "./permissions.ts";
import { chatDue } from "./requests.ts";
import { decidesState, setDecides } from "./decide-setting.ts";
import { installedSkills, installSkills, skillProblems, skillsOf } from "./skills.ts";
import { answered, sending, WAIT } from "./queue.ts";
import { claudeShortenOf, ownModel, shortenOf } from "./shorten.ts";
import { busy, isInactive, MEMBERS, staffLog, staffNotes, started, syncModel } from "./staff.ts";
import { treeWorkspace } from "./trees.ts";
import { checkGiven, planGive } from "./skill-edit.ts";
import { overlap } from "./overlap.ts";
import { exchanges } from "./question-log.ts";
import type { Approvals } from "./approvals.ts";
import { entries, sessionOf, type Compactor, type Overtakes, type Stays } from "./compaction.ts";
import { chatOf } from "./windows.ts";
import { budgetStops, changeBudget, dropParked, readBudget, upToDate } from "./budget.ts";
import { wholly, withEarlier } from "./stop.ts";
import { suggestFor } from "./suggest.ts";
import { ASKS, news, told } from "./told.ts";
import type { Watch } from "./watch.ts";

export type Identity = { root: string; role: "supervisor" | "seat"; seat: string };
const asIdentity = (value: unknown): Identity | undefined => {
  const v = value as Partial<Identity> | undefined;
  return v && typeof v.root === "string" && typeof v.seat === "string" && (v.role === "supervisor" || v.role === "seat") ? (v as Identity) : undefined;
};
export const identityOf = (metadata: Record<string, unknown> | null | undefined): Identity | undefined => asIdentity(metadata?.[IDENTITY]) ?? asIdentity(metadata?.[EARLIER_ID]);

/** What the plugin adds to team.local.json. Everything else there is Capsule's. */
export type PaseoLocal = { workspace_id: string; /** See format.ts. A file may have none. */ format?: number; /** The supervisor was asked, or had nothing to be asked, to write down what it knows (told.ts). */ asked_knowledge?: boolean; /** By member: the chat the user started by writing on the Team screen, and the words. */ opened?: Record<string, { agent: string; words: string; at: string }>; /** How often a close asked again. */ knowledge_asks?: number; /** Always empty, for a reader that requires it. A file may also have may_read and approval. */ read_folders?: string[]; /** What the user allowed for good, see standing.ts. */ standing?: Standing[]; nothing_learned?: Record<string, string>;
  /** By assignment: files outside the seat's folders that it may edit until the assignment closes. */
  extra_files?: Record<string, string[]>;
  /** By assignment: how often it was sent, how thorough the answer must be, and where HEAD was when it was first sent. */
  work?: Record<string, Work>;
  /** By assignment: it has a review/check gate (see gates.ts). Outlives a damaged gates.json, so a known gate never reads as none. */
  gated?: Record<string, true>;
  /** Optional. What happens after Paseo was closed. Missing means "continue". */
  after_close?: "continue" | "wait";
  /** Optional. What the user asked for first, when the team was made with more than its purpose. */
  first_task?: string;
  /** Optional, see finish.ts. By member: its done reports in a row that brought nothing, and whether that was asked about. */
  quiet?: Record<string, { n: number; asked?: true; /** Where the look for its next commits starts (git.ts). */ mark?: Mark; /** Its latest done reports, "<id> r1". */ reports?: string[] }>;
  /** Optional. Assignments whose hours were already asked about. */
  asked_long?: string[] };
/** The optional ones are for finish.ts: how many checks were agreed, what the last report claimed, and that a close was asked back once. */
export type Work = { revision: number; depth: Depth; base?: string; agreed?: number; said?: { notDone?: string; noChecks?: true }; asked?: true };
export const paseoLocal = (board: Board) => board.local().paseo as PaseoLocal | undefined;

export const agentOf = async (paseo: PaseoApi, id: string | undefined): Promise<PaseoAgent | undefined> =>
  id ? (await paseo.agents.ref(id).refresh().catch(() => null))?.agent ?? undefined : undefined;

async function workspaceDir(paseo: PaseoApi, workspaceId: string) {
  const ws = paseo.workspaces.ref(workspaceId);
  await ws.refresh();
  if (!ws.directory) throw new Error("This workspace no longer exists.");
  return { root: ws.directory, name: ws.name ?? basename(ws.directory) };
}

const isGit = (root: string) => spawnSync("git", ["-C", root, "rev-parse", "--git-dir"]).status === 0;

export async function suggestTeam(paseo: PaseoApi, workspaceId: string): Promise<Suggestion> {
  const { root, name } = await workspaceDir(paseo, workspaceId);
  const team = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || name;
  const blocked = existsSync(join(root, ".team")) ? await whyBlocked(paseo, root, workspaceId) : { blocked: null };
  return { root, name: team, ...blocked, ...suggestFor(root), skills: installedSkills(new Board(root)) };
}

/** Why no team can be made in a folder that has a `.team` already. */
async function whyBlocked(paseo: PaseoApi, root: string, chosen: string): Promise<Pick<Suggestion, "blocked" | "existing">> {
  const found = findTeam(root);
  if (!found) return { blocked: `${root} already has a .team folder from another tool. Capsule will not change it.` };
  if (found.problem !== undefined) return { blocked: found.problem };
  const own = paseoLocal(found.board)!.workspace_id;
  const entry = (await paseo.workspaces.list()).entries.find((w) => w.id === own);
  if (!entry) return { blocked: `${root} already has a Capsule team, made for a workspace that no longer exists, so it cannot be opened from here. Its files are in .team. To start a new team, first move that folder away.` };
  // Named as the workspace picker names it.
  const where = own === chosen ? "for this workspace" : `in the workspace "${[entry.projectDisplayName, entry.title ?? entry.name].filter(Boolean).join(" · ") || basename(root)}"`;
  return { blocked: `${root} already has a Capsule team, ${where}.`, existing: { workspaceId: own, name: found.board.config().team.name } };
}

export function prefixes(names: readonly string[], taken: readonly string[] = []) {
  const used = new Set<string>(taken);
  return names.map((name) => {
    const letters = name.replace(/[^a-z]/g, "").toUpperCase().padEnd(3, "X");
    let p = letters.slice(0, 3);
    for (let i = 0; used.has(p); i++) p = letters.slice(0, 2) + String.fromCharCode(65 + (i % 26));
    used.add(p);
    return p;
  });
}

const toml = JSON.stringify; // JSON strings and string arrays are valid TOML
export const seatBlock = (s: { name: string; owns: readonly string[]; model: string; about?: string; subject?: string; kind?: string }, prefix: string) => [
  `[[seat]]`, `name = ${toml(s.name)}`, `role = "repo"`, `prefix = ${toml(prefix)}`, `staffing = "lazy"`, `owns = ${toml(s.owns)}`, `model = ${toml(s.model)}`,
  ...(aboutText(s.about) ? [`about = ${toml(aboutText(s.about))}`] : []), ...(s.subject ? [`subject = ${toml(s.subject)}`] : []), ...(s.kind ? [`kind = ${toml(s.kind)}`] : []), ""];
const boardFile = (team: string, today: string) => `# Team board: ${team}
> Written by the Capsule plugin in Paseo. Prose edits are fine; keep table rows one line each.

## Assignments
| id | type | seat | summary | status | links |
|---|---|---|---|---|---|

## Open work files
| file | type | seat | title | status | opened |
|---|---|---|---|---|---|

## Decisions
| date | decision | why | by |
|---|---|---|---|
| ${today} | Team created in Paseo | split the goal into a supervisor plus long-lived seats | human |

## Retros
| after | what slowed down | what went wrong | proposed protocol change | status |
|---|---|---|---|---|
`;

export type CreateInput = { workspaceId: string; name: string; goal: string; first?: string; supervisorModel: string; seats: SeatPlan[]; limits?: { members?: number; models?: string[] }; permissions?: Record<string, string> };

/** No two members picked by hand answer for the same, as for those the supervisor adds. */
function checkSeats(seats: readonly SeatPlan[]) {
  seats.forEach((s, i) => {
    if (s.kind === "product" && s.owns.length) throw new Error(`${s.name} is a product member and owns no product folders: give it a subject, not folders.`);
    for (const o of seats.slice(0, i)) {
      const shared = overlap(s.owns, o.owns), subject = aboutText(s.subject);
      if (shared) throw new Error(`${o.name} and ${s.name} would both answer for ${shared}.`);
      if (subject && aboutText(o.subject).toLowerCase() === subject.toLowerCase()) throw new Error(`${o.name} and ${s.name} would both answer for ${subject}.`);
    }
  });
}

/** The supervisor's first message ends with this when the screen asked what to do first. */
const firstEnding = (first: string, agree?: string) => (first
  ? `The user's first request:\n${first}\n\n${startNow(agree)}`
  : `The user has not asked for anything yet. Say in one or two sentences that you are ready, then end your turn: assign nothing and change nothing.`);

/** Writes .team/, then starts the supervisor. Seats start with their first assignment. Nothing is left behind if the start fails. */
export async function createTeam(paseo: PaseoApi, input: CreateInput): Promise<string> {
  const { root } = await workspaceDir(paseo, input.workspaceId);
  const names = input.seats.map((s) => s.name);
  if (new Set(names).size !== names.length || names.includes("supervisor")) throw new Error("Member names must be unique, and not 'supervisor'.");
  checkSeats(input.seats);
  const first = input.first?.trim();
  const team = join(root, ".team");
  if (existsSync(team)) throw new Error("This workspace already has a .team folder.");
  // Checked before anything is made, so that the form keeps what was picked when Paseo has not listed the modes yet.
  const wanted = Object.entries(input.permissions ?? {});
  const listed = wanted.length ? (await paseo.providers.snapshot()).entries : [];
  const picked = wanted.map(([member, mode]) => {
    const model = member === "supervisor" ? input.supervisorModel : input.seats.find((s) => s.name === member)?.model;
    if (!model) throw new Error(`There is no member named ${member}.`);
    const provider = model.slice(0, model.indexOf("/"));
    return [member, pickedMode(provider, mode, listed.find((e) => e.provider === provider)?.modes)] as const;
  });
  const prefix = prefixes(names);
  const supervisorId = randomUUID();
  try {
    mkdirSync(join(team, "seats"), { recursive: true });
    for (const n of names) mkdirSync(join(team, "seats", n));
    for (const d of ["out", "run"]) mkdirSync(join(team, d));
    const models = input.limits?.models ?? [...new Set([input.supervisorModel, ...input.seats.map((s) => s.model)])];
    writeFileSync(join(team, "board.md"), boardFile(input.name, new Date().toLocaleDateString("sv")));
    writeFileSync(join(team, "team.toml"), [`[team]`, `name = ${toml(input.name)}`, `profile = "dev"`, `goal = ${toml(input.goal)}`, "",
      `[models]`, `supervisor = ${toml(input.supervisorModel)}`, "",
      `[limits]`, `members = ${Math.max(input.limits?.members ?? MEMBERS, names.length)}`, `models = ${toml(models)}`, "",
      // The user chose the kind on a screen that says it may bring in work.
      ...input.seats.flatMap((s, i) => [...seatBlock(s, prefix[i]).slice(0, -1), ...(s.kind === "product" ? ["brings_work = true"] : []), ""])].join("\n"));
    const paseoPart: PaseoLocal = { workspace_id: input.workspaceId, format: currentFormat(), read_folders: [], asked_knowledge: true, knowledge_asks: ASKS, ...(first ? { first_task: first } : {}) };
    writeFileSync(join(team, "team.local.json"), JSON.stringify({ supervisor: supervisorId, seats: {}, paseo: paseoPart }, null, 1) + "\n");
    for (const [member, mode] of picked) setChoice(root, member, mode, false);
    if (isGit(root)) {
      const exclude = resolve(root, spawnSync("git", ["-C", root, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" }).stdout.trim());
      mkdirSync(join(exclude, ".."), { recursive: true });
      if (!existsSync(exclude) || !/^\/?\.team\/?$/m.test(readFileSync(exclude, "utf8"))) appendFileSync(exclude, "\n# Capsule team, personal to this machine\n/.team/\n");
    }
    const board = new Board(root);
    installSkills(board);
    for (const s of input.seats) for (const skill of s.skills ?? []) {
      checkGiven(board, skill);
      planGive(board, skill, [s.name], true).save();
    }
    // A new team starts with the supervisor deciding, whatever an earlier team in this folder had.
    setDecides(root, true);
    const extra = roleExtra(board, input.supervisorModel);
    const prompt = supervisorPrompt(input.name, input.goal, board.members(), extra, first === undefined ? undefined : firstEnding(first, extra.agree));
    await startAgent(paseo, { board, workspaceId: input.workspaceId, agentId: supervisorId, role: "supervisor", seat: "supervisor", model: input.supervisorModel, prompt });
    return supervisorId;
  } catch (e) {
    rmSync(team, { recursive: true, force: true });
    throw e;
  }
}

/**
 * With these, every call of a Claude member sends a request, in each of Claude's modes, so that it reaches the rules. Claude
 * hooks and mods are off in the member: a PermissionRequest hook there can allow a call while Capsule still decides. They hold for this chat only.
 */
export const CLAUDE_OPTIONS = { extraArgs: { settings: JSON.stringify({ disableAllHooks: true, permissions: { ask: ["*"],
  // A team watches with Capsule's triggers. A denied tool is not offered to the model, so no card of Paseo's can stand beside it.
  // CronCreate is Claude's own timer: a supervisor without Paseo's took it instead, and it ends with the chat's process.
  deny: ["mcp__paseo__create_heartbeat", "mcp__paseo__create_schedule", "CronCreate"] }, sandbox: { autoAllowBashIfSandboxed: false } }) } };
type Start = { board: Board; workspaceId: string; agentId: string; role: Identity["role"]; seat: string; model: string; thinking?: string; prompt: string; /** The user's own words, which end the message as typed. */ words?: string };
const firstMessage = (s: Pick<Start, "model" | "prompt" | "words">) => (s.model.startsWith("claude/") ? noMentions(s.prompt) : s.prompt) + (s.words ?? "");

/** The start options of a Claude member: Capsule's rules, unless the user picked a mode of its own, and the window that "Shorten chat at" gives. Undefined: nothing. */
export function claudeSettings(rules: boolean, window: number | null): string | undefined {
  const set = { ...(rules ? JSON.parse(CLAUDE_OPTIONS.extraArgs.settings) as object : {}), ...(window ? { autoCompactWindow: window } : {}) };
  return Object.keys(set).length ? JSON.stringify(set) : undefined;
}

/** The window a Claude chat was started with; null for none. */
export function windowOf(a: PaseoAgent): number | null {
  const settings = (a.options?.extraArgs as { settings?: unknown } | undefined)?.settings;
  if (typeof settings !== "string") return null;
  try { return (JSON.parse(settings) as { autoCompactWindow?: number }).autoCompactWindow ?? null; } catch { return null; }
}
async function startAgent(paseo: PaseoApi, s: Start) {
  const root = resolve(s.board.team, "..");
  const identity: Identity = { root, role: s.role, seat: s.seat };
  const sent = told(s.board, identity, s.agentId);
  const provider = s.model.slice(0, s.model.indexOf("/"));
  // A mode the user picked, where the provider still has it. Else the rules, and the next look at the chat says why.
  let choice = chosen(root, s.seat, provider);
  if (choice) {
    const listed = await paseo.providers.snapshot().then((x) => x.entries.find((p) => p.provider === provider)?.modes, () => undefined);
    if (!listed?.some((m) => m.id === choice!.mode)) choice = undefined;
  }
  const settings = provider === "claude" ? claudeSettings(!choice, claudeShortenOf(root, s.seat, s.model.slice(provider.length + 1)).claude.window) : undefined;
  await paseo.workspaces.ref(s.workspaceId).agents.create({
    agentId: s.agentId, title: `${s.board.config().team.name}: ${shownName(s.seat, s.board.members())}`, prompt: firstMessage(s), metadata: { [IDENTITY]: identity, [EARLIER_ID]: identity },
    // Auto Accept starts off, or no request would ever reach the rules. The user can turn it on for a seat in Paseo.
    config: { provider: s.model, ...(s.thinking ? { thinkingOptionId: s.thinking } : {}), ...(choice ? { modeId: choice.mode } : {}), ...(s.model.startsWith("copilot/") ? { options: { auto_accept: false } } : {}),
      ...(settings ? { options: { extraArgs: { settings } } } : {}) },
  });
  sent();
}

/** Sends work to a seat. The first message starts the seat; later ones queue, and wake it if Paseo closed it after idling.
 * With `cutNote`, a turn that is running is interrupted, and the note goes with the message; `overtakes` is its assignment, whose waiting messages go with it too. */
export function deliver(...args: Parameters<typeof deliverNow>) {
  const [, board, seat, text, , , , overtakes] = args;
  return sending(board.team, async () => {
    // A newer message takes along what it overtakes, also where that still waits for a chat.
    const root = resolve(board.team, "..");
    const file = overtakes ? readBudget(root) : undefined;
    const earlier = file && file !== "unreadable" ? (file.parked ?? []).filter((p) => p.seat === seat.name && wholly(p.text, overtakes!.id)) : [];
    if (earlier.length) args[3] = withEarlier(text, overtakes!.id, earlier.map((p) => p.text), false, false);
    const how = await deliverNow(...args);
    if (how !== "not sent") for (const p of earlier) dropParked(root, p);
    return how;
  });
}

/** For a send with no tool call to answer: the supervisor hears that a member's work began in a new chat. */
export async function tellNew(paseo: PaseoApi, board: Board, compactor: Compactor, id: string, how: Awaited<ReturnType<typeof deliver>>) {
  const supervisor = board.local().supervisor;
  if (typeof how !== "object" || !supervisor) return;
  await compactor.wake(paseo, supervisor, gateNotice(id, `${id} ${how.anew}.`)).catch((e) => console.error("[capsule] the supervisor was not told of a new chat:", e));
}

/** Work that did not go to its member, and is not under way either. Told from a send of unknown outcome by its kind: its words carry a member's name. */
export class NotSent extends Error {}

/** Members whose agent is being started or brought back. In memory only, until Paseo answers: `late` once someone waited in vain. */
const starts = new Map<string, { done: Promise<void>; late?: boolean; /** How long one waits, and hears then, where it is not a start. */ wait?: number; stuck?: Error }>();

/** Chats that gave no answer when they were brought back: they may open later, in the mode they had. */
const unopened = new Set<string>();

const unopenedText = (name: string) => `Paseo gave no answer yet when ${name}'s archived chat was brought back, so nothing was sent and no new chat was started. The chat may open later: try again then.`;

/** An archived chat, brought back as Paseo's Unarchive does. Undefined if Paseo could not: the chat is then left archived. Only an error that Paseo itself sends says so: without an answer it may still open. */
async function bringBack(paseo: PaseoApi, compactor: Compactor, name: string, agentId: string): Promise<PaseoAgent | undefined> {
  const ref = paseo.agents.ref(agentId);
  const noAnswer = (cause: unknown) => {
    unopened.add(agentId);
    return new NotSent(unopenedText(name), { cause });
  };
  try {
    await compactor.reloadChat(agentId, () => ref.reload());
  } catch (e) {
    if ((e as Error).name !== "DaemonRpcError") throw noAnswer(e);
    console.error(`[capsule] ${name}'s archived chat was not brought back:`, e);
    // Paseo unarchives before it opens the session. A new chat starts only once this one is known to be archived again, or gone.
    try {
      const now = (await answered(ref.refresh()))?.agent;
      if (now && !now.archivedAt) await answered(ref.archive());
    } catch (x) {
      // Open as far as Paseo knows: its mode is set before anything goes into it.
      unopened.add(agentId);
      throw new NotSent(`Paseo could not bring back ${name}'s archived chat ${agentId} and did not confirm that it is archived again, so nothing was sent and no new chat was started. Try again later.`, { cause: x });
    }
    return undefined;
  }
  // A look that fails here says nothing about the chat: it throws, and no second chat is started.
  const now = (await answered(ref.refresh()).catch((e) => { throw noAnswer(e); }))?.agent;
  return now && !now.archivedAt ? now : undefined;
}

async function waitFor(under: { done: Promise<void>; late?: boolean; wait?: number; stuck?: Error }, name: string, stuck: string | Error = under.stuck ?? `Paseo did not answer within ${WAIT.paseo / 1000} s when ${name}'s chat was started, so nothing was sent and no second chat is started. It may still come through. If it stays like this, only reloading the Capsule plugin or restarting Paseo releases ${name}; that is the user's to do, so ask them. Until then give the work to another member.`) {
  if (!under.late) await answered(under.done, under.wait).catch(() => { under.late = true; });
  if (under.late) throw typeof stuck === "string" ? new Error(stuck) : stuck;
}

/** `anew`: the member had a chat, and a new one without its conversation was started; says why. `refused`: the chat Paseo just did not bring back. */
async function deliverNow(paseo: PaseoApi, board: Board, seat: SeatConfig, text: string, reported: Set<string>, compactor: Compactor, cutNote?: string, overtakes?: Overtakes, stays?: Stays, refused?: string): Promise<"started" | { anew: string } | "queued" | "sent" | "compacting" | "budget" | "cut" | "kept" | "not sent"> {
  const again = (no = refused) => deliverNow(paseo, board, seat, text, reported, compactor, cutNote, overtakes, stays, no);
  const root = resolve(board.team, "..");
  await upToDate(root);
  // As it is now: it may have changed while this waited.
  seat = board.seats().find((s) => s.name === seat.name) ?? seat;
  if (isInactive(seat)) throw new NotSent(`${seat.name} is inactive.`);
  installSkills(board);
  // One start for a member, looked for before its agent: Paseo may show that one before it has answered.
  const key = `${board.team}\0${seat.name}`, earlier = starts.get(key);
  if (earlier) {
    await waitFor(earlier, seat.name);
    return again();
  }
  const known = board.local().seats?.[seat.name];
  // A look that failed is not a missing chat: a new one would take a member's place. A clone's is Capsule's own to replace.
  const existing = await answered(!known || board.copies()[seat.name] ? agentOf(paseo, known) : paseo.agents.ref(known).refresh().then((r) => r?.agent ?? undefined, (e) => {
    throw new NotSent(`Paseo did not say whether ${seat.name} has a chat, so nothing was sent and no new one was started. Try again in a moment.`, { cause: e });
  }));
  if (existing) {
    await syncModel(compactor, board, seat.name, existing).catch((e) => console.error("[capsule] could not keep the model in step:", e));
    seat = board.seats().find((s) => s.name === seat.name) ?? seat;
  }
  // A clone with a worktree starts in that one, never in the main folder.
  const apart = board.copies()[seat.name]?.into && !(existing && !existing.archivedAt) && stays?.() !== "gone" && !budgetStops(root) ? await treeWorkspace(paseo, board, seat.name) : undefined;
  // Another may have started it while Paseo was asked. Nothing is awaited from here to the use of the agent or `starts.set`.
  const under = starts.get(key);
  if (under || board.local().seats?.[seat.name] !== known) {
    if (under) await waitFor(under, seat.name);
    return again();
  }
  // A chat that was archived is in the mode it had then: the one it is to have is set before its work starts it.
  const setUpFirst = (agentId: string) => compactor.repair?.(paseo, agentId).catch((e) => console.error(`[capsule] the chat of ${seat.name} was not set up:`, e));
  const send = async (chat: PaseoAgent) => {
    if (unopened.has(chat.id)) {
      await setUpFirst(chat.id);
      unopened.delete(chat.id);
    }
    const cut = !!cutNote && chat.status === "running" && !compactor.active(chat.id);
    const how = await compactor.wake(paseo, chat.id, cut ? `${text}\n\n${cutNote}` : text, reported.delete(chat.id) || cut, overtakes, undefined, undefined, stays);
    return cut && how === "sent" ? "cut" : how;
  };
  if (existing && !existing.archivedAt && known !== refused) return send(existing);
  if (stays?.() === "gone") return "not sent";
  // A new chat is a turn: the message waits until the budget allows one. Nothing is brought back before it does.
  if (budgetStops(root)) {
    changeBudget(root, (b) => { (b.parked ??= []).push({ seat: seat.name, text }); });
    return "budget";
  }
  // Why the member's earlier chat is not the one that goes on. A clone's chat is Capsule's to archive: it is never brought back.
  let lost: string | undefined;
  if (known && !board.copies()[seat.name]) {
    const provider = existing?.provider;
    if (!existing) lost = `Paseo did not show its earlier chat ${known}`;
    else if (known === refused) lost = `Paseo could not bring back its archived chat ${known}, which is still in Paseo`;
    else if (!seat.model?.startsWith(`${provider}/`)) lost = `its archived chat ${known} runs on ${provider} and ${seat.name} now runs on ${seat.model}; that chat is still in Paseo`;
    else {
      let done!: () => void;
      const start: NonNullable<ReturnType<typeof starts.get>> = { done: new Promise<void>((r) => { done = r; }), wait: WAIT.reload + WAIT.paseo, stuck: new NotSent(unopenedText(seat.name)) };
      starts.set(key, start);
      // Held until the work is out, so that what comes meanwhile follows it.
      try {
        const back = await bringBack(paseo, compactor, seat.name, known).catch((e: Error) => {
          // What waits behind this is not sent either.
          Object.assign(start, { late: true, stuck: e });
          throw e;
        });
        if (back) {
          // What changed while it was archived has not reached the chat.
          const model = back.model ?? back.runtimeInfo?.model;
          if (model && `${back.provider}/${model}` !== seat.model) await compactor.apply(back.id, seat.model).catch((e) => console.error(`[capsule] ${seat.name} did not take the model ${seat.model}:`, e));
          unopened.delete(back.id);
          await setUpFirst(back.id);
          return await send(back);
        }
      }
      finally { starts.delete(key); done(); }
      // Much can have changed while that was tried (cancelled, the budget): all of it is looked at anew.
      return again(known);
    }
  }
  await startSeat(paseo, board, seat, apart, (role, note) => ({ prompt: `${role}\n\n---\n\n${text}${note}` }));
  return lost ? { anew: `started ${seat.name} in a new chat, without its earlier conversation: ${lost}` } : "started";
}

/** A member's first chat, whose first message `compose` makes of its role and what is owed to it. */
async function startSeat(paseo: PaseoApi, board: Board, seat: SeatConfig, apart: string | undefined, compose: (role: string, note: string) => Pick<Start, "prompt" | "words">, before?: (agentId: string, sent: string) => (() => void), stuck?: string) {
  const key = `${board.team}\0${seat.name}`, agentId = randomUUID();
  const local = paseoLocal(board);
  if (!local || !seat.model) throw new Error("team.local.json or the seat's model is missing");
  board.updateLocal((l) => { (l.seats ??= {})[seat.name] = agentId; });
  const others = board.members().filter((s) => s.name !== seat.name && !isInactive(s));
  started(board, seat.name, seat.model);
  // What is still owed to it, such as what its copies saved, goes with the first message.
  const notes = staffNotes(board, seat.name);
  const note = notes.lines.length ? `\n\n[notice: staff] [capsule → ${seat.name}] ${notes.lines.join(" ")}` : "";
  const copy = board.copies()[seat.name], tree = copy?.into ? { path: copy.worktree!, branch: copy.branch!, main: resolve(board.team, "..") } : undefined;
  const message = { model: seat.model, ...compose(seatPrompt(board.config().team.name, seat, others, { ...roleExtra(board, seat.model), tree }), note) };
  const failed = before?.(agentId, firstMessage(message));
  const start = startAgent(paseo, { board, workspaceId: apart ?? local.workspace_id, agentId, role: "seat", seat: seat.name, thinking: seat.thinking, ...message });
  // Also if Paseo answers after the wait for it was given up.
  start.then(notes.sent, failed).catch(() => {});
  const mine = { done: start.then(() => {}, () => {}).then(() => { starts.delete(key); }) };
  starts.set(key, mine);
  await waitFor(mine, seat.name, stuck);
  await start;
}

/**
 * The user writes to a product member that has no chat: that message starts it, behind the member's role. `opening` hears
 * what is sent before it is, as only the user's own start may count as the user's message; it returns how to take that back.
 */
export function startByUser(paseo: PaseoApi, board: Board, member: string, words: string, opening: (agentId: string, sent: string) => (() => void)) {
  return sending(board.team, async () => {
    const root = resolve(board.team, "..");
    await upToDate(root);
    const seat = board.seats().find((s) => s.name === member);
    if (seat?.kind !== "product" || board.copies()[member]) throw new Error(`Only a product member's chat can start with your message.`);
    if (isInactive(seat)) throw new Error(`${member} is inactive.`);
    const known = board.local().seats?.[member];
    // Paseo not saying is not the same as no chat: a second one would take the first one's place.
    const found = known ? await answered(paseo.agents.ref(known).refresh()).catch(() => { throw new Error(`Paseo did not say whether ${member} has a chat, so none was started and nothing was sent. Try again.`); }) : null;
    if (starting(board, member) || board.local().seats?.[member] !== known || (found?.agent && !found.agent.archivedAt)) throw new Error(`${member} has a chat already. Write to it there: nothing was sent from here.`);
    if (budgetStops(root)) throw new Error("The budget keeps the team stopped, so no chat was started and nothing was sent.");
    installSkills(board);
    await startSeat(paseo, board, seat, undefined, (role, note) => ({
      prompt: `${role}${note}\n\n---\n\nThe user opened this chat and wrote what follows. No assignment is open: answer them here; no report is due.\n\n`, words,
    }), (agentId, sent) => {
      board.updateLocal((l) => { const p = l.paseo as PaseoLocal; (p.opened ??= {})[member] = { agent: agentId, words, at: new Date().toISOString() }; });
      const undo = opening(agentId, sent);
      // The chat was not made: the member has none, and the box stays where it was.
      return () => {
        undo();
        board.updateLocal((l) => { delete (l.paseo as PaseoLocal).opened?.[member]; if (l.seats?.[member] === agentId) delete l.seats[member]; });
      };
    }, `Paseo did not answer within ${WAIT.paseo / 1000} s, so it is not known whether ${member}'s chat was started. Look at it in a moment. If it stays like this, reload the Capsule plugin or restart Paseo.`);
  });
}

/** A member or a copy whose first chat is still being started: Paseo may not show it yet. */
export const starting = (board: Board, seat: string) => starts.has(`${board.team}\0${seat}`);

/** The extra files of a seat's open assignments. */
export const extraFiles = (board: Board, seat: string) => {
  const all = paseoLocal(board)?.extra_files ?? {};
  return Object.keys(all).length ? board.open().filter((r) => r.seat === seat).flatMap((r) => all[r.id] ?? []) : [];
};
export const setExtraFiles = (board: Board, id: string, files: readonly string[]) => board.updateLocal((l) => {
  const all = ((l.paseo as PaseoLocal).extra_files ??= {});
  if (files.length) all[id] = [...files];
  else delete all[id];
});

export const waitsAfterClose = (board: Board) => paseoLocal(board)?.after_close === "wait";
export const chooseAfterClose = (board: Board, mode: "continue" | "wait") => board.updateLocal((l) => {
  const p = l.paseo as PaseoLocal;
  if (mode === "wait") p.after_close = "wait"; else delete p.after_close;
});

export const standingOf = (board: Board): Standing[] => paseoLocal(board)?.standing ?? [];
export const allowForGood = (board: Board, { key, text }: { key: string; text: string }, on = true) => board.updateLocal((l) => {
  const p = l.paseo as PaseoLocal, others = (p.standing ?? []).filter((s) => s.key !== key);
  p.standing = on ? [...others, { key, text, at: new Date().toISOString() }] : others;
});

/** Assignments from before revisions were counted have none on record. */
export const workOf = (board: Board, id: string): Work => paseoLocal(board)?.work?.[id] ?? { revision: 1, depth: "quick" };
export const setWork = (board: Board, id: string, work: Work) => board.updateLocal((l) => { ((l.paseo as PaseoLocal).work ??= {})[id] = work; });
/** Assignments the seat has to report on and has not. */
export const unreported = (board: Board, seat: string) => board.rows().filter((r) => r.seat === seat && r.status === "open" && r.type !== "fyi");

/** The team in a workspace folder, if this plugin created it. With a `problem`, a text for the user, its files must not be read further or written. */
export type Found = { board: Board; problem?: undefined } | { board?: undefined; problem: string; name: string; /** Unknown if the file with it is damaged. */ workspaceId?: string };
export function findTeam(root: string): Found | undefined {
  if (!existsSync(join(root, ".team", "team.local.json"))) return;
  const board = new Board(root);
  let workspaceId: string | undefined;
  try {
    const local = paseoLocal(board);
    if (!local) return;
    workspaceId = local.workspace_id;
    bringUpToDate(board);
    const { team, seat } = board.config();
    if (typeof team?.name !== "string" || !team.name) throw new Error("team.toml has no name under [team]");
    if (seat !== undefined && !Array.isArray(seat)) throw new Error("team.toml must begin each seat with [[seat]]");
    // A seat added by hand in team.toml has no folder yet.
    for (const s of board.seats()) mkdirSync(join(board.team, "seats", s.name), { recursive: true });
    return { board };
  } catch (e) {
    const why = (e as Error).message;
    return { name: basename(root), workspaceId, problem: why.startsWith("This team") ? why : `Capsule cannot read this team's files in ${join(root, ".team")}: ${why}. It leaves them alone until they are repaired.` };
  }
}
export const openTeam = (root: string): Board | undefined => findTeam(root)?.board;
export const inWorkspace = (team: Found, workspaceId: string) => (team.board ? paseoLocal(team.board)!.workspace_id : team.workspaceId ?? workspaceId) === workspaceId;

export async function teamIn(paseo: PaseoApi, workspaceId: string) {
  const { root } = await workspaceDir(paseo, workspaceId);
  const team = findTeam(root);
  return team && inWorkspace(team, workspaceId) ? { root, ...team } : undefined;
}

/** How long after a move or a message a first turn may still be starting: Paseo 0.23.0 shows the chat as idle until then. */
export const OPENING = 30_000;

export const autoAccepts = (a: PaseoAgent) => a.currentModeId === "allow-all" || a.features?.some((f) => f.id === "auto_accept" && f.value === true) === true;

/** Whether a Claude chat runs with the start options that bring each of its calls to Capsule. */
export function hasClaudeRules(a: PaseoAgent) {
  const settings = (a.options?.extraArgs as { settings?: unknown } | undefined)?.settings;
  if (typeof settings !== "string") return false;
  let set: { disableAllHooks?: unknown; permissions?: { ask?: unknown }; sandbox?: { autoAllowBashIfSandboxed?: unknown } } | undefined;
  try { set = JSON.parse(settings); } catch { return false; }
  // All three of CLAUDE_OPTIONS: a sandbox that allows commands by itself asks nothing, whatever `ask` says.
  return set?.disableAllHooks === true && Array.isArray(set.permissions?.ask) && set.permissions.ask.includes("*") && set.sandbox?.autoAllowBashIfSandboxed === false;
}

/** Why the member can act unseen, or undefined. A member not started yet gets the options when it starts. */
export function sightOf(provider: string, a: PaseoAgent | undefined): Member["sight"] {
  if (a && autoAccepts(a)) return "auto";
  if (provider === "claude") return !a || hasClaudeRules(a) ? undefined : "no-rules";
  // Copilot asks in Agent mode only; in Plan it asks nothing. A chat that reports no mode cannot be told.
  if (provider === "copilot") return !a ? undefined : !a.currentModeId ? "unknown" : a.currentModeId !== agentModeOf(a) ? "switched" : undefined;
  return "untested";
}

type Sizes = Record<string, { used: number; max: number | null; /** Whose window `max` is. */ model?: string; /** The chat's context setting then. */ tier?: string | null }>;
const sizesFile = (root: string) => join(root, ".team", "run", "context.json");
const readSizes = (root: string) => readJson<Sizes>(sizesFile(root), {});
/** Paseo forgets an agent's context size when it closes it, so the last one is kept for the roster. */
export async function rememberContext(paseo: PaseoApi, agentId: string, me: Identity) {
  const agent = await agentOf(paseo, agentId), usage = agent?.lastUsage;
  if (!usage?.contextWindowUsedTokens || !openTeam(me.root)) return;
  const model = agent!.runtimeInfo?.model ?? agent!.model ?? undefined;
  const session = sessionOf(agent!), chat = session ? chatOf(session) : undefined;
  writeTextAtomic(sizesFile(me.root), JSON.stringify({ ...readSizes(me.root), [me.seat]: { used: usage.contextWindowUsedTokens, max: usage.contextWindowMaxTokens ?? null, model, tier: chat?.tier, logged: model ? chat?.windows.get(model) : undefined } }));
}

/** Too short to be a request: "yes", "go on". A Chinese character counts as a word. */
const isRequest = (text: string) => !NOT_THE_USER.test(text) && !text.startsWith("/") && (text.match(/\p{Script=Han}|[\p{L}\p{N}]+/gu)?.length ?? 0) > 3;
type Asked = NonNullable<Roster["asked"]>;
const asked = new Map<string, { version: string; found: Asked | null; /** When the user last wrote anything. */ wrote: string | null }>();
/** The user's last request to the supervisor, read again only when the supervisor has changed. Reading does not wake it. */
async function lastAsked(paseo: PaseoApi, supervisor: PaseoAgent | undefined): Promise<{ found: Asked | null; wrote: string | null }> {
  if (!supervisor) return { found: null, wrote: null };
  const known = asked.get(supervisor.id);
  if (known && known.version === supervisor.updatedAt) return known;
  const page = await readPage(paseo.agents.ref(supervisor.id).timeline, { direction: "tail", limit: 500 }).catch(() => null);
  if (!page) return known ?? { found: null, wrote: null };
  const theirs = page.entries.filter(({ item }) => item.type === "user_message" && !NOT_THE_USER.test(item.text));
  const last = theirs.findLast(({ item }) => item.type === "user_message" && isRequest(item.text));
  // Not among the last 500 entries: what was found before still holds.
  const found = last?.item.type === "user_message" ? { text: last.item.text, at: last.timestamp } : known?.found ?? null;
  const now = { version: supervisor.updatedAt, found, wrote: theirs.at(-1)?.timestamp ?? known?.wrote ?? null };
  asked.set(supervisor.id, now);
  return now;
}

/** When the user last wrote in this chat; 0 if never, as far as it can be read. */
export async function userWrote(paseo: PaseoApi, agentId: string): Promise<number> {
  const { wrote } = await lastAsked(paseo, await agentOf(paseo, agentId));
  return wrote ? Date.parse(wrote) : 0;
}

export async function messageFacts(paseo: PaseoApi, agentId: string) {
  const root = identityOf((await agentOf(paseo, agentId))?.metadata)?.root;
  const board = root ? openTeam(root) : undefined;
  if (!root || !board) return { titles: {}, members: [], compactions: [] };
  const members = [...board.members().map((m) => ({ name: m.name })), ...Object.entries(board.copies()).map(([name, c]) => ({ name, copy: { of: c.of, assignment: c.assignment ?? "" } }))];
  return { titles: Object.fromEntries(board.rows().map((r) => [r.id, r.summary])), members,
    compactions: entries(root).flatMap((e) => { const after = e.first?.input ?? e.after; return e.agent === agentId && e.compacted && after ? [{ at: e.at, before: e.before, after }] : []; }) };
}

/** Why the team in this workspace is left alone, or null. */
export async function problemIn(paseo: PaseoApi, workspaceId: string): Promise<Problem | null> {
  const team = await teamIn(paseo, workspaceId);
  return team?.problem ? { name: team.name, text: team.problem } : null;
}

const STATUS: Record<PaseoAgent["status"], Member["status"]> = { initializing: "starting", running: "working", idle: "idle", closed: "resting", error: "error" };

export async function readRoster(paseo: PaseoApi, workspaceId: string, approvals: Approvals, compactor: Compactor, watch: Watch, gates?: (board: Board) => Pick<Roster, "gates" | "skips">): Promise<Roster | null> {
  const team = await teamIn(paseo, workspaceId);
  if (!team?.board) return null;
  const { root, board } = team;
  const config = board.config();
  const local = board.local();
  const rows = board.rows().map((r) => ({ ...r, revision: workOf(board, r.id).revision }));
  const [open, closed] = [rows.filter((r) => !isClosedStatus(r.status)), rows.filter((r) => isClosedStatus(r.status))];
  const sizes = readSizes(root);
  const inactive = new Set(board.seats().filter(isInactive).map((s) => s.name));
  const changes = staffLog(board);
  const found: { agent: PaseoAgent; me: Identity }[] = [];
  const one = async (name: string, role: Member["role"], owns: string[], planned: string, id: string | undefined, about = "", seat?: SeatConfig): Promise<Member> => {
    const a = await agentOf(paseo, id);
    const file = join(board.team, "seats", name, "knowledge.jsonl");
    const { compacting, held, model, last } = compactor.view(root, id);
    const shrunk = last?.compacted && !last.first ? last.after : null;
    const mode = a?.availableModes?.find((m) => m.id === a.currentModeId)?.label ?? null;
    if (a) found.push({ agent: a, me: { root, role, seat: name } });
    const contextUsed = shrunk ?? a?.lastUsage?.contextWindowUsedTokens ?? sizes[name]?.used ?? null;
    const provider = a?.provider ?? planned.split("/")[0];
    const at = a ? ownModel(compactor, root, a) : planned.slice(planned.indexOf("/") + 1), session = a && sessionOf(a);
    const shorten = inactive.has(name) ? undefined : provider === "claude" ? claudeShortenOf(root, name, at, session) : shortenOf(root, name, at, session);
    // The next look at the chat brings it, once the chat is idle.
    if (shorten && "claude" in shorten && a && !a.archivedAt && windowOf(a) !== shorten.claude.window) Object.assign(shorten.claude, { waits: true });
    const perm = entryOf(root, name), mine = perm.choice?.provider === provider ? perm.choice : undefined;
    // Off only where the chat already is: until then Capsule's rules hold.
    const off = !!mine && (!a || !!free(root, name, a, hasClaudeRules(a)));
    const said = (m: { mode: string; label: string }) => ({ mode: m.mode, label: m.label });
    const permissions = mine || perm.pending || perm.failed || perm.ask ? { permissions: { ...(mine ? { chosen: said(mine) } : {}), ...(perm.pending ? { pending: true } : {}), ...(perm.failed ? { failed: true } : {}), ...(perm.ask ? { ask: said(perm.ask) } : {}) } } : {};
    return {
      name, role, owns, ...(seat?.kind === "product" ? { kind: "product" as const } : {}), about, shorten, agentId: a?.id ?? null, status: inactive.has(name) ? "inactive" : !a ? "not started" : a.archivedAt ? "archived" : compacting ? "compacting" : STATUS[a.status],
      model: a?.model ? `${a.provider}/${model ?? a.model}` : planned, mode, autoAccept: a && !off ? autoAccepts(a) : false, sight: off ? "mode" : sightOf(a?.provider ?? planned.split("/")[0], a), ...permissions,
      contextUsed, contextMax: a?.lastUsage?.contextWindowMaxTokens ?? sizes[name]?.max ?? null,
      // Read only where it decides what the card offers.
      cacheExpired: !!a && (contextUsed ?? 0) >= COMPACT.cold && (contextUsed ?? 0) < (shorten?.at ?? COMPACT.warm) && compactor.cacheExpired(a),
      knowledge: existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0,
      lastCompaction: last, held, trouble: watch.view(board, root, name, a), newInstructions: !!a && !a.archivedAt && news(board, { root, role, seat: name }, a.id)?.onlyWork === false,
      ...(seat ? { subject: seat.subject ?? "", skills: skillsOf(board, "seat", name) } : {}),
      ...(seat?.deactivating && !inactive.has(name) ? { deactivating: busy(board, name).join(", ") || "its turn to end" } : {}),
      ...(seat?.copyOf ? { copy: { of: seat.copyOf, assignment: board.copies()[name]?.assignment ?? "" } } : seat ? { brings_work: seat.brings_work === true,
        ...(a && !a.archivedAt && !inactive.has(name) && chatDue(board, name, a.id) ? { brings_work_due: true } : {}) } : {}),
      ...(inactive.has(name) ? { inactiveSince: changes.find((c) => c.member === name && c.action === "deactivate")?.at } : {}),
    };
  };
  const members = await Promise.all([
    one("supervisor", "supervisor", [], config.models?.supervisor ?? "", local.supervisor),
    ...board.seats().map((s) => one(s.name, "seat", s.owns ?? [], s.model ?? "", local.seats?.[s.name], aboutText(s.about), s)),
  ]);
  const { found: request, wrote } = await lastAsked(paseo, await agentOf(paseo, local.supervisor));
  const newest = changes[0];
  const waits = await forRoster(paseo, board);
  // Without a look in between, a standstill may be over already.
  const moving = members.some((m) => m.status === "working" || m.status === "starting" || m.status === "compacting");
  // Rows closed before the order was recorded come before the others, as their rows stand.
  const order = (local.closed_order as string[] | undefined) ?? [];
  const finished = [...closed].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).slice(-8).reverse();
  const asked = exchanges(board, [...open.map((r) => ({ id: r.id, closed: false })), ...finished.map((r) => ({ id: r.id, closed: true }))]);
  const withQuestions = <T extends { id: string }>(r: T) => (asked.has(r.id) ? { ...r, questions: asked.get(r.id) } : r);
  const withClone = async <T extends { id: string }>(r: T) => {
    const gone = local.gone_clones?.[r.id];
    if (!gone) return r;
    // Only a chat that Paseo still knows is offered: an archived one opens, a deleted one does not.
    const chat = (await agentOf(paseo, gone.agent))?.id;
    return { ...r, clone: { of: gone.of, ...(chat ? { chat } : {}) } };
  };
  return {
    server: { version, updated }, ...gates?.(board), workspaceId, root, name: config.team.name, backup: backupOf(board), members, requests: approvals.pending(root), standing: standingOf(board), audit: approvals.audit(root), boundaries: boundaries(board),
    afterClose: waitsAfterClose(board) ? "wait" : "continue", interrupted: watch.interrupted(board, root, found),
    deciding: decidesState(root), judged: approvals.judgedBySupervisor(root),
    asked: request ?? { text: config.team.goal ?? "", at: null },
    staffed: newest && (!wrote || newest.at > wrote) ? { line: newest.line, at: newest.at } : null,
    question: waits.question, still: waits.still && !moving && !approvals.pending(root, true).length ? { text: waits.still.text, at: new Date(waits.still.since).toISOString() } : null,
    open: open.map(withQuestions), finished: await Promise.all(finished.map(withQuestions).map(withClone)), finishedCount: closed.length, problems: board.check(), skillProblems: skillProblems(board).length,
  };
}
