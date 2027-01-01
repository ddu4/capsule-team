// The four tools. Paseo tells each handler who is calling; the handlers check role and team themselves.
import type { AgentToolContext, AgentToolDefinition } from "@getpaseo/plugin/server";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { realpathSync } from "node:fs";
import { COPY_NAME, isWaiting, staffedLine, waitingStatus } from "../shared/team.ts";
import { blockedBy, checkAfter, followed, heldOf, keepRequest, notDone, pendingOf, requestFile, settingUp, setWaiting, waitingFor, type Waiting } from "./waiting.ts";
import { z } from "zod";
import type { Approvals } from "./approvals.ts";
import { teamNow, noteImpact, uncommitted } from "./awareness.ts";
import { Decides } from "./decides.ts";
import { answers, CAUSES, causeEntries, otherSeat, record } from "./causes.ts";
import type { Compactor } from "./compaction.ts";
import { TYPES, isClosedStatus, type Board } from "./core/board.ts";
import { cloneModel, copyLabel, copyLimit, copyName, noRoom, registerCopy, removeCopy, sweepCopies } from "./copies.ts";
import { baseOf, commitsBy, commitsSince, elsewhere, headOf, UNKNOWN, unverifiable } from "./git.ts";
import { branchOf, land, landRefusal, markTree, mergingNow, prepareTree, treeBase } from "./trees.ts";
import { checksQuestion, claimOf, closeQuestion, noteRound, openMark, openSentence, startCount } from "./finish.ts";
import { askedOf, askOf, askSkip, backlogDone, blocking, blocksDespiteNone, NO_FINDINGS, keepFindings, saveMustFix, mustPoints, evidenced, NOT_SHOWN, authorDone, cancelGate, checkSeats, closeBlock, epoch, revert, reviewSkills, reviewsOf, settle, settledLine, settleGate, toLand, withdraw, findingsPath, gateLine, gatedNow, gateOf, notFixed, notReviewed, restart, setGate, subOf, unanswered, verdict, type Hand } from "./gates.ts";
import { envelope, header, NOT_THE_USER, reportMessage, type Depth } from "./instructions.ts";
import { seatTool } from "./tool-name.ts";
import { KINDS, leaks, saveReport, search, section, type Found } from "./knowledge.ts";
import { exactFile, own } from "./scope.ts";
import { checkGiven, editSkill, logChange, listSkills, planGive, restoreSkill } from "./skill-edit.ts";
import { markWorking, readStore as eventStore } from "./event-store.ts";
import { closeEvents, closeNamed, eventNumbers, lookupEvents, openEvents, requestNumbers, TRIGGER, TRIGGER_TOOL, triggerTool } from "./event-tools.ts";
import { find, installSkills, isJob, readSkill, skillLine, owedSkills, skillNews, skillUpdate } from "./skills.ts";
import { cancelNotice, followUpCut, leftAlone, stopWork } from "./stop.ts";
import { answersSent, ask, holdReport, sweep, takeBack, waitingFor as unansweredBy } from "./questions.ts";
import { askUser, given } from "./asks.ts";
import { isOpen } from "./events.ts";
import { answered, sending } from "./queue.ts";
import { passesOn } from "./origin.ts";
import { hearsEvents } from "./receivers.ts";
import { readPage } from "./timeline.ts";
import { PARTS, readStore, remember, unsaved } from "./supervisor.ts";
import { doneBy, everything, isBacklog, nextShown, split as backlogSplit } from "./backlog.ts";
import { bring, bringsWork, broughtBy, park, SIZES } from "./requests.ts";
import { busy, changeStaff, FROM_COPY, offDuty, settleStaff, tellSeat } from "./staff.ts";
import type { Models } from "./asked.ts";
import { addRule, handWrittenAfter, readRules, ruleLast, rulesBody, rulesChanged, saidByHand, saidIn } from "./team-rules.ts";
import { userMessage } from "./user-words.ts";
import { deliver, NotSent, agentOf, findTeam, identityOf, paseoLocal, setExtraFiles, setWork, unreported, workOf, type Identity } from "./team.ts";
import { askAgain, news, told } from "./told.ts";
import { pageText, teamPage } from "./page.ts";
import { usedLine } from "./used.ts";
import { usedOf } from "./numbers.ts";
import { budgetLine, budgetStops, upToDate } from "./budget.ts";
import type { Watch } from "./watch.ts";
import { acted, attach, noteChanges, noteReport } from "./signals.ts";

type Caller = { me: Identity; board: Board };
function caller({ agent }: AgentToolContext, role?: Identity["role"]): Caller {
  const me = identityOf(agent.metadata);
  const team = me && findTeam(me.root);
  if (team?.problem) throw new Error(`${team.problem} Tell the user, and do not change anything in .team yourself.`);
  const board = team?.board;
  if (!me || !board) throw new Error("You are not a member of a Capsule team.");
  const local = board.local();
  if ((me.role === "supervisor" ? local.supervisor : local.seats?.[me.seat]) !== agent.id) throw new Error("You have been replaced on this team. Stop working on it.");
  if (role && me.role !== role) throw new Error(role === "supervisor" ? "Only the supervisor can do this." : "Only a seat can do this.");
  // After an update, before a message can name a skill that is no longer shipped.
  installSkills(board);
  return { me, board };
}
const stillMerging = (id: string) => `git is still merging the work of ${id} into the main folder, so ${id} takes nothing else until that has ended.`;
const row = (board: Board, id: string) => {
  const found = board.rows().find((r) => r.id === id);
  if (!found) throw new Error(`There is no assignment ${id}.`);
  return found;
};
// "The user approved", "approved by the user", "user approval", and close variants.
const CLAIM = /\b(user|human)\b(?:'s)?\s+(?:(?:has|have|had|already|explicitly|just|also|now|only)\s+)*(?:approv|authori[sz]|okay|ok'?d|sign(?:ed)? off|consent|gave (?:permission|approval|consent)|granted|permitted|allowed)|\b(?:approv\w*|authori[sz]\w*|permission|consent|sign-?off|go-ahead)\s+(?:\w+\s+)?(?:by|from|of)\s+the\s+(?:user|human)\b|\b(?:user|human)(?:'s)?[- ](?:explicit\s+)?(?:approv|permission|consent|authori[sz])/i;
const flat = (s: string) => s.toLowerCase().replace(/[\s"'“”‘’`]+/g, " ").trim().replace(/[\s.!?,;:]+$/, "");
type Said = { text: string; at: number };
const chat = (paseo: AgentToolContext["paseo"], board: Board) => paseo.agents.ref(board.local().supervisor!).timeline;
/** Messages that neither Capsule nor another agent sent. */
const byUser = (entries: readonly { item: { type: string; text?: string }; timestamp: string }[]): Said[] =>
  entries.flatMap(({ item, timestamp }) => (item.type === "user_message" && !NOT_THE_USER.test(item.text!) ? [{ text: item.text!, at: Date.parse(timestamp) || 0 }] : []));
/** The goal and what was asked first: the user's, without a time of their own. */
function startedWith(board: Board): Said[] {
  const first = paseoLocal(board)?.first_task;
  return [board.config().team.goal ?? "", ...(first ? [first] : [])].map((text) => ({ text, at: 0 }));
}
/** The goal and what the user wrote to the supervisor in the recent chat, oldest first, with when each arrived (0: not known). */
async function userSaid(paseo: AgentToolContext["paseo"], board: Board): Promise<Said[]> {
  const page = await readPage(chat(paseo, board), { direction: "tail", limit: 500 });
  return [...startedWith(board), ...byUser(page.entries)];
}
const OLDER_PAGES = 40, OLDER_MS = 20_000;
/** How Paseo ends a text it keeps only the start of. */
const CUT = /…\[truncated \d+(\.\d+)? (B|KB|MB)\]$/;
/** Ends a wait that Paseo cannot be told to give up: after `ms`, or when the call is cancelled. */
function giveUp(ms: number, signal?: AbortSignal) {
  let end = () => {};
  const stopped = new Promise<"stopped">((resolve) => {
    const stop = () => resolve("stopped");
    const timer = setTimeout(stop, ms);
    signal?.addEventListener("abort", stop, { once: true });
    end = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
    if (signal?.aborted) stop();
  });
  return { stopped, end };
}
/**
 * The newest message of the user that says `quote`, however long ago. Only for a decision to be saved: an approval or a rule that is quoted from long ago would act again now.
 * `unread`: why the search ended before the start of the chat, so that the user may well have written it.
 */
async function findSaid(paseo: AgentToolContext["paseo"], board: Board, quote: string, signal?: AbortSignal): Promise<{ message?: Said; long?: boolean; unread?: string }> {
  const timeline = chat(paseo, board), has = (m: Said) => saidIn(m.text, quote) !== undefined;
  let page = await readPage(timeline, { direction: "tail", limit: 500 });
  let theirs = byUser(page.entries);
  let message = [...startedWith(board), ...theirs].findLast(has);
  if (message) return { message };
  let cut = theirs.some((m) => CUT.test(m.text));
  // One deadline for all older pages: each read alone may take Paseo a minute.
  const late = giveUp(OLDER_MS, signal);
  try {
    for (let read = 0; page.hasOlder; read++) {
      if (read === OLDER_PAGES) return { unread: `Capsule looked through the last ${(OLDER_PAGES + 1) * 500} entries of this chat and no further` };
      const older = page.startCursor && await Promise.race([late.stopped, readPage(timeline, { direction: "before", cursor: page.startCursor, limit: 500 }).catch(() => null)]);
      if (older === "stopped") return { unread: `Capsule looked further back for ${OLDER_MS / 1000} seconds and did not reach the start of this chat` };
      if (!older || older.reset) return { unread: "the older part of this chat could not be read just now" };
      page = older;
      theirs = byUser(page.entries);
      message = theirs.findLast(has);
      if (message) return { message, long: true };
      cut ||= theirs.some((m) => CUT.test(m.text));
    }
  } finally {
    late.end();
  }
  return { unread: cut ? "Paseo keeps only the start of a long message of the user, so this chat could not be searched completely" : undefined };
}
const userTexts = async (paseo: AgentToolContext["paseo"], board: Board) => (await userSaid(paseo, board)).map((m) => m.text);
async function userWrote(paseo: AgentToolContext["paseo"], board: Board, quote: string): Promise<boolean> {
  if (!/[\p{L}\p{N}]/u.test(flat(quote))) return false;
  if (flat(board.config().team.goal ?? "").includes(flat(quote))) return true;
  return (await userTexts(paseo, board)).some((t) => flat(t).includes(flat(quote)));
}
const RULES_MAX = 20, RULE_CHARS = 600;
const WHOLE = 4_000, SHOWN = 600;
/** The message a quote was found in, for the supervisor to judge what the quote means: code cannot. */
function around(message: string, quote: string, ifChanged = "replace the item now"): string {
  let shown = message;
  if (message.length > WHOLE) {
    // Around the first and the last place the quote stands, so that a repeated one does not bring all that is between.
    const [a, b] = [message.indexOf(quote), message.lastIndexOf(quote)].map((at) => [Math.max(at - SHOWN, 0), Math.min(at + quote.length + SHOWN, message.length)]);
    const parts = b[0] <= a[1] ? [[a[0], b[1]]] : [a, b];
    shown = `${parts[0][0] ? "…" : ""}${parts.map(([from, to]) => message.slice(from, to)).join("\n…\n")}${parts.at(-1)![1] < message.length ? "…" : ""}`;
  }
  return `The message it is from${shown !== message ? " (shortened: only what is near the quote)" : ""}:\n"""\n${shown}\n"""\nIf this changes the meaning, ${ifChanged}.`;
}
const text = (s: string) => z.string().min(1).describe(s);
const tryOther = (board: Board, seat: string, name: string | undefined) => { try { return otherSeat(board, seat, name, "other_seat"); } catch { return null; } };
/** After a cancel: stops the work of the author and of a reviewer or check seat on it, and says what was done. The first of `targets` is the assignment itself. */
async function stopAll(compactor: Compactor, paseo: AgentToolContext["paseo"], board: Board, root: string, targets: readonly { id: string; seat: string; open: boolean }[], extra: readonly string[]): Promise<string> {
  const [first] = targets, said: string[] = [];
  for (const t of targets) {
    const agent = await agentOf(paseo, board.local().seats?.[t.seat]);
    if (!agent || agent.archivedAt) continue;
    const others = unreported(board, t.seat).map((r) => r.id).filter((id) => id !== t.id);
    const what = t === first ? t.id : `${first.id}, so your ${t.id} for it is not needed any more`;
    try {
      const { works: stopped, stays, unchecked } = await stopWork(paseo, compactor, agent.id, t.open && agent.status === "running", t.id, others, cancelNotice(t.seat, t.id, what, others));
      // A clone ends with its assignment: there is nothing to advise about its turn or its queue.
      if (board.copies()[t.seat]) continue;
      if (unchecked) said.push(`${t.seat}'s queue could not be checked: a message about ${t.id} may still reach it.`);
      if (stays) said.push(`A message about ${t.id} still waits for ${t.seat}: ${stays === "mixed" ? "it also carries something else, so it was not taken back" : "taking it back failed"}.`);
      if (stopped === "user" || stopped === "unread" || stopped === "unknown") said.push(leftAlone(t.seat, t.id, stopped, others));
      if (stopped !== true) continue;
      said.push(`${t.seat}'s turn was interrupted.${agent.pendingPermissions.length ? ` It was waiting for the user's answer to a request, which the interrupt drops: tell the user.` : ""}`);
    } catch (e) {
      console.error("[capsule] the member could not be stopped:", e);
      said.push(`${t.seat} could not be told to stop.`);
    }
  }
  const files = first?.open && !board.copies()[first.seat] ? uncommitted(board, root, first.seat, extra) : [];
  if (files.length) said.push(`Not committed in ${first.seat}'s files, left as they are: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}.`);
  return said.map((s) => ` ${s}`).join("");
}
/** The answer of assign or close, with the signals that are due at its end. */
function withNoticed(board: Board, root: string, text: string) {
  const noticed = attach(board, root);
  noticed.sent();
  return noticed.text ? `${text}\n\n${noticed.text}` : text;
}
/** Every text in the input as it was written, not as JSON escapes it. */
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const READ = "done: read";
const NOT_GIVEN = "not given";
/** A list that a seat may give as plain text, one item per entry or as one block. */
const some = <T>(v: string | readonly (string | T)[] | undefined, one: (s: string) => T): T[] => (typeof v === "string" ? [v] : v ?? []).map((x) => (typeof x === "string" ? one(x.trim()) : x)).filter((x) => x !== undefined && (typeof x !== "object" || Object.values(x as object).some((y) => y)));
const STATUSES = ["done", "blocked", "needs_input", "error"] as const;
// What may follow a done word: whole success phrases, not single positive words ("no tests passed" is none of them).
const DETAIL = /^(?:_?(?:all_)?(?:tests?_|checks?_)?(?:pass(?:es|ed|ing)?|green|good|fine|ok|complete[d]?|fixed|fixes)|_?with_(?:minor_)?(?:notes?|nits?|comments)|_?no_(?:issues|findings|problems|blockers)|_?successfully|_?and_ready|_?ready(?:_to_(?:merge|ship))?|_?to_(?:merge|ship)|_?and_(?:merge|ship))+$/;
const statusOf = (v: string | undefined, question?: string): (typeof STATUSES)[number] => {
  const t = (v ?? "").toLowerCase().replace(/[\s-]+/g, "_");
  if (!t) return question?.trim() ? "needs_input" : "done";
  if ((STATUSES as readonly string[]).includes(t)) return t as (typeof STATUSES)[number];
  // Only a plain word for finished work is done; any other word ("in progress", "not done", "pending") is not a pass.
  const words = t.replace(/[^\w]+/g, "_").replace(/^_|_$/g, "");
  const DONE = /^(done|complete[d]?|finished|pass(ed)?|ok|success(ful)?(ly)?|completed_successfully|ready|approved|reviewed|no_findings|fixed|lgtm|all_done)$/;
  // A done word first, then only plain detail ("done - all tests pass", "approved with notes"); any sign of unfinished work keeps it blocked.
  // A done word, then at most plain success detail ("done - all tests pass", "approved with notes"); anything else after it is not a pass.
  const [head, ...rest] = words.split("_");
  if (DONE.test(words) || (/^(done|complete[d]?|finished|fixed|approved|lgtm|passed|all)$/.test(head) && (!rest.length || DETAIL.test(`_${rest.join("_")}`)))) return "done";
  return /need|input|question/.test(t) ? "needs_input" : /err|fail|broke/.test(t) ? "error" : "blocked";
};

const real = (v: string | string[] | undefined) => some(v, (x) => x).filter((x) => !NO_FINDINGS.test(x)).join("; ");
/** Reports already asked how their points were shown. Not stored: after a restart a reviewer is asked once more. */
const askedShown = new Set<string>();
/** What a pass shows of a reviewer\'s report: cut parts are marked, and the full text is linked. */
const excerpt = (result: string, n: number, checks: string | undefined, m: number, file: string) => `${result.length > n ? `${result.slice(0, n)}… (cut)` : result}${checks ? ` Checks: ${checks.length > m ? `${checks.slice(0, m)}… (cut)` : checks}` : ""} [full report: ${file}]`;
const MAX_TEXT = 4000, MAX_LIST = 10; // longer reports are shortened in the message and the knowledge, never refused
const ACCEPT_MAX = 8, EXTRA_MAX = 12;
const OPEN_SHOWN = 6; // the reply stays short however long the board gets
export function lookupText(board: Board, query: string, found: Found, newer = false): string {
  const { items, total, note, max } = found;
  const more = total > items.length ? `, ${total - items.length} more ${query.trim() ? "match" : "exist"}: raise limit, or be more specific` : "";
  const rows = board.open().map((r) => `${r.id} ${r.seat} [${r.status}]: ${r.summary}`).map((r) => (r.length > 190 ? `${r.slice(0, 189)}…` : r));
  const open = [...rows.slice(0, OPEN_SHOWN), ...(rows.length > OPEN_SHOWN ? [`and ${rows.length - OPEN_SHOWN} more open: see the board`] : [])];
  const reply = `Knowledge (${items.length}${more}):\n${items.join("\n") || "nothing matches"}${note ? `\n${note}` : ""}\n\nOpen assignments:\n${open.join("\n") || "none"}${newer ? "\n\nA newer message for you is waiting: end your turn to read it before a long run." : ""}`;
  // Too long all the same: fewer items, and the count says how many are missing.
  return max && reply.length > max && items.length > 1 ? lookupText(board, query, { ...found, items: items.slice(0, -1) }, newer) : reply;
}

/** What close shows of the backlog: how much there is, and five entries to decide on. */
/** The assignment takes the events on; a backlog entry that held a member's request is done by it. */
function takeOn(board: Board, root: string, events: number[], id: string, waits = false) {
  const held = new Set(eventStore(root).events.filter((e) => events.includes(e.n) && e.parkedIn).map((e) => e.parkedIn!));
  markWorking(root, events, id, waits);
  for (const item of held) {
    try { remember(board, { id: item, doneBy: id }); } catch (e) { console.error(`[capsule] the backlog entry ${item} was not marked:`, e); }
  }
}

function backlogText(board: Board): string {
  const { items, problem } = readStore(board);
  if (problem) return `\n${problem} The backlog is not shown, and nothing can be saved there until that line is repaired.`;
  const { waiting, started } = backlogSplit(board, items);
  const total = waiting.length + started.length;
  if (!total) return "\n0 on the backlog.";
  const five = nextShown(board, waiting);
  const head = [
    `${total} on the backlog${started.length ? `, ${started.length} of them being done` : ""}.`,
    five.length ? `Leave each, or remember its id with done_by or drop.${waiting.length > five.length ? " Others come at later closes; all: lookup, seat supervisor." : ""}` : "",
    skillLine(board, "split-work"),
  ].filter(Boolean).join(" ");
  return `\n${[head, ...five.map((i) => `- ${i.id} ${i.statement}`)].join("\n")}`;
}

export function teamTools(approvals: Approvals, compactor: Compactor, watch?: Watch): Record<Identity["role"], AgentToolDefinition[]> & { /** Only for a member that may bring in work. */ bringer: AgentToolDefinition; /** Only for a supervisor whose team lets it decide. */ decider: AgentToolDefinition } {
  /** Whether what the caller's turn says passes on text of a locked one. Where that cannot be told, it does. */
  const passes = async (ctx: AgentToolContext, root: string) => {
    if (!hearsEvents(root)) return false;
    const lock = await approvals.origins.lockOf(ctx.paseo, ctx.agent.id);
    return passesOn(lock) || !!lock?.unsure;
  };
  const ASSIGN = z.object({
      seat: text("Seat name"),
      summary: z.string().optional().describe("One line for the board; default: start of ask"),
      ask: text("Wanted outcome, and what the seat needs to know"),
      acceptance: z.array(z.string()).default([]).describe("Checks the seat can run or show"),
      context: z.string().optional().describe("Relevant facts, file paths and knowledge ids from lookup"),
      extra_files: z.array(z.string()).default([]).describe("Files outside its folders that it may change until you close this. No folders, globs or deletes"),
      user_quote: z.string().min(3).optional().describe("If the user approved or decided something: their exact words from goal or chat"),
      type: z.enum(TYPES).optional().describe("Default task. consult, review and incident change no files; fyi needs no report"),
      depth: z.enum(["quick", "verified"]).optional().describe("Default quick. verified: every claim in the report needs its source"),
      review: z.string().optional().describe("Seat that reviews before you get the report"),
      check: z.string().optional().describe("Seat that checks after the review. Neither can be dropped"),
      skills: z.array(z.string()).optional().describe("Skills to use: names you were told of"),
      follow_up: z.string().optional().describe("Id (A-001) to continue instead of a new one. Type and depth stay unless set"),
      now: z.boolean().optional().describe("With follow_up: interrupt the seat's turn. Only if it hangs or works on something outdated, as the running step is lost. Not for progress"),
      clone: z.boolean().optional().describe("A new clone of the seat does it: one assignment, changes no product files"),
      worktree: z.boolean().optional().describe("With clone: own git worktree, to change files"),
      model: z.string().optional().describe("With clone: a model the user allows. Default: the member's"),
      after: z.array(z.string()).optional().describe("Start once these are closed. follow_up of a waiting one adds to it; [] starts it now"),
      events: z.array(z.string()).optional().describe('["E-7"]: events it deals with'),
      // Another name for clone, which running chats may send.
      copy: z.boolean().optional(),
      of: z.string().optional().describe("Earlier assignment this fixes, reviews or tests"),
      cause: z.enum(CAUSES).optional().describe("With follow_up: why it goes back. other_seat: another seat's part was wrong, missing or late. seat_mistake: its own work falls short. unclear_request: your request was incomplete. new_request (default): you want more. answer: only the answer it asked for"),
      other_seat: z.string().optional().describe("With cause other_seat: whose part it was"),
      what_was_wrong: z.string().optional().describe("With other_seat: what was wrong, one line"),
    });
  type Given = z.infer<typeof ASSIGN>;
  const assignNow = defineAgentTool({
    name: "assign",
    description: "Supervisor: give one seat one assignment, or continue one with follow_up. It starts by itself and reports in a message.",
    input: ASSIGN,
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "supervisor");
      const id = a.follow_up?.trim().toUpperCase(), entry = id ? heldOf(board, id) : undefined;
      if (!id || !entry) {
        if (a.follow_up && a.after?.length) throw new Error(`after is for an assignment that has not started, and ${a.follow_up} has.`);
        return give(a, ctx.paseo, me, board);
      }
      if (row(board, id).seat !== a.seat) throw new Error(`${id} belongs to ${row(board, id).seat}.`);
      // What the call leaves out stays as it was; its text and lists are added to those asked before.
      const old = entry.args as typeof a, now = a.after?.length === 0;
      const given = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)));
      const ask = a.ask.trim() === old.ask.trim() ? old.ask : `${old.ask}\nAdded: ${a.ask}`;
      const union = <T>(x: readonly T[] = [], y: readonly T[] = []) => [...new Set([...x, ...y])];
      const acceptance = union(old.acceptance?.map((c) => c.trim()), a.acceptance.map((c) => c.trim()));
      const file = (f: string) => exactFile(realpathSync(me.root), f);
      const extra_files = union(old.extra_files?.map(file), a.extra_files.map(file));
      // The earlier ones may have been closed meanwhile; those the call adds must be open.
      const before = old.events?.length ? eventNumbers(old.events.join(",")) ?? [] : [];
      const fresh = (a.events ?? []).filter((e) => !eventNumbers(e)?.every((n) => before.includes(n)));
      const events = union(before, fresh.length ? openEvents(me.root, fresh) : []).map((n) => `E-${n}`);
      return claimed(board, id, () => give({ ...old, ...given, ask, acceptance, extra_files, ...(events.length ? { events } : {}), follow_up: undefined }, ctx.paseo, me, board, { id, entry, now, named: a.after !== undefined }));
    },
  });

  /** Starts under way, so that nothing starts a waiting assignment twice. */
  const startingNow = new Set<string>();
  async function claimed<T>(board: Board, id: string, run: () => Promise<T>): Promise<T> {
    const key = `${board.team}\0${id}`;
    if (startingNow.has(key)) throw new Error(`${id} is being started right now. Look at the board and decide again.`);
    startingNow.add(key);
    try { return await run(); } finally { startingNow.delete(key); }
  }
  /** `id`: the assignment it is already, which waits. `now`: start it whatever it waits for. `named`: the call says `after`. `auto`: Capsule starts it, not a call. */
  type Held = { id: string; entry: Waiting; now?: boolean; named?: boolean; auto?: boolean };

  async function give(a: Given, paseo: AgentToolContext["paseo"], me: { root: string }, board: Board, held?: Held): Promise<{ text: string }> {
      const ctx = { paseo };
      let seat = board.seats().find((s) => s.name === a.seat);
      if (!seat && COPY_NAME.test(a.seat)) throw new Error(`There is no clone ${a.seat} any more: a clone ends with its assignment. Give a new assignment, with of, to a member or with clone to a new one.`);
      const clone = a.clone || a.copy;
      if (!seat) throw new Error(`There is no seat '${a.seat}'. Seats: ${board.members().map((s) => s.name).join(", ")}.`);
      const off = offDuty(seat);
      // A member that is deactivating still finishes the work that keeps it so. An open fyi does not.
      if (off && !(off === "deactivating" && a.follow_up && busy(board, a.seat).includes(a.follow_up))) throw new Error(`${a.seat} is ${off} and gets nothing new. Activate it with staff, or give this to another member.`);
      if (a.follow_up && row(board, a.follow_up).seat !== a.seat) throw new Error(`${a.follow_up} belongs to ${row(board, a.follow_up).seat}.`);
      if (a.follow_up && /^cancelled/.test(row(board, a.follow_up).status)) throw new Error(`${a.follow_up} was cancelled and stays so. Open a new assignment.`);
      if (a.now && !a.follow_up) throw new Error("now interrupts for a follow-up: name the assignment in follow_up.");
      if (!held?.auto && a.events?.length && (a.type ?? (a.follow_up ? row(board, a.follow_up).type : "task")) === "fyi") throw new Error("An fyi settles no event: it closes once read. Give events with a task, or close E-n.");
      if (seat.copyOf && !clone && board.copies()[a.seat]?.assignment !== a.follow_up) throw new Error(`${a.seat} is a clone of ${seat.copyOf} and takes only its own assignment, ${board.copies()[a.seat]?.assignment}.`);
      if (seat.copyOf && a.follow_up && isClosedStatus(row(board, a.follow_up).status)) throw new Error(`${a.follow_up} is closed, so ${a.seat} is gone. Give a new assignment, with of: ${a.follow_up}.`);
      if (clone) {
        if (seat.copyOf) throw new Error(`${a.seat} is a clone, and a clone has no clone. Name the member.`);
        if (a.follow_up) throw new Error("clone starts a new assignment. To continue one that a clone has, give follow_up with the clone's name as seat, without clone.");
      }
      if (a.worktree && !clone && !(seat.copyOf && board.copies()[a.seat]?.into)) throw new Error("worktree goes with clone: a member works in the main folder.");
      if (a.worktree && clone && (a.type ?? "task") !== "task") throw new Error(`A worktree is for a task that changes files; ${a.type} changes none.`);
      // Refused now, also for one that waits: the start looks again.
      const into = clone && a.worktree ? treeBase(board) : undefined;
      const tree = clone ? !!a.worktree : !!board.copies()[a.seat]?.into;
      if ((clone || seat.copyOf) && (a.type === "fyi" || (a.extra_files.length && !tree))) throw new Error(`A clone changes no product files and reports: ${a.type === "fyi" ? "an fyi" : "extra_files"} cannot go to one.`);
      if (a.model?.trim() && !clone) throw new Error("model is only for a new clone (with clone: true). A member's model is not changed by assign: use staff.");
      const other = a.follow_up && a.cause === "other_seat" ? tryOther(board, a.seat, a.other_seat) : null;
      const cause = a.cause === "other_seat" && !other ? "new_request" : a.cause ?? "new_request";
      const summary = (a.summary?.trim() || a.ask.split("\n")[0]).slice(0, 120);
      const ep0 = a.follow_up ? epoch(board, a.follow_up) : 0;
      const after = a.after?.length ? checkAfter(board, a.after, held?.id) : held?.entry.after ?? [];
      // One that waited may have events that were closed meanwhile; they are left alone at the start.
      const events = !a.events?.length ? [] : held ? eventNumbers(a.events.join(",")) ?? [] : openEvents(me.root, a.events);
      // A quote that was checked when the assignment was given to wait is not checked again.
      const checked = !!held && a.user_quote === held.entry.args.user_quote;
      const quotedIn = checked ? held.entry.quotedIn : a.user_quote ? broughtBy(me.root, events, a.user_quote) : undefined;
      if (a.user_quote && !checked && !quotedIn && !(await answered(userWrote(ctx.paseo, board, a.user_quote)))) throw new Error("user_quote is not in the goal or in a message the user wrote to you, nor in the marked words of a request in events. Quote exactly, or leave it out and say that this is your own decision.");
      if (a.follow_up && (/^cancelled/.test(row(board, a.follow_up).status) || epoch(board, a.follow_up) !== ep0)) throw new Error(`${a.follow_up} was cancelled or changed while this was checked. Look at the board and decide again.`);
      const hints: string[] = [];
      if (!a.user_quote && CLAIM.test(`${summary}\n${a.ask}\n${a.acceptance.join("\n")}\n${a.context ?? ""}`)) hints.push("The text says that the user approved something. Without user_quote the seat takes it as your own decision; if the user wrote it, send a follow_up with their exact words in user_quote");
      const asked = a.acceptance;
      if (a.acceptance.length > ACCEPT_MAX) { a.acceptance = [...a.acceptance.slice(0, ACCEPT_MAX - 1), a.acceptance.slice(ACCEPT_MAX - 1).join("; ")]; hints.push(`acceptance had more than ${ACCEPT_MAX} checks: the last ones are joined into check ${ACCEPT_MAX}`); }
      if (a.extra_files.length > EXTRA_MAX) { hints.push(`only the first ${EXTRA_MAX} of ${a.extra_files.length} extra_files are allowed (not allowed: ${a.extra_files.slice(EXTRA_MAX).join(", ")}); follow up for the rest once it runs`); a.extra_files = a.extra_files.slice(0, EXTRA_MAX); }
      // An empty job adds nothing, so it is not missed either.
      const unknown = (a.skills ?? []).filter((n) => !isJob(n.trim()) && !readSkill(board, n.trim())?.found);
      if (unknown.length) hints.push(`Capsule finds no skill ${unknown.join(", ")}; the seat was told to use it only if it has it`);
      const runs = clone ? await cloneModel({ paseo: ctx.paseo, compactor }, board, seat, a.model) : undefined;
      if (held && !isWaiting(row(board, held.id).status)) throw new Error(`${held.id} was changed or cancelled meanwhile. Look at the board and decide again.`);
      // Asked here, as a merge can begin while this call waits.
      if (a.follow_up && mergingNow(board) === a.follow_up) throw new Error(`Not sent: ${stillMerging(a.follow_up)}`);
      // Where Paseo cannot say what a member left running, its chat is reopened between two pieces of work: this one waits for that.
      const first = !a.follow_up && !a.now && !clone && a.type !== "fyi" && !held?.auto && !held?.now && !notDone(board, after).length ? await watch?.reopen(ctx.paseo, me.root, a.seat) : undefined;
      const forChat = !!first || (!!held?.entry.chat && !held.named);
      const waits = Array.isArray(first) ? [...after, ...first] : after;
      const pending = held?.now ? [] : pendingOf(board, waits, forChat);
      // One that was stopped stays stopped, unless the call says anew what it waits for.
      const stopped = !!held?.entry.stopped && !held.named;
      // "busy": nothing of the board is open, but the member's chat cannot be reopened yet, as while its turn ends.
      if (pending.length || stopped || first === "busy") {
        // The author is the clone that the start will make.
        checkSeats(board, clone ? copyName(board, a.seat) : a.seat, a);
        if ((a.review || a.check) && a.type === "fyi") throw new Error("An fyi has no report to review.");
        const of = a.of?.trim() ? row(board, a.of.trim().toUpperCase()).id : undefined;
        for (const f of a.extra_files) exactFile(realpathSync(me.root), f);
        const id = held?.id ?? board.assign({ type: a.type ?? "task", seat: a.seat, summary });
        board.close(id, stopped ? row(board, id).status : waitingStatus(pending), { type: a.type, summary });
        setWaiting(board, id, { after: waits, args: { ...a, acceptance: asked, after: undefined, of }, ...(stopped ? { stopped } : {}), ...(forChat ? { chat: true } : {}), ...(quotedIn ? { quotedIn } : {}) });
        if (events.length) takeOn(board, me.root, events, id, true);
        acted(me.root, held ? "follow-up" : "new assignment", [id, of, a.seat]);
        given(board, held?.auto ? [] : [held?.id ?? "", of ?? "", ...events.map((n) => `E-${n}`)]);
        const then = stopped ? "stays stopped" : `waits for ${pending.join(", ") || `${a.seat}'s chat, which cannot be reopened yet,`} and starts by itself ${pending.length ? `once ${pending.length > 1 ? "those are" : "that is"} closed` : "after that"}${forChat && pending.length ? ` (${a.seat}'s chat is reopened first, for "May bring in work"; after: [] sends it now)` : forChat ? ` (for "May bring in work"; after: [] sends it now)` : ""}`;
        return { text: withNoticed(board, me.root, `${id} ${then}; ${a.seat} gets nothing now. To change it or start it now (after: []): assign follow_up ${id}. To drop it: close it as cancelled.${hints.length ? ` Note: ${hints.join(". ")}.` : ""}`) };
      }
      // From here to the clone's record nothing waits, so two calls cannot take one place.
      let copy: string | undefined;
      if (clone) {
        const full = noRoom(board);
        if (full) throw new Error(full);
        copy = copyName(board, a.seat);
      }
      checkSeats(board, copy ?? a.seat, a);
      if ((a.review || a.check) && a.type === "fyi") throw new Error("An fyi has no report to review.");
      const open = a.follow_up && board.open().some((r) => r.id === a.follow_up) ? paseoLocal(board)?.extra_files?.[a.follow_up] ?? [] : [];
      const scope = { seat: a.seat, owners: board.seats().map((s) => ({ name: s.name, owns: s.owns ?? [] })) };
      const extra = [...new Set([...open, ...a.extra_files.map((f) => exactFile(realpathSync(me.root), f)).filter((f) => !own(scope, f))])];
      const before = a.follow_up ? workOf(board, a.follow_up) : undefined;
      const type = a.type ?? (a.follow_up ? row(board, a.follow_up).type : "task");
      const depth: Depth = a.depth ?? before?.depth ?? "quick";
      const revision = before ? before.revision + 1 : 1;
      const about = before ? answers(board, a.follow_up!, before.revision) : 0;
      const of = a.follow_up ? undefined : a.of?.trim() ? row(board, a.of.trim().toUpperCase()).id : undefined;
      // What a waiting one goes back to if it is not sent: the request as asked, with what this call added.
      const kept = held && { ...held.entry, after, args: { ...a, acceptance: asked, after: undefined, of }, quotedIn };
      if (copy) {
        registerCopy(board, copy, a.seat, undefined, undefined, runs);
        a.seat = copy;
        seat = board.seats().find((s) => s.name === copy)!;
      }
      const context = [a.context, followed(board, after)].filter(Boolean).join("\n");
      const id = a.follow_up ?? held?.id ?? board.assign({ type: a.type ?? "task", seat: a.seat, summary });
      if (held) {
        // Saved before the start is marked, so that nothing is lost if it is cut short.
        keepRequest(board, id, { ...a, context, of, after: undefined, clone: undefined, copy: undefined, model: undefined, worktree: undefined });
        setWaiting(board, id, { ...kept!, starting: true });
        board.close(id, "open", { type, seat: a.seat, summary });
        // What it learns counts from its start.
        const known = board.knState(a.seat);
        board.updateLocal((l) => { delete l.kn_at?.[id]; if (known !== null) (l.kn_at ??= {})[id] = known; });
      }
      if (copy) registerCopy(board, copy, seat.copyOf!, id);
      if (copy && into) markTree(board, copy, into);
      const was = a.follow_up ? { row: row(board, id), extra: paseoLocal(board)?.extra_files?.[id] ?? [], reviews: reviewsOf(board, id).length } : undefined;
      if (a.follow_up) board.close(id, "open", { type });
      setWork(board, id, { revision, depth, base: before ? before.base : baseOf(me.root), ...(a.acceptance.length ? { agreed: a.acceptance.length } : before?.agreed ? { agreed: before.agreed } : {}) });
      startCount(board, me.root, a.seat);
      if (extra.length || a.follow_up) setExtraFiles(board, id, extra);
      const hand: Hand = { paseo: ctx.paseo, reported: approvals.reported, compactor };
      let leftover = "";
      const cloned = board.copies()[a.seat];
      // Before anything is sent: the worktree and its setup. Without them the clone does not start, and never in the main folder instead.
      if (cloned?.into && !cloned.ready) {
        try {
          const branch = await prepareTree(ctx.paseo, compactor, board, a.seat, id, a);
          if (branch) leftover = ` Branch ${branch} is left from an earlier try; look at it, then delete it if it holds nothing.`;
          if (!before) setWork(board, id, { ...workOf(board, id), base: baseOf(board.copies()[a.seat].worktree!) });
        } catch (e) {
          // The plugin is stopping: nothing is taken back here, as Paseo can no longer be reached. The next start does it and tells the supervisor.
          if (compactor.isStopped) throw new Error(`${id} has not started: Capsule is stopping. You are told once it runs again.`, { cause: e });
          // Cancelled or closed while the setup ran: that stands, and nothing is put back.
          if (isClosedStatus(row(board, id).status)) return ended(ctx.paseo, board, id);
          if (before) {
            setWork(board, id, before);
            setExtraFiles(board, id, was!.extra);
            board.close(id, was!.row.status, { type: was!.row.type });
          } else if (kept) await putBack(hand, board, id, kept);
          else { setExtraFiles(board, id, []); board.close(id, "cancelled: the clone could not be started"); await sweepCopies(ctx.paseo, board); }
          if (kept && isClosedStatus(row(board, id).status)) return ended(ctx.paseo, board, id);
          throw new Error(`${id} was not sent to ${a.seat}: ${(e as Error).message.replace(/\.$/, "")}.${before || kept ? "" : ` ${id} is recorded as cancelled.`}`, { cause: e });
        }
        if (isClosedStatus(row(board, id).status)) return ended(ctx.paseo, board, id);
      }
      const g0 = a.follow_up ? gateOf(board, id) : undefined;
      const marked0 = !!paseoLocal(board)?.gated?.[id];
      let ep: number | undefined, delivered = false;
      // Another assignment, a cancel or a failure of this one moved the epoch on, or ended the row: this send is outdated.
      const stale = () => ep !== undefined && (epoch(board, id) !== ep || /^cancelled/.test(row(board, id).status));
      try {
        const what = askOf(a.ask, a.acceptance);
        const gone = a.review || a.check ? setGate(board, id, a.seat, { review: a.review, check: a.check, what }) : a.follow_up ? restart(board, id, what) : undefined;
        ep = epoch(board, id);
        if (gone) await withdraw(hand, board, gone);
        if (stale()) return { text: `${id} was changed or cancelled while this was being sent. Nothing was sent; look at the board and decide again.` };
        const gate = gateOf(board, id);
        const now = teamNow(board, me.root, a.seat, id);
        const skills = !a.skills?.length && type === "review" ? reviewSkills(board, []) : [...new Set(a.skills ?? [])].slice(0, 4).map((n) => skillLine(board, n.trim())).filter(Boolean);
        const late = gone?.found?.length ? ` Findings on the earlier work that you have not seen yet: ${gone.found.join(", ")}. Answer each in your report.` : "";
        // Those that were closed while it waited are left out.
        const open = events.length ? new Set(eventStore(me.root).events.filter(isOpen).map((e) => e.n)) : undefined;
        const text = envelope({ id, revision, type, depth, seat: a.seat, ask: a.ask, acceptance: a.acceptance, extraFiles: extra, events: events.filter((n) => open!.has(n)).map((n) => `E-${n}`), context, userQuote: a.user_quote, quotedIn, gate: gate && `${gateLine(gate)}${late}`, skills, tool: seatTool(board, a.seat) });
        // News that is owed is added where the message is sent.
        const update = board.local().seats?.[a.seat] && !owedSkills(board, a.seat) ? skillUpdate(board, a.seat) : undefined;
        const member = a.now ? await answered(agentOf(ctx.paseo, board.local().seats?.[a.seat])) : undefined;
        const cutNote = a.now ? followUpCut(unreported(board, a.seat).map((r) => r.id).filter((x) => x !== id)) : undefined;
        const overtakes = a.now ? { id, waits: false, stayed: false } : undefined;
        const how = await deliver(ctx.paseo, board, seat, [text, now.text, update?.text].filter(Boolean).join("\n\n"), approvals.reported, compactor, cutNote, overtakes, () => (stale() ? "gone" : false));
        if (how === "not sent") return { text: `${id} was changed or cancelled while this was being sent. Nothing was sent; look at the board and decide again.` };
        delivered = true;
        if (stale()) { // sent, but it is outdated now: take it back where it waits
          const agent = board.local().seats?.[a.seat];
          if (agent) await compactor.drop(ctx.paseo, agent, (t) => t.startsWith("[type: ") && t.includes(header(id, revision)));
          return { text: `${id} was changed or cancelled while this was being sent; the message was taken back where it still waited.` };
        }
        now.sent();
        update?.sent();
        if (events.length) takeOn(board, me.root, events, id);
        record(board, { assignment: id, revision, seat: a.seat, cause: before ? cause : "first", other, line: other ? a.what_was_wrong ?? "" : "", by: "supervisor", about, of });
        acted(me.root, a.follow_up ? "follow-up" : "new assignment", [id, of, a.seat]);
        // What Capsule starts by itself is no decision of the supervisor.
        given(board, held?.auto ? [] : [a.follow_up ?? "", held?.id ?? "", of ?? "", ...events.map((n) => `E-${n}`)]);
        // A question asked in the round before is withdrawn now, not at the next look.
        if (before) await sweep({ paseo: ctx.paseo, compactor }, board).catch((e) => console.error("[capsule] questions were not withdrawn:", e));
        const dropped = how === "cut" && member?.pendingPermissions.length ? ` ${a.seat} was waiting for the user's answer to a request, which the interrupt drops: tell the user.` : "";
        const old = `${overtakes?.waits ? ` An older message about ${id} still waits for ${a.seat}, whole, and may reach it after this one; this one says that it holds where they differ.` : ""}${overtakes?.stayed ? ` Not all that waited about ${id} could be taken back: an older message may still reach ${a.seat} after this one.` : ""}`;
        // Behind a round that has not reported: that report is refused once the follow-up is recorded.
        const behind = !!was && was.row.status !== "reported" && (how === "queued" || how === "compacting");
        const coming = type === "fyi" ? "No report will come; it closes by itself once read."
          : behind ? "No report on the round before this will come (it would be refused), only one after this follow-up." : "Its report will arrive as a message.";
        const temporary = copy ? ` ${copy} is a temporary clone of ${seat.copyOf}, on ${seat.model}${seat.thinking ? ` with reasoning effort ${seat.thinking}` : ""}: it is gone when ${id} is closed or cancelled.${into ? ` It works in its own worktree, on branch ${board.copies()[copy]?.branch}; closing as done merges what passed its review.${leftover}` : ""}` : "";
        const waitsAs = how !== "compacting" ? "" : compactor.gated(board.local().seats?.[a.seat] ?? "") ? `is held for ${a.seat}: Capsule does not see its chat, so it is sent once it does, at the latest 10 minutes after its turn ends` : `is waiting for ${a.seat}, whose long history is compacted first`;
        const answer = `${id} ${how === "budget" ? `waits for ${a.seat}: the team's budget is used up, and nothing new starts until the user raises or restarts it. It is sent then; do not send it again` : waitsAs || (typeof how === "object" ? how.anew : how === "started" ? `started ${a.seat}` : how === "queued" ? `queued for ${a.seat}, which is still working` : how === "cut" ? `interrupted ${a.seat}'s turn and was delivered` : `sent to ${a.seat}`)}.${temporary}${dropped}${old} ${coming}${hints.length ? ` Note: ${hints.join(". ")}.` : ""}`;
        // With no call to answer, what was noticed stays for the next one.
        return { text: held?.auto ? answer : withNoticed(board, me.root, answer) };
      } catch (e) {
        // The supervisor has to know what is left of the call before it makes it again.
        const why = (e as Error).message.replace(/\.$/, ""), ref = `${id} r${revision}`;
        const fail = (text: string) => new Error(text, { cause: e });
        if (delivered) throw fail(`${ref} was sent to ${a.seat}, but what follows the send failed: ${why}. Do not send it again; look at the board.`);
        // Giving up on a call does not stop it: the message may still arrive, so nothing is taken back and no second send is invited.
        const unknown = !(e instanceof NotSent) && /did not answer within|may still|timed out|timeout|disconnect|connection closed|client (is )?closed/i.test(why);
        const failed = unknown ? `It is not known whether ${ref} reached ${a.seat}: ${why}.` : `${ref} was not sent to ${a.seat}: ${why}.`;
        if (stale()) throw fail(`${failed} ${id} was changed or cancelled meanwhile; look at the board.`);
        if (unknown) {
          if (events.length) takeOn(board, me.root, events, id);
          record(board, { assignment: id, revision, seat: a.seat, cause: before ? cause : "first", other, line: other ? a.what_was_wrong ?? "" : "", by: "supervisor", about, of });
          const gated = gateOf(board, id) ? ` Its gate starts over for r${revision}: an earlier pass, review or check does not count for it.` : "";
          const saved = held ? ` The request is in ${requestFile(id)}.` : "";
          throw fail(`${failed} It stays recorded, and ${id} is open.${gated}${saved} Do not call assign again before you have looked at ${a.seat}'s chat and queue. If it arrived, wait for the report. If it did not, send it with follow_up: ${id}${before ? "" : " (without follow_up you would open a second assignment)"}.`);
        }
        let left = "";
        try {
          if (before) {
            setWork(board, id, before);
            setExtraFiles(board, id, was!.extra);
            await revert(hand, board, id, g0, marked0);
            // A closed row may not take its old status back: the board then keeps it open.
            try { board.close(id, was!.row.status, { type: was!.row.type }); } catch { left = " The board now shows it as open."; }
          } else if (kept) await putBack(hand, board, id, kept);
          else { board.close(id, `cancelled: ${a.seat} could not be reached`); await cancelGate(hand, board, id); await sweepCopies(ctx.paseo, board); }
        } catch (undo) {
          throw fail(`${failed} Taking back what was recorded failed too (${(undo as Error).message}): look at the board before you call assign again.`);
        }
        if (kept && isClosedStatus(row(board, id).status)) throw fail(`${failed} ${id} was cancelled or closed meanwhile; that stands.`);
        throw fail(before
          ? `${failed} The follow-up is not recorded: ${id} stays at r${before.revision} with its review rounds as they were, so calling assign again counts once.${g0?.stage === "passed" ? " The pass it had still holds. A notice of it that still waited for you may have been taken back." : ""}${g0 && was!.reviews ? " The review or check that was under way for it is cancelled." : ""}${left}`
          : held ? `${failed} ${id} has not started.`
          : `${failed} ${id} is recorded as cancelled; calling assign again opens a new assignment.`);
      } finally {
        // A send that a stop of the plugin cut off stays marked, so the next start tells the supervisor.
        if (held && (delivered || !compactor.isStopped) && !isWaiting(row(board, id).status)) setWaiting(board, id, null);
      }
  }

  async function ended(paseo: AgentToolContext["paseo"], board: Board, id: string): Promise<{ text: string }> {
    setWaiting(board, id, null);
    await sweepCopies(paseo, board);
    return { text: `${id} was ${/^cancelled/.test(row(board, id).status) ? "cancelled" : "closed"} while its worktree was made. Nothing was sent.` };
  }

  /** Takes back the start of a waiting assignment: its row waits again, without gate, extra files or clone. */
  async function putBack(hand: Hand, board: Board, id: string, entry: Waiting) {
    await cancelGate(hand, board, id);
    setExtraFiles(board, id, []);
    const seat = row(board, id).seat, of = board.copies()[seat]?.of;
    if (of) await removeCopy(hand.paseo, board, seat);
    // Cancelled or closed while this was taken down: that stands.
    if (isClosedStatus(row(board, id).status)) return setWaiting(board, id, null);
    board.close(id, waitingStatus(entry.after), { seat: of ?? seat });
    setWaiting(board, id, { ...entry, starting: false });
  }

  // From its check to its send, so that who it goes to does not change in between.
  const assign: typeof assignNow = { ...assignNow, execute: async (a, ctx) => sending(caller(ctx, "supervisor").board.team, async () => assignNow.execute(a, ctx)) };

  /** Starts what waited only for what is closed now. `problems` is what only the supervisor can decide, told once. */
  async function advance(paseo: AgentToolContext["paseo"], board: Board, root: string): Promise<{ started: string[]; problems: string[] }> {
    const started: string[] = [], problems: string[] = [];
    // Nothing that waits is started while the budget is used up: it goes on waiting.
    await upToDate(root);
    if (budgetStops(root)) return { started, problems };
    for (const id of Object.keys(waitingFor(board))) {
      const key = `${board.team}\0${id}`;
      // One whose setup a stop cut short is taken back at the start of the plugin.
      if (!waitingFor(board)[id] || startingNow.has(key) || settingUp(board)[id]) continue;
      const found = board.rows().find((x) => x.id === id);
      if (!found || isClosedStatus(found.status)) { setWaiting(board, id, null); continue; }
      const entry = waitingFor(board)[id], r = row(board, id);
      // A start that was cut short, or a row that is open with nothing on record: it may have arrived, so nothing is sent again.
      if (entry.starting || !isWaiting(r.status)) {
        const file = entry.starting ? requestFile(id) : keepRequest(board, id, entry.args);
        if (isWaiting(r.status)) board.close(id, "open");
        setWaiting(board, id, null);
        problems.push(`${id}: it is not known whether ${r.seat} got its request, and it is not sent again by itself. It is in ${file}. Look at that chat and its queue; if it is missing, send it with assign (seat ${r.seat}, follow_up ${id}).`);
        continue;
      }
      if (entry.stopped) continue;
      const gone = blockedBy(board, entry.after, entry.chat), pending = pendingOf(board, entry.after, entry.chat);
      const stop = (status: string, why: string) => {
        board.close(id, status);
        setWaiting(board, id, { ...entry, starting: false, stopped: true });
        problems.push(`${id} (${r.seat}: ${r.summary}) ${why} To start it anyway: assign follow_up ${id}, after: []. To drop it: close it as cancelled.`);
      };
      if (gone.length) { stop(`waiting: ${gone.join(", ")} was cancelled`, `waits for ${gone.join(", ")}, which was cancelled, so it does not start.`); continue; }
      if (pending.length) { if (r.status !== waitingStatus(pending)) board.close(id, waitingStatus(pending)); continue; }
      const args = entry.args as Given;
      // A clone waits for a free place, unless none is allowed: the start then says so.
      if ((args.clone || args.copy) && noRoom(board) && copyLimit(board)) continue;
      // Not into a chat that still has to be reopened: a later look sends it.
      if (!args.clone && !args.copy && args.type !== "fyi" && await watch?.reopen(paseo, root, r.seat)) continue;
      try {
        await claimed(board, id, () => sending(board.team, () => give(args, paseo, { root }, board, { id, entry, auto: true })));
        if (!isClosedStatus(row(board, id).status)) started.push(`${id} has started: it waited for ${entry.after.join(", ") || "its member's chat to be reopened"}.`);
      } catch (e) {
        if (compactor.isStopped) break;
        if (isWaiting(row(board, id).status)) stop("waiting: it did not start", `did not start: ${(e as Error).message}`);
        else problems.push((e as Error).message);
      }
    }
    return { started, problems };
  }
  if (watch) watch.startWaiting = async (paseo, board, root) => {
    const { problems } = await advance(paseo, board, root), supervisor = board.local().supervisor;
    for (const text of problems) {
      const line = `[notice: ${/A-\d+/.exec(text)?.[0]}] [capsule → supervisor] ${text}`;
      await (supervisor ? compactor.wake(paseo, supervisor, line) : Promise.reject()).catch(() => tellSeat(board, "supervisor", text));
    }
  };

  const report = defineAgentTool({
    name: "report",
    description: "Seat: report on an assignment, once, when done, blocked or needing input; also your only way to ask the supervisor. Records what you learned.",
    input: z.object({
      result: z.string().optional().describe("What changed, was found, or the answer. A few lines. All that is needed"),
      summary: z.string().optional(), details: z.string().optional(),
      assignment: z.string().optional().describe("Id such as A-001; default: your one open one"),
      status: z.string().optional().describe("done (default), blocked, needs_input or error"),
      already_there: z.string().optional().describe("What the request asks for that already worked"),
      checks: z.string().optional().describe("Checks you ran, with results"),
      sources: z.union([z.string(), z.array(z.string())]).optional().describe("Basis of your claims: path:line, commit, link, file and page, command and time, or nothing found. Verified: one per claim"),
      contract_impact: z.string().optional().describe("What changed for other seats or in an interface, format or command"),
      question: z.string().optional().describe("What you need, if not done"),
      blocked_by: z.string().optional().describe("Another seat whose part is missing, late or wrong"),
      decisions: z.union([z.string(), z.array(z.union([z.string(), z.object({ choice: z.string(), why: z.string().optional() })]))]).optional().describe("For other tasks, not a diary: choices and why"),
      rejected: z.union([z.string(), z.array(z.union([z.string(), z.object({ approach: z.string(), why: z.string().optional() })]))]).optional().describe("Tried and dropped, to spare a retry"),
      limits: z.union([z.string(), z.array(z.union([z.string(), z.object({ limit: z.string(), learned_from: z.string().optional() })]))]).optional().describe("Limits others will meet: numbers, error"),
      nothing_learned: z.string().optional().describe("If those three are empty: why"),
      outdated: z.union([z.string(), z.array(z.string())]).optional().describe("Your notes found wrong: id, or \"id: what holds now\""),
      must_fix: z.union([z.string(), z.array(z.union([z.string(), z.object({ point: z.string(), shown: z.string().optional(), look_again: z.boolean().optional() })]))]).optional().describe("Reviewer: what must change; \"none\" if nothing"),
      fix_size: z.enum(["small", "wording", "large"]).optional().describe("Answering findings"),
      notes: z.union([z.string(), z.array(z.string())]).optional().describe("Reviewer: remarks that block nothing"),
      findings: z.string().optional().describe("Old way: a path under .team/out, or text"),
    }),
    async execute(r, ctx) {
      const { me, board } = caller(ctx, "seat");
      const named = /\b(A-\d+)(?:\W*r(\d+))?(?![\w-])/i.exec(r.assignment ?? "");
      const mine = board.open().filter((x) => x.seat === me.seat && x.type !== "fyi" && !isWaiting(x.status));
      // Without an id, or with one that does not exist, the seat's one open assignment is meant.
      const known = named && board.rows().some((x) => x.id === named[1].toUpperCase());
      if (!known && mine.length !== 1) throw new Error(named ? `There is no assignment ${named[1]}.` : `Say which assignment: ${mine.map((x) => x.id).join(", ") || "you have no open one"}.`);
      const id = known ? named![1].toUpperCase() : mine[0].id, given = known ? named![2] : undefined;
      if (row(board, id).seat !== me.seat) throw new Error(`${id} is not your assignment.`);
      if (isWaiting(row(board, id).status)) throw new Error(`${id} has not started: you have not got it yet.`);
      let status = statusOf(r.status, r.question);
      const none = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim() : (v ?? []).join("").trim()) !== "" && !real(v);
      const mustText = Array.isArray(r.must_fix) ? r.must_fix.map((x) => (typeof x === "string" ? x : x.point)) : r.must_fix;
      // A review that finds nothing and says "approve" or "ready to merge" is a pass.
      const approval = status !== "done" && none(mustText) && /^(approve[ds]?|accepted|looks?_good|ready_to_(merge|ship))$/.test((r.status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_"));
      if (approval) status = "done";
      const shortened: string[] = [];
      const full = [r.result, r.summary, r.details].map((x) => x?.trim()).filter((x, i, a): x is string => !!x && a.indexOf(x) === i).join("\n\n") || r.question?.trim() || NOT_GIVEN;
      const leak = strings(r).flatMap((x) => leaks(x))[0];
      if (leak) throw new Error(`The report looks like it contains a secret (${leak[0]}). Remove it and report again.`);
      const result = full.length > MAX_TEXT ? (shortened.push(`the result is cut to ${MAX_TEXT} characters in the message; the report file has all of it`), `${full.slice(0, MAX_TEXT)}…`) : full;
      const cap = <T>(name: string, list: T[]): T[] => (list.length > MAX_LIST ? (shortened.push(`${name}: the first ${MAX_LIST} of ${list.length} kept`), list.slice(0, MAX_LIST)) : list);
      const learned = { decisions: cap("decisions", some(r.decisions, (choice) => ({ choice, why: NOT_GIVEN }))).map((d) => ({ choice: d.choice, why: d.why || NOT_GIVEN })),
        rejected: cap("rejected", some(r.rejected, (approach) => ({ approach, why: NOT_GIVEN }))).map((d) => ({ approach: d.approach, why: d.why || NOT_GIVEN })),
        limits: cap("limits", some(r.limits, (limit) => ({ limit, learned_from: NOT_GIVEN }))).map((d) => ({ limit: d.limit, learned_from: d.learned_from || NOT_GIVEN })) };
      const outdated = cap("outdated", some(r.outdated, (x) => x).filter((x) => x && !NO_FINDINGS.test(x)));
      const sources = cap("sources", some(r.sources, (x) => x).filter(Boolean)), impact = r.contract_impact?.trim() || NOT_GIVEN;
      const ep = epoch(board, id);
      const moved = { text: "This is not needed any more: the assignment moved on or was cancelled. End your turn." };
      // Once settled, the author has nothing left to report until a follow-up starts new work.
      if (/^cancelled/.test(row(board, id).status) || gateOf(board, id)?.settled) return moved;
      const { revision, depth, base } = workOf(board, id);
      if (given && Number(given) > revision) throw new Error(`${id} has no r${given}. The latest is r${revision}.`);
      if (given && Number(given) < revision) throw new Error(`Not sent: ${id} is at r${revision} and this report is for r${given}. Do what r${revision} asks, then report on it.`);
      const other = status === "blocked" || status === "needs_input" ? tryOther(board, me.seat, r.blocked_by) : null;
      const latest = header(id, revision);
      const sub = subOf(board, id);
      // A verdict sent again after it counted, such as after a lost answer, is not a new report for the supervisor.
      if (!sub && /^closed: (passed(,|$)|findings in )/.test(row(board, id).status) && (status === "done" || real(mustText) || r.findings?.trim())) {
        // A verdict meant for a newer request but sent under an old number must not be dropped as a repeat.
        const open = askedOf(board, me.seat).filter((s) => !/^(closed|cancelled)/.test(row(board, s).status));
        return { text: open.length ? `Not sent: ${id} is ${row(board, id).status}. Your open request is ${open.join(", ")}: report on that.` : `Already recorded: ${id} is ${row(board, id).status}. End your turn.` };
      }
      const given1 = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim() : (v ?? []).join("").trim()) !== "";
      const reviews = !!sub || row(board, id).type === "review";
      const passing = await passes(ctx, me.root);
      for (;;) {
        const sent = answersSent(board, me.seat, id);
        const queue = await ctx.paseo.agents.ref(ctx.agent.id).queue.list().catch(() => undefined);
        const waits = (text: string) => queue?.items.find((i) => i.state === "queued" && i.text.includes(text))?.text ?? (compactor.holds(ctx.agent.id, text) ? text : undefined);
        if (waits(latest)) throw new Error(`Not sent: the supervisor has sent r${revision} of ${id}, and you have not read it yet. End your turn now; it is your next message. Then report once, and include what you have done so far.`);
        if (epoch(board, id) !== ep || /^cancelled/.test(row(board, id).status)) return moved; // changed while the queue was read; nothing waits from here to the board change
        if (mergingNow(board) === id) throw new Error(`Not taken: ${stillMerging(id)}`);
        if (sub && status === "done" && !given1(mustText) && !r.findings?.trim()) throw new Error(`Not sent: a review passes only with must_fix. Report again with must_fix: what must change, one point per line, or "none" if nothing must change.`);
        const gaps = reviews ? mustPoints(r.must_fix).flatMap((p, i) => (evidenced(p) ? [] : [`${i + 1}. ${p.text.length > 80 ? `${p.text.slice(0, 80)}…` : p.text}`])) : [];
        const askKey = `${me.root}|${id}|${revision}`;
        if (gaps.length && !askedShown.has(askKey)) {
          askedShown.add(askKey);
          throw new Error(`Not sent: these points do not say how you saw the fault:\n${gaps.join("\n")}\nReport again with every point, as must_fix: [{point, shown}]. shown: the steps or command, or the quoted passage or wrong number with its source; what came out; what should have. A point still without it counts as a note.`);
        }
        const unchecked = sub ? undefined : checksQuestion(id, status, r.checks, workOf(board, id));
        if (unchecked && !askedShown.has(`${askKey}|checks`)) {
          askedShown.add(`${askKey}|checks`);
          throw new Error(unchecked);
        }
        // Where Paseo does not show its queue, an answer counts as unread: given twice is better than closed away.
        const unheard = holdReport(board, me.seat, id, sent, queue ? waits : (text) => waits(text) ?? text);
        if (unheard) {
          await takeBack({ paseo: ctx.paseo, compactor }, board).catch((e) => console.error("[capsule] an answer's message was not taken back:", e));
          throw new Error(unheard);
        }
        if (unheard !== false) break;
      }
      const asked = r.findings?.trim() && !NO_FINDINGS.test(r.findings.trim()) ? r.findings.trim() : undefined;
      const file = asked ? findingsPath(board, asked) : undefined;
      // Whether `findings` would block, and whether an explicit must_fix "none" overrules that.
      const strict = !!asked && (!file || blocking(board, asked)), overruled = strict && !!sub && none(mustText) && !blocksDespiteNone(board, asked!);
      const as = file ? `See ${asked}` : asked!;
      const typed = sub && (real(mustText) || real(r.notes) || overruled) ? saveMustFix(board, id, r.must_fix, r.notes, strict && !overruled ? [as] : [], asked && (overruled || !strict) ? [as] : []) : undefined;
      if (typed) shortened.push(`findings saved as ${typed.path}: ${typed.must} must fix, ${typed.notes} notes${typed.unshown ? ` (${typed.unshown} of them not shown)` : ""}`);
      // For the report to the supervisor: of a review without a gate, and of a gated one that asks instead of giving its verdict.
      const points = reviews ? mustPoints(r.must_fix) : undefined;
      const mustLine = points ? points.filter(evidenced).map((p) => (p.shown ? `${p.text} (shown: ${p.shown})` : p.text)).join("; ") : real(mustText);
      const notesLine = [...(points ?? []).filter((p) => !evidenced(p)).map((p) => `${NOT_SHOWN} ${p.text}`), real(r.notes), sub && typed ? `saved in ${typed.path}` : ""].filter(Boolean).join("; ");
      const found = typed?.path ?? (asked && sub ? keepFindings(board, id, asked) : undefined);
      const answers = [full, ...learned.decisions.map((d) => d.choice), ...learned.rejected.map((d) => d.approach)].join("\n");
      const open = status === "done" && !sub ? unanswered(board, id, answers) : [];
      const disputes = status === "done" && !sub ? notFixed(board, id, answers) : [];
      // In a worktree the commits and the files are the clone's; `.team` stays in the main folder.
      const tree = board.copies()[me.seat]?.worktree;
      const tip = tree && !sub && status === "done" ? headOf(tree) : undefined;
      if (tip) board.updateLocal((l) => { const c = l.copies?.[me.seat]; if (c) c.reported = tip; });
      const bad = depth === "verified" && status === "done" ? unverifiable(tree ?? me.root, sources).filter((s) => !tree || !s.trim().startsWith(".team/") || unverifiable(me.root, [s]).length) : [];
      const shown = sources.map((x) => (bad.includes(x) ? `${x} (not found)` : x));
      const count = learned.decisions.length + learned.rejected.length + learned.limits.length;
      const before = !r.already_there || /^\W*(none|nothing|n\/?a)?\W*$/i.test(r.already_there) ? undefined : r.already_there;
      const body = `# ${id} r${revision} ${me.seat}: ${status} (${new Date().toISOString()})\n\n${full}\n`
        + (before ? `\nAlready there: ${before}\n` : "") + (r.checks ? `\nChecks: ${r.checks}\n` : "") + (shown.length ? `\nSources: ${shown.join(", ")}\n` : "") + (r.question ? `\nQuestion: ${r.question}\n` : "") + (mustLine ? `\nMust fix: ${mustLine}\n` : "") + (notesLine ? `\nNotes: ${notesLine}\n` : "")
        + section("Decisions", learned.decisions.map((d) => `${d.choice}. Why: ${d.why}`))
        + section("Tried and rejected", learned.rejected.map((d) => `${d.approach}. Why: ${d.why}`))
        + section("Limits", learned.limits.map((d) => `${d.limit} (seen: ${d.learned_from})`));
      const saved = saveReport(board, me.seat, id, body, learned, outdated);
      if (saved.not.length) shortened.push(`not marked as outdated: ${saved.not.join("; ")}`);
      const copyOf = board.copies()[me.seat]?.of;
      if (copyOf && saved.ids.length) tellSeat(board, copyOf, `${copyLabel(me.seat, copyOf)} ${FROM_COPY} ${saved.ids.join(", ")} (from ${id}).`);
      noteReport(me.root, ctx.agent.id, id);
      // What it asked about this assignment needs no answer any more.
      await sweep({ paseo: ctx.paseo, compactor }, board, id).catch((e) => console.error("[capsule] questions were not withdrawn:", e));
      if (status === "done" && (sub || /^(review|consult)$/.test(row(board, id).type))) {
        const of = sub?.of ?? causeEntries(board).find((e) => e.assignment === id && e.of)?.of;
        await noteChanges(ctx.paseo, board, me.root, { id, member: me.seat, type: row(board, id).type, agentId: ctx.agent.id, of, findings: r.findings, allowed: approvals.editsOf(ctx.agent.id) }).catch((e) => console.error("[capsule] signals failed:", e));
      }
      const hand: Hand = { paseo: ctx.paseo, reported: approvals.reported, compactor };
      const changed = [saved.ids.length ? `updated (${saved.ids.join(", ")})` : "", saved.marked.length ? `marked outdated (${saved.marked.join(", ")})` : ""].filter(Boolean).join(", ");
      const knowledge = changed || `unchanged: ${r.nothing_learned ?? (status === "done" ? NOT_GIVEN : "not finished")}`;
      const note = () => { if (!count && !saved.marked.length && r.nothing_learned) board.updateLocal((l) => { ((l.paseo as { nothing_learned?: Record<string, string> }).nothing_learned ??= {})[id] = r.nothing_learned!; }); };
      const made = tree ? commitsBy(tree, me.seat, base) : commitsBy(me.root, me.seat, base);
      const work = workOf(board, id);
      // What it committed since its last report, on any branch or worktree. The range above only sees what HEAD holds.
      const fresh = sub ? undefined : commitsSince(me.root, me.seat, paseoLocal(board)?.quiet?.[me.seat]?.mark);
      const away = fresh ? elsewhere(tree ?? me.root, fresh.own) : "";
      // A gate's own review claims nothing about the assignment; only what it found matters to the count.
      const quiet = noteRound(board, { seat: me.seat, report: `${id} r${revision}`, type: row(board, id).type, done: status === "done", sub: !!sub, held: gatedNow(board, id),
        found: !!(mustLine || real(r.notes) || (asked && !NO_FINDINGS.test(asked))), silent: row(board, id).type === "review" && !given1(mustText) && !r.findings?.trim(), since: fresh });
      if (!sub) setWork(board, id, { ...work, said: claimOf(status, r.checks) });
      const here = tree ? `${made} on branch ${board.copies()[me.seat]?.branch}` : made;
      const answer = reportMessage({ id, revision, seat: me.seat, status, result, alreadyThere: before, question: r.question, checks: r.checks ?? "", sources: shown, unanswered: open, mustFix: mustLine || undefined, notes: notesLine || undefined, fixSize: sub ? undefined : r.fix_size,
        links: saved.file, base: base ?? UNKNOWN, commits: away ? `${here}; on other branches or worktrees: ${away}` : here, knowledge, contractImpact: impact, open: sub ? undefined : openSentence(r.checks, full), quiet });
      const message = status === "done" ? answer : [`${answer}\nAnswer with assign follow_up, or ask the user (needs_user).`, skillLine(board, "unblock")].filter(Boolean).join("\n");
      // A review or check verdict goes to the gate, not to the supervisor. Anything else from those seats (blocked, needs_input) is a question and goes on.
      if (sub && (status === "done" || typed?.must || (asked && found && blocking(board, found)))) {
        note();
        approvals.reported.add(ctx.agent.id);
        return { text: `${await verdict(hand, board, me.root, id, found, excerpt(result, 500, r.checks, 300, saved.file), passing)} Knowledge: ${knowledge}.${shortened.length ? ` Shortened: ${shortened.join("; ")}.` : ""}` };
      }
      if (status === "done" && gatedNow(board, id)) {
        note();
        // It goes into another member's next assignment, so not from a turn that passes on a stranger's text; the supervisor has it in the report.
        if (!passing) noteImpact(board, me.seat, id, impact);
        const told = await authorDone(hand, board, me.root, id, message, saved.file, ep, open, r.fix_size, disputes, passing);
        approvals.reported.add(ctx.agent.id);
        return { text: `${told} Knowledge: ${knowledge}.${shortened.length ? ` Shortened: ${shortened.join("; ")}.` : ""}` };
      }
      board.close(id, status === "done" ? "reported" : status === "needs_input" ? "needs input" : status, { links: saved.file });
      if (other) record(board, { assignment: id, revision, seat: me.seat, cause: "other_seat", other, line: r.question || result, by: "seat", about: revision });
      note();
      await compactor.wake(ctx.paseo, board.local().supervisor!, message);
      if (!passing) noteImpact(board, me.seat, id, impact);
      approvals.reported.add(ctx.agent.id);
      const held = sub && none(mustText) ? ` The review is still held: your status "${r.status ?? ""}" is not done. Send status "done" with must_fix "none" to pass it.` : "";
      return { text: `Reported ${id} r${revision}.${held} Knowledge: ${knowledge}.${shortened.length ? ` Shortened: ${shortened.join("; ")}.` : ""} Write nothing more: the supervisor has it.` };
    },
  });

  const close = defineAgentTool({
    name: "close",
    description: "Supervisor: close an assignment after checking its report, or cancel it, which stops its work. Also events.",
    input: z.object({
      assignment: text("Assignment id, or events: E-7 or E-3-E-9"), outcome: z.enum(["done", "cancelled"]).optional().describe("Default done"), note: z.string().optional().describe("What was delivered, or why cancelled"),
      live: z.string().optional().describe("Ends events: what was checked live"),
      answered: z.string().optional().describe("With a reporter: reply link, or why none"),
      nothing_learned: z.string().optional().describe("If the seat recorded nothing: why that is right"),
      merge: z.boolean().optional().describe("Clone: merge despite a skipped/settled review"),
      skip: z.string().optional().describe("If a review/check never took place: why. Asks the user"),
      settle: z.array(z.string()).optional().describe('After two review rounds, one per open finding: "F1: fixed A-002 (closed), why", or backlog, risk or rejected (wrong). Later, fixed takes it off the backlog'),
      learned: z.string().optional().describe('Needed: news about a member, split or plan; or "nothing new"'),
      user_decided: z.array(z.string()).optional().describe("Needed: user's decisions since last close, their words; or []"),
    }),
    async execute(c0, ctx) {
      const c = { ...c0, outcome: c0.outcome ?? "done" };
      const { me, board } = caller(ctx, "supervisor");
      const events = eventNumbers(c.assignment);
      if (events) return { text: closeNamed(me.root, events, c.outcome, c) };
      const hand: Hand = { paseo: ctx.paseo, reported: approvals.reported, compactor };
      if (mergingNow(board) === c.assignment) throw new Error(`Not closed: ${stillMerging(c.assignment)}`);
      if (c.outcome === "done" && /^cancelled/.test(row(board, c.assignment).status)) throw new Error(`Not closed: ${c.assignment} was cancelled. Cancellation is final; open a new assignment.`);
      if (c.outcome === "done" && isWaiting(row(board, c.assignment).status)) throw new Error(`Not closed: ${c.assignment} has not started. Cancel it, or start it with assign follow_up ${c.assignment}, after: [].`);
      // Capsule closed it: whatever the supervisor meant to do, there is nothing left to do.
      if (row(board, c.assignment).status === READ) return { text: `${c.assignment} is already closed: it was read.` };
      // A later settle on a closed assignment only updates the backlog, and closes nothing.
      const learned = c.learned?.trim();
      if ((!learned || !c.user_decided) && !(c.settle?.length && /^(done|closed)/.test(row(board, c.assignment).status))) {
        throw new Error('Not closed: give learned and user_decided. learned: what does this show about the member, the split of work or the plan? "nothing new" is a normal answer. user_decided: what the user decided in chat since your last close, in their words; [] if nothing.');
      }
      // A worktree clone and what of its work closing merges: nothing without a passed review, unless the supervisor says so.
      const apart = () => {
        const clone = Object.values(board.copies()).find((x) => x.assignment === c.assignment && x.branch);
        const work = clone && toLand(board, c.assignment, clone.reported);
        return { clone, work, commit: work && (!work.without || c.merge) ? work.commit : "" };
      };
      // What this or an earlier close settled stays settled, also when the merge is refused.
      const refused = (why: string) => new Error(`Not closed: ${why}. Nothing was merged.${gateOf(board, c.assignment)?.settled ? ` The findings are settled and ${c.assignment} is still open: closing again with merge: true is enough, without settle.` : ""}`);
      // A check left open is asked about once, after what holds the close anyway and before anything changes.
      const askOpen = () => {
        const work = workOf(board, c.assignment), question = closeQuestion(c.assignment, work);
        if (!question) return;
        setWork(board, c.assignment, { ...work, asked: true });
        throw new Error(question);
      };
      if (c.settle?.length) {
        if (c.outcome !== "done") throw new Error("settle closes as done; leave outcome out.");
        if (/^(done|closed)/.test(row(board, c.assignment).status)) {
          const settled = backlogDone(board, c.assignment, c.settle);
          return { text: `${settled}${backlogText(board)}` };
        }
        // Settling changes the gate, so a missing commit or a wrong branch is refused first.
        const { clone, work } = apart(), commit = c.merge ? work?.commit || clone?.reported : "";
        const no = clone && commit ? landRefusal(board, clone, commit) : "";
        if (no) throw refused(no);
        askOpen();
        const wait = await settleGate(hand, board, me.root, c.assignment, c.settle);
        if (wait) return { text: wait };
      }
      const was = row(board, c.assignment).status;
      if (c.outcome === "done" && /^(done|closed)/.test(was)) throw new Error(`Not closed again: ${c.assignment} is already closed (${was}).`);
      const ep = epoch(board, c.assignment);
      const gone = () => epoch(board, c.assignment) !== ep || /^(cancelled|done|closed)/.test(row(board, c.assignment).status);
      if (c.outcome === "done") {
        const blocked = await closeBlock(hand, board, me.root, c.assignment);
        if (gone()) throw new Error(`Not closed: ${c.assignment} changed or was cancelled while this was checked. Look at the board and decide again.`);
        if (blocked?.stopped) throw new Error(`Not closed: ${c.skip ? "skip does not apply to a gate that stopped after two rounds; the user is not asked. " : ""}${blocked.text}`);
        if (blocked?.noSkip) throw new Error(`Not closed: ${c.skip ? `skip does not apply ${blocked.findings ? "while findings are in" : "once two rounds are used"}; the user is not asked. ` : ""}${blocked.text} Wait for the result${blocked.findings ? "" : ", or settle now"}.`);
        if (blocked && c.skip) {
          askSkip(board, c.assignment, c.skip);
          await approvals.tell(ctx.agent.id, `skip-${c.assignment}`, `Skip the review of ${c.assignment}?`, `The supervisor asks you to close ${c.assignment} without it passing. ${blocked.text} Reason: ${c.skip}`);
          return { text: `${c.assignment} is not closed. ${blocked.text} The user was asked to skip it; their answer arrives as a message. End your turn.` };
        }
        if (blocked) throw new Error(`Not closed: ${blocked.text} Only the user can skip it: close again with skip and your reason, and the user decides.`);
        askOpen();
      }
      // Nothing below waits until the row is closed, but git's merge, so what was checked is what is merged. While git merges, no other call changes this assignment.
      const { clone, work, commit } = c.outcome === "done" ? apart() : { clone: undefined, work: undefined, commit: "" };
      const merged = clone && commit ? await land(board, clone, commit).catch((e: Error) => {
        throw new Error(`${e.message} ${c.assignment} is not closed. Nothing was merged: the work is on ${branchOf(board, clone)}.`);
      }) : undefined;
      if (merged && "no" in merged) throw refused(merged.no);
      if (merged && "running" in merged) throw new Error(`${merged.running}.${gateOf(board, c.assignment)?.settled ? " The findings are settled: close with merge: true, without settle." : ""}`);
      const sha = merged?.full.slice(0, 7);
      // What git did and where the work is: said also when what follows fails.
      let landed = "";
      if (clone && merged) {
        landed = ` ${merged.files ? `Merged ${sha} into ${clone.into} (fast-forward)` : `${sha} is in ${clone.into} already`}${work?.without ? `, though its review was ${work.without}` : ""}.`
          + (merged.later.length ? ` Not merged: later commits ${merged.later.join(", ")}, which nobody reviewed; they stay on branch ${clone.branch}.` : "");
      } else if (clone) {
        const reason = work?.without && !c.merge ? `its review was ${work.without}; merge was not asked for` : work && !work.commit ? "it committed nothing" : c.merge ? "merge is for a skipped or settled review, and none was assigned" : "no review or check was assigned";
        landed = ` Nothing was merged: the work is on ${branchOf(board, clone)}, as ${reason}.`;
      }
      // Told at once: a second close no longer knows the files. Team now does not show a member others' work on its own files, which is what its clone changed.
      if (clone && merged?.files?.length) tellSeat(board, clone.of, `The work of your clone on ${c.assignment} is now on ${clone.into} (${sha}). Read these again before you change them: ${merged.files.slice(0, 8).join(", ")}${merged.files.length > 8 ? ` and ${merged.files.length - 8} more` : ""}.`);
      const dropped = c.outcome === "cancelled" ? Object.values(board.copies()).find((x) => x.assignment === c.assignment && x.branch) : undefined;
      try {
        const why = c.nothing_learned ?? paseoLocal(board)?.nothing_learned?.[c.assignment];
        const settled = c.outcome === "done" ? settledLine(gateOf(board, c.assignment)) : "";
        const onWord = merged && work?.without ? `${sha} merged though its review was ${work.without}, as the supervisor asked` : "";
        const mark = c.outcome === "done" ? openMark(workOf(board, c.assignment)) : "";
        const note = [mark, onWord, settled, c.note?.trim().slice(0, 200)].filter(Boolean).join("; ");
        const status = note ? `${c.outcome}: ${note}` : c.outcome;
        // Who may be working on it, asked before the rows are closed.
        const at = c.outcome === "cancelled" && !isWaiting(was) ? [{ id: c.assignment, seat: row(board, c.assignment).seat }, ...reviewsOf(board, c.assignment)]
          .map((t) => ({ ...t, open: unreported(board, t.seat).some((r) => r.id === t.id) })) : [];
        // Named to do an entry of the backlog: asked before the close, which takes it off.
        const doing = readStore(board).items.filter((i) => isBacklog(i) && doneBy(i) === c.assignment).map((i) => i.id);
        const extra = paseoLocal(board)?.extra_files?.[c.assignment] ?? [];
        try { board.close(c.assignment, status, { knowledge: why && `unchanged: ${why}` }); } catch (e) {
          if (!/knowledge has not changed/.test((e as Error).message)) throw e;
          board.close(c.assignment, status, { knowledge: `unchanged: ${NOT_GIVEN}` }); // no refusal for form: the board shows it as not given
        }
        setExtraFiles(board, c.assignment, []);
        let noted = "";
        try { noted = closeEvents(me.root, c.assignment, c.outcome === "done", c.live, c.answered); } catch (e) { console.error("[capsule] the events were not marked:", e); }
        if (c.outcome === "done") settle(board, c.assignment);
        if (c.outcome === "cancelled") await cancelGate(hand, board, c.assignment);
        await sweep({ paseo: ctx.paseo, compactor }, board, c.assignment).catch((e) => console.error("[capsule] questions were not withdrawn:", e));
        const stopped = c.outcome === "cancelled" ? await stopAll(compactor, ctx.paseo, board, me.root, at, extra) : "";
        const copy = c.outcome === "cancelled" ? Object.entries(board.copies()).find(([, x]) => x.assignment === c.assignment) : undefined;
        // Asked while the clone's record and worktree are there.
        const later = c.outcome === "done" && !clone ? notReviewed(board, me.root, c.assignment) : "";
        await sweepCopies(ctx.paseo, board);
        const ended = !copy ? "" : board.copies()[copy[0]] ? ` ${copyLabel(copy[0], copy[1].of)} is not ended yet: Paseo did not archive it, and Capsule tries again.` : ` ${copyLabel(copy[0], copy[1].of)} is ended.`;
        setWaiting(board, c.assignment, null);
        const retired = await settleStaff({ paseo: ctx.paseo, compactor }, board);
        for (const line of retired) await approvals.tell(ctx.agent.id, `staff-${line.split(" ")[0]}-inactive`, "Team changed", line);
        const next = await advance(ctx.paseo, board, me.root);
        const followers = [...next.started, ...next.problems].map((l) => ` ${l}`).join("");
        const open = board.open();
        // A report that the gate held never reached the supervisor as a message.
        const unsent = settled && gateOf(board, c.assignment)?.held ? ` The author's report: .team/out/${c.assignment}-${row(board, c.assignment).seat}.md.` : "";
        const moved = doing.length ? ` ${c.outcome === "done" ? `Off the backlog, done in ${c.assignment}` : "Back on the backlog"}: ${doing.join(", ")}.` : "";
        const backlog = backlogText(board);
        acted(me.root, c.outcome === "done" ? "closed" : "cancelled", [c.assignment, row(board, c.assignment).seat]);
        const missing = unsaved(board, c.user_decided ?? []);
        const save = (missing.length ? ` You named as decided, not saved in these words: ${missing.map((d) => `"${d}"`).join("; ")}. Save with remember, or rule if all members must follow; one saved in other words needs nothing.` : "")
          + (learned && !/^\W*(nothing( new)?|none)\W*$/i.test(learned) ? " Save with remember what you named and have not saved." : "");
        const again = askAgain(board);
        // The last open work is when a goal gets called finished.
        const check = c.outcome === "done" && !open.length ? skillLine(board, "check-finished") : "";
        return { text: withNoticed(board, me.root, `${c.assignment} closed.${stopped}${ended}${settled ? ` ${settled[0].toUpperCase()}${settled.slice(1)}.` : ""}${unsent}${later ? ` Not reviewed: later commits ${later}.` : ""}${landed}${followers} Open: ${open.length ? open.map((r) => `${r.id} ${r.seat} [${r.status}]`).join(", ") : "none"}.${retired.map((l) => ` ${l}`).join("")}${moved}${noted}${save}${backlog}${check ? `\nIf this finishes a big goal, check it first. ${check}` : ""}${again ? `\n\n${again}` : ""}`) };
      } catch (e) {
        const closed = /^(done|closed|cancelled)/.test(row(board, c.assignment).status);
        throw new Error(`${c.assignment} is ${closed ? "closed" : "not closed"}.${landed}${dropped ? ` The clone's work is on ${branchOf(board, dropped)}.` : ""} Capsule did not finish what follows: ${(e as Error).message}`);
      }
    },
  });

  const rule = defineAgentTool({
    name: "rule",
    description: "Supervisor: keep a rule the user gave for this team. Every member sees it; a later one wins.",
    input: z.object({
      words: text("Their exact words, whole sentences"),
    }),
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "supervisor");
      const said = await userSaid(ctx.paseo, board), texts = said.map((m) => m.text);
      const words = texts.map((t) => saidIn(t, a.words, true)).findLast((m) => m !== undefined);
      if (words === undefined) throw new Error("Not saved: these words are not in the goal or in a message the user wrote to you, as whole sentences. Quote them exactly: a sentence over several lines with all of them, words after a colon with what stands before it, a list item from the line that introduces its list. Or ask the user.");
      const leak = leaks(words)[0];
      if (leak) throw new Error(`Not saved: it looks like it contains a secret (${leak[0]}). Members would get it with every message.`);
      const current = news(board, me, ctx.agent.id)?.onlyWork !== false;
      const rules = readRules(board), i = rules.indexOf(words);
      // For the rules it would pass, either match will do: a wrong hit only leaves the order as it is.
      const at = (rule: string) => texts.findLastIndex((t) => saidIn(t, rule) !== undefined || saidIn(t, rule, true) !== undefined);
      // What dates these words is what allows them. texts[0] is the goal: saving it again is never newer.
      const mine = texts.findLastIndex((t) => saidIn(t, words, true) !== undefined);
      // What the user wrote in the file has no date, also an entry that a message happens to say: only words said after the file was last changed by anyone else are known to be newer.
      const older = !(said[mine].at > rulesChanged(board)), fresh = mine > 0 && !older;
      const byHand = i < 0 && saidByHand(board, words);
      const held = older && (byHand || (i >= 0 && (i < rules.length - 1 || handWrittenAfter(board, i))));
      let stuck = false;
      if (i < 0 && !(byHand && !fresh)) {
        if (words.length > RULE_CHARS || rules.length >= RULES_MAX) throw new Error(`Not saved: a rule has at most ${RULE_CHARS} characters, and a team at most ${RULES_MAX} rules. Ask the user for a shorter one, or to delete one in .team/rules.md.`);
        addRule(board, words);
      } else if (i >= 0 && fresh) {
        // Said again after the rules below it, it moves past those, and no further than the first newer one.
        let to = i;
        while (to < rules.length - 1 && mine > at(rules[to + 1])) to++;
        if (to > i || to === rules.length - 1) stuck = !ruleLast(board, i, to);
      }
      // The supervisor has just read them: its own role need not be sent again for this.
      if (current) told(board, me, ctx.agent.id)();
      const note = held ? "\n.team/rules.md was changed after the user said this, so which is newer cannot be told: the order was left as it is. If these words should win, ask the user to say them again or to edit the file."
        : stuck ? "\nThe rule was not moved down in .team/rules.md: from it to its new place the file has more than blank lines and \"- \" rules with indented further lines (such as a heading, a note, another kind of list, or an unindented line under a rule), and Capsule moves no rule past that. What is written below it still counts as later: if these words should win over that, ask the user to edit the file." : "";
      return { text: `Rules from the user now:\n${rulesBody(board)}${note}\n${around(texts[mine], words, "tell the user: only they can delete a rule, in .team/rules.md")}` };
    },
  });

  const keep = defineAgentTool({
    name: "remember",
    description: "Supervisor: save what is true now, for yourself. Rules for all members go to rule.",
    input: z.object({
      part: z.enum(PARTS).optional().describe("New item. decision: the user's; work: how the parts fit; backlog: waits"),
      text: z.string().optional().describe("With reason, max 200 characters; decision: note"),
      member: z.string().optional().describe("For part member"),
      user_said: z.string().optional().describe("Decision: their whole sentences"),
      id: z.string().optional().describe("Item to replace; no text: finished"),
      drop: z.string().optional().describe("Backlog id: why it is dropped"),
      done_by: z.string().optional().describe("Backlog id: assignment that does it"),
      events: z.array(z.string()).optional().describe("Members' requests it holds; they read text"),
    }),
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "supervisor");
      // Looked at before anything is saved.
      const requests = a.events?.length ? requestNumbers(me.root, a.events) : [];
      const held = requests.length && a.id && !a.text?.trim() ? everything(board).find((i) => i.id === a.id!.trim() && i.status === "active" && isBacklog(i)) : undefined;
      if (requests.length && !held && (!a.text?.trim() || (a.part !== "backlog" && !a.id))) throw new Error("With events: part backlog and text (the reason), or the id of an open backlog entry.");
      let said = a.user_said?.trim() || undefined;
      let from = "", note = "";
      if (said) {
        const { message, long, unread } = await findSaid(ctx.paseo, board, said, ctx.signal);
        if (ctx.signal?.aborted) throw new Error("Not saved: the call was cancelled.");
        if (!message) throw new Error(unread
          ? `Not saved: these words were not found as whole sentences, but ${unread}, so the user may have written them. Ask the user to say it again.`
          : "Not saved: the user did not write these words as whole sentences. Quote them exactly, or ask the user.");
        from = message.text;
        said = saidIn(from, said)!;
        if (long) note = `\nThe user wrote this long ago${message.at ? ` (${new Date(message.at).toISOString().slice(0, 10)})` : ""}: if they have changed their mind since, replace the item now.`;
      }
      const done = held ? `${held.id} holds it.` : remember(board, { part: a.part, text: a.text, member: a.member, id: a.id, userSaid: said, drop: a.drop, doneBy: a.done_by });
      if (requests.length) {
        const id = held?.id ?? /^(?:Saved|Already saved as) (\S+?)(?=\.$| in place)/.exec(done)?.[1];
        const item = id ? everything(board).find((i) => i.id === id && isBacklog(i)) : undefined;
        if (!item) throw new Error(`${done} The events were not put on it: it is no open backlog entry.`);
        park(me.root, requests, item.statement, item.id);
      }
      return { text: said ? `${done}\n${around(from, said)}${note}` : done };
    },
  });

  const teamSkill = defineAgentTool({
    name: "team_skill",
    description: "Supervisor: write, change or give a team skill, for what the team learned that a model would not know, or when the user asks. The user sees it. It never loosens their rules or stop list.",
    input: z.object({
      name: text("small-letters-and-hyphens"),
      text: z.string().optional().describe("Whole SKILL.md: a --- header with a quoted description of when, then steps"),
      give: z.array(z.string()).optional().describe("Seats, or supervisor"),
      restore: z.boolean().optional().describe("Undo its last change"),
    }),
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "supervisor");
      const name = a.name.trim();
      if (a.restore && a.text !== undefined) throw new Error("Give text or restore, not both.");
      if (a.text === undefined && !a.restore && !a.give?.length) throw new Error("Nothing to do: give text, give or restore.");
      if (a.text === undefined && !a.restore) checkGiven(board, name);
      const give = a.give?.map((w) => w.trim()) ?? [];
      if (give.length) planGive(board, name, give, true); // a member that is not there stops it before anything is written
      const done: string[] = [];
      let saved = name, gave: string[] | undefined;
      if (a.restore) { if (restoreSkill(board, name, "supervisor")) done.push(`restored the skill ${name}`); }
      else if (a.text !== undefined) {
        const edit = editSkill(board, name, a.text, "supervisor", undefined, give);
        saved = edit.name;
        gave = edit.gave;
        if (edit.how) done.push(`${edit.how} skill ${saved}${saved === name ? "" : `, the team's copy of ${name}`}`);
      }
      if (!gave && give.length) {
        const plan = planGive(board, saved, give, true);
        plan.save();
        gave = plan.changed;
      }
      if (gave?.length) done.push(`gave ${done.length ? "it" : `the skill ${saved}`} to ${gave.join(", ")}`);
      if (!done.length) return { text: "Nothing changed." };
      const line = `The supervisor ${done.join(" and ")}.`;
      logChange(board, line);
      await approvals.tell(ctx.agent.id, `skill-${saved}-${Date.now()}`, "Team skill changed", line);
      const file = find(board, saved);
      const holders = listSkills(board).skills.find((s) => s.name === saved)?.members ?? [];
      return { text: `${line} The user was told.${file ? ` File: ${file}.` : ""} ${holders.length ? `Held by ${holders.join(", ")}.` : "Nobody has it yet: give it with give."}${me && holders.includes("supervisor") && file ? " Read it before you use it." : ""}` };
    },
  });

  const staff = defineAgentTool({
    name: "staff",
    description: "Supervisor: change the team, by the skill your instructions name for it, if any. The user sees your reason; beyond their limits they are asked first.",
    input: z.object({
      action: z.enum(["add", "deactivate", "activate", "change"]), member: z.string().optional(), reason: z.string(),
      kind: z.enum(["maker", "reviewer", "researcher", "operator", "product"]).optional().describe("Default member, about"),
      folders: z.array(z.string()).optional().describe("Globs it owns"),
      subject: z.string().optional().describe("Or what it answers for"),
      model: z.string().optional(), about: z.string().optional(),
      skills: z.array(z.string()).optional().describe("Its whole list"),
      brings_work: z.boolean().optional().describe("Brings in outside work; user confirms"),
      user_quote: z.string().optional().describe("Their whole order paragraph"),
    }),
    async execute({ user_quote, ...a }, ctx) {
      const { board } = caller(ctx, "supervisor");
      const listed = async (): Promise<Models | undefined> => {
        try {
          const { entries } = await answered(ctx.paseo.providers.snapshot());
          return {
            models: entries.flatMap((e) => (e.models ?? []).map((m) => ({ provider: e.provider, providerName: e.label, id: m.id, label: m.label }))),
            unread: entries.some((e) => e.enabled !== false && (e.status === "error" || e.status === "loading") && !e.models?.length),
          };
        } catch (e) { console.error("[capsule] the models could not be listed:", e); return undefined; }
      };
      // The newest message counts, also one that still waits to be delivered. The goal is not a message.
      const said = async (): Promise<Said[]> => {
        // The queue first: what leaves it meanwhile is then in the chat.
        const queued = await answered(ctx.paseo.agents.ref(ctx.agent.id).queue.list()).then(
          (q) => q.items.filter((i) => !NOT_THE_USER.test(i.text)).map((i) => ({ text: i.text, at: Date.parse(i.enqueuedAt) || Date.now() })),
          () => [{ text: "(the waiting messages could not be read)", at: Date.now(), unread: true }]);
        const [, ...chatted] = await answered(userSaid(ctx.paseo, board));
        return [...chatted, ...queued].sort((a, b) => a.at - b.at);
      };
      const done = await changeStaff({ paseo: ctx.paseo, compactor, reported: approvals.reported }, board, a, { who: "supervisor", said, quote: user_quote, listed });
      // To the Team screen: Paseo drops a notification for a chat the user is looking at.
      if (done.asked) await approvals.alert(paseoLocal(board)?.workspace_id, `staff-ask-${ctx.agent.id}`, "The supervisor asks to change the team", done.asked);
      if (done.line) {
        const providers = await answered(ctx.paseo.providers.snapshot()).then((x) => x.entries, () => []);
        const label = (id: string) => providers.flatMap((p) => (p.models ?? []).map((m) => ({ id: `${p.provider}/${m.id}`, label: m.label }))).find((m) => m.id === id)?.label;
        await approvals.tell(ctx.agent.id, `staff-${done.member}-${Date.now()}`, "Team changed", staffedLine(done.line, label));
      }
      return { text: done.text };
    },
  });

  const askTool = defineAgentTool({
    name: "ask",
    description: "Seat: ask a member or a file's owner about your open assignment, or answer a question put to you. The first call sends nothing: it shows what is known.",
    input: z.object({
      to: z.string().optional().describe("Member or file"),
      question: z.string().optional(),
      assignment: z.string().optional().describe("Yours, if you have several"),
      id: z.string().optional().describe("Question you answer, e.g. Q-1"),
      answer: z.string().optional(),
    }),
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "seat");
      watch?.add(me.root);
      return { text: await sending(board.team, async () => ask({ paseo: ctx.paseo, compactor }, board, me.root, me.seat, a, await passes(ctx, me.root))) };
    },
  });

  const bringer = defineAgentTool({
    name: "bring",
    description: "Bring your supervisor work that the user or an outsider wants and you have no assignment for. Not for your own assignment (report), or a question you can look up. Words the user wrote in this chat are marked as theirs; none are approval. It also finishes an event sent to you: outcome and why, or bring it as work (event, meant, done_when, size).",
    input: z.object({
      words: z.string().optional().describe("The person's words"),
      meant: z.string().optional().describe("What is meant, as you cleared it up"),
      done_when: z.string().optional().describe("How we tell that it is done"),
      size: z.enum(SIZES).optional(),
      link: z.string().optional(), file: z.string().optional().describe("In the workspace"),
      urgent: z.boolean().optional().describe("Something is down"),
      id: z.string().optional().describe("Your E-n, to change or take back"),
      withdraw: z.boolean().optional(),
      event: z.string().optional().describe("E-n of an event sent to you"),
      outcome: z.enum(["false_alarm", "dealt_with"]).optional().describe("Close it, without work"),
      why: z.string().optional().describe("What you looked at and saw"),
      answered: z.string().optional().describe("For a reported one: the reply, or why none"),
    }),
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "seat");
      if (!bringsWork(board, me.seat)) throw new Error("You may not bring in work: the user has not switched this on for you, or has switched it off.");
      watch?.add(me.root);
      const passing = await passes(ctx, me.root);
      const opened = paseoLocal(board)?.opened?.[me.seat];
      const said = a.words?.trim() && !a.event?.trim() && !passing ? await userMessage(ctx.paseo, ctx.agent.id, a.words.trim(), opened?.agent === ctx.agent.id ? opened : undefined) : undefined;
      return { text: bring(me.root, me.seat, a, ctx.agent.id, undefined, passing, said) };
    },
  });

  // The supervisor's empty query also shows the team page, so its wording differs.
  const lookupTool = (empty: string, events = false) => defineAgentTool({
    name: "lookup",
    description: "What the team has learned: decisions and reasons, rejected approaches, limits. Also the open board.",
    input: z.object({
      query: z.string().default("").describe(`Knowledge ids: those items. An assignment id alone: what it taught.${events ? ' E-7 or "events": events.' : ""} Else a few specific words, file paths or "an exact phrase". Empty: ${empty}`),
      seat: z.string().optional().describe("Only this seat's knowledge"),
      kind: z.array(z.enum(KINDS)).optional().describe("Only these kinds: decision, rejected (tried and dropped), limit"),
      limit: z.number().int().min(1).max(50).default(5),
    }),
    async execute({ query, seat, kind, limit }, ctx) {
      const { me, board } = caller(ctx);
      const found = seat || kind?.length ? undefined : lookupEvents(me.root, query);
      if (found) return { text: found };
      let page = "";
      if (me.role === "supervisor" && watch && !query.trim() && !seat && !kind?.length) {
        try { page = `${pageText(await teamPage({ paseo: ctx.paseo, approvals, watch, compactor }, board, me.root))}\n\n`; } catch (e) { console.error("[capsule] the team page could not be made:", e); }
        try {
          const used = usedOf(me.root, board).view;
          if (used) page += `${usedLine(used)}\n\n`;
        } catch (e) { console.error("[capsule] what the team used could not be summed:", e); }
        try {
          const line = budgetLine(me.root);
          if (line) page += `${line}\n\n`;
        } catch (e) { console.error("[capsule] the budget could not be looked at:", e); }
      }
      return { text: page + lookupText(board, query, search(board, query, { seat, limit, kinds: kind }), await compactor.hasNewer(ctx.paseo, ctx.agent.id)) };
    },
  });
  const lookup = lookupTool("limits and rejected first");

  // The user may write to the supervisor before the plugin does, and Paseo has no way to add to that message. So the first tool result after it carries changed instructions.
  // It also tells the supervisor, once, of a skill that would not load.
  const withNews = (tool: AgentToolDefinition): AgentToolDefinition => ({ ...tool, async execute(input, ctx) {
    let result = await tool.execute(input, ctx);
    const { me, board } = caller(ctx);
    if (ctx.signal?.aborted) return result;
    if (me.role === "supervisor") {
      const update = skillUpdate(board, "supervisor");
      if (update.text) result = { ...result, text: `${result.text}\n\n${update.text}` };
      update.sent();
      const broken = skillNews(board);
      if (broken.text) result = { ...result, text: `${result.text}\n\n${broken.text}` };
      broken.sent();
    }
    const changed = news(board, me, ctx.agent.id);
    if (!changed) return result;
    changed.sent();
    return { ...result, text: `${result.text}\n\n---\n\n${changed.text}` };
  } });
  const trigger = defineAgentTool({
    name: "trigger",
    description: TRIGGER_TOOL,
    input: TRIGGER,
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "supervisor");
      watch?.add(me.root);
      return triggerTool(board, me.root, a, { user: (key, title, body) => approvals.tell(ctx.agent.id, key, title, body) });
    },
  });
  const needsUser = defineAgentTool({
    name: "needs_user",
    description: "Supervisor: before you end a turn with a question that work depends on. Not for offers or ideas.",
    input: z.object({
      questions: z.array(z.string()).describe("[] withdraws"),
      for: z.array(z.string()).optional().describe("The assignments or events that wait"),
    }),
    async execute(a, ctx) {
      const { me, board } = caller(ctx, "supervisor");
      watch?.add(me.root);
      return { text: askUser(board, a.questions, a.for ?? []) };
    },
  });

  /** After a member's completed turn: an fyi that it has read is closed, without a word to anyone. */
  async function readFyis(paseo: AgentToolContext["paseo"], board: Board, root: string, seat: string, agentId: string) {
    const unread = () => board.open().filter((r) => r.seat === seat && r.type === "fyi" && r.status === "open");
    if (!unread().length) return;
    let closed = 0;
    await sending(board.team, async () => {
      // A turn that has begun meanwhile may be the one that reads it.
      if ((await agentOf(paseo, agentId))?.status !== "idle") return;
      const queued = (await answered(paseo.agents.ref(agentId).queue.list())).items.map((i) => i.text);
      const asking = unansweredBy(board, seat), events = eventStore(root).events.filter(isOpen);
      for (const { id } of unread()) {
        const mark = header(id, workOf(board, id).revision);
        if (queued.some((t) => t.includes(mark)) || compactor.holds(agentId, mark) || asking.has(id)) continue;
        // Closing would mark an event as dealt with: that is the supervisor's to say.
        if (events.some((e) => e.assignment === id || e.assignments?.includes(id))) continue;
        board.close(id, READ);
        setExtraFiles(board, id, []);
        settle(board, id);
        await sweep({ paseo, compactor }, board, id).catch((e) => console.error("[capsule] questions were not withdrawn:", e));
        closed++;
      }
    });
    if (!closed) return;
    const supervisor = board.local().supervisor;
    for (const line of await settleStaff({ paseo, compactor }, board)) if (supervisor) await approvals.tell(supervisor, `staff-${line.split(" ")[0]}-inactive`, "Team changed", line);
    await watch?.startWaiting?.(paseo, board, root);
  }
  if (watch) watch.readFyis = readFyis;

  // Only where the user let the supervisor decide.
  const decides = watch && (approvals.decides = new Decides(approvals, compactor, watch));
  const decider = defineAgentTool({
    name: "decide",
    description: "Answer the permission requests Capsule sent you: allow this once, deny with a hint, or leave it to the user.",
    input: z.object({
      answers: z.array(z.object({
        id: z.string().describe("#… of the request"),
        answer: z.enum(["allow", "deny", "user"]),
        why: z.string().min(1).describe("One line, for the record"),
        hint: z.string().optional().describe("With deny: what to do instead"),
      })).min(1),
    }),
    async execute({ answers }, ctx) {
      const { me } = caller(ctx, "supervisor");
      return { text: (await decides?.decide(ctx.paseo, me.root, answers)) ?? "Nothing waits for you." };
    },
  });

  // A member's report ends its turn, so nothing is added to that.
  return { supervisor: [assign, close, lookupTool("team page and use, then limits", true), rule, keep, teamSkill, staff, trigger, needsUser].map(withNews), seat: [report, ...[lookup, askTool].map(withNews)], bringer, decider: withNews(decider) };
}

/** For a supervisor whose instructions say to approve requests: one may be about to, or an old request may still be in its queue. */
export const oldApprove = defineAgentTool({
  name: "approve",
  description: "No longer needed: Capsule answers permission requests by itself.",
  input: z.looseObject({}),
  execute: () => ({ text: "There is nothing to approve any more. Capsule has answered these requests by itself, or they wait for the user. Go on with your work, or end your turn." }),
});
