// The team page: what matters now, made without a model from what the plugin records. One list of items is made here, and both the supervisor's text and the Team view come
// from it. It names facts and judges nothing. Reading it writes nothing, wakes nobody and sends nothing.
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { copyLabel, shownName, type TeamPage } from "../shared/team.ts";
import type { Approvals } from "./approvals.ts";
import { isBacklog, putOff, shortOf } from "./backlog.ts";
import { beforeReport, causeEntries } from "./causes.ts";
import type { Compactor } from "./compaction.ts";
import { isClosedStatus, type Board } from "./core/board.ts";
import { ownsMatch } from "./core/owns.ts";
import { eventsLine } from "./event-tools.ts";
import { readSettings } from "./event-store.ts";
import { gateState, gateView, notReviewed, unseenBy, waiting as stillOut } from "./gates.ts";
import { leaks, noLogins } from "./knowledge.ts";
import { stored } from "./supervisor.ts";
import { agentOf, extraFiles, type Identity } from "./team.ts";
import { staffCard } from "./staff.ts";
import { waitsOf } from "./approvals.ts";
import { failuresOf, longCommands } from "./signal-rules.ts";
import { limitsFor, readCalls, waiting } from "./signals.ts";
import { readWatch, type Watch } from "./watch.ts";

type Part = "stuck" | "waits" | "proof" | "touch" | "again" | "putoff";
const TITLES: Record<Part, string> = { stuck: "Stuck", waits: "Waiting", proof: "Checked or only said", touch: "Touching", again: "Coming back", putoff: "Decided and put off" };
/** `rank`: what stays when not everything fits. `view`: false where the Team view already shows it under "Needs you", with the member, with its review or on the Tracking page.
 * `listed`: nothing but what the list of open work says, so the message after a compaction leaves it out.
 * `past`: history that leaves the supervisor nothing to decide; that message leaves it out too. */
export type Item = { part: Part; rank: number; text: string; view: boolean; listed?: boolean; past?: true };
export type Page = { items: Item[]; left: number };
export type Sources = { paseo: PaseoApi; approvals: Approvals; watch: Watch; compactor: Compactor };

export const PAGE_MAX = 2_000;
const LINE = 220, LIST = 360, TITLE = 32, COMMAND = 80, GATE = 30 * 60_000, RECENT = 24 * 3_600_000;
const QUIET = "Team page: nothing needs saying; nobody is stuck or waiting for anything.";
const RANK = { user: 90, stuck: 80, later: 70, blocked: 65, decide: 60, close: 50, queued: 48, touch: 45, said: 40, again: 35, putoff: 30, looked: 20 };
/** A message that has waited this long for a member that is not working is stuck, as for the notification. */
const QUEUED = 120_000;

const clip = (s: string, n: number) => { const one = s.replace(/\s+/g, " ").trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };
/** Text that somebody or something else wrote: nothing of it goes on the page if it looks like it holds a secret. The check sees all of it, not the cut line. */
const safe = (s: string, n = COMMAND) => (leaks(s).length ? "(left out: it looks like it holds a secret)" : clip(noLogins(s), n));
const lasted = (ms: number) => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : ms < 48 * 3_600_000 ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / 86_400_000)} days`);
/** How many of the entries, taken from the first on, fit whole in `room` characters: at least one, at most eight. */
function fitting(entries: readonly string[], room: number) {
  let n = 0;
  for (let used = 0; n < Math.min(8, entries.length) && (!n || used + entries[n].length + 2 <= room); n++) used += entries[n].length + 2;
  return n;
}
/** The latest entries that fit, in their order, and a count of the others. */
function list(entries: readonly string[], room = LINE) {
  const n = fitting([...entries].reverse(), room);
  return n < entries.length ? `${entries.slice(-n).join(", ")} and ${entries.length - n} earlier` : entries.join(", ");
}
/** A line that is a list: it loses whole entries, not the end of one. */
const listLine = (start: string, entries: readonly string[]) => `${start}${list(entries, LIST - start.length - 20)}`;

type Member = { name: string; role: Identity["role"]; id: string; agent: PaseoAgent };

/** Uncommitted files, or none without git. */
function uncommitted(root: string): string[] {
  // Without the flag, status rewrites the index to refresh it.
  const r = spawnSync("git", ["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"], { encoding: "utf8", maxBuffer: 1 << 26 });
  const out: string[] = [], parts = r.status === 0 ? r.stdout.split("\0") : [];
  for (let i = 0; i < parts.length; i++) {
    const [flags, path] = [parts[i].slice(0, 2), parts[i].slice(3)];
    if (/[RC]/.test(flags)) i++;
    if (path && !path.startsWith(".team/")) out.push(path);
  }
  return out;
}

const reportFile = (board: Board, id: string, seat: string) => join(board.team, "out", `${id}-${seat}.md`);
const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

/** What the latest report on a blocked assignment asks or says, or nothing. */
function blocker(report: string) {
  const last = report.split(/^(?=# A-\d+ r\d+ )/m).at(-1)!;
  return [...last.matchAll(/^Question: (.+)$/gm)].at(-1)?.[1] ?? last.split("\n\n")[1]?.trim() ?? "";
}

export async function teamPage({ paseo, approvals, watch, compactor }: Sources, board: Board, root: string, now = Date.now()): Promise<Item[]> {
  const items: Item[] = [];
  const add = (part: Part, rank: number, text: string, view = true, listed?: boolean, max = LINE) => items.push({ part, rank, text: clip(text, max), view, listed });
  const local = board.local(), seats = board.seats(), rows = board.rows();
  const titles = new Map(rows.map((r) => [r.id, r.summary.trim()]));
  // A clone is not among the members: whose it is, not its name, says what to call it ("api-2, clone 1").
  const who = (seat: string) => { const clone = board.copies()[seat]; return clone ? copyLabel(seat, clone.of) : shownName(seat, board.members()); };
  /** An id alone says nothing to a reader: with its short title from the board. */
  const named = (id: string) => { const title = titles.get(id); return !title ? id : leaks(title).length ? `${id} (title left out)` : `${id} "${clip(noLogins(title), TITLE)}"`; };
  const open = rows.filter((r) => !isClosedStatus(r.status)), gates = gateState(board);
  const reportedAt = (id: string, seat: string) => { try { return statSync(reportFile(board, id, seat)).mtimeMs; } catch { return undefined; } };
  const recent = (id: string, seat: string) => { const at = reportedAt(id, seat); return at !== undefined && now - at <= RECENT; };
  const age = (id: string, seat: string) => { const at = reportedAt(id, seat); return at === undefined ? "" : ` (${lasted(now - at)})`; };
  const working = (seat: string) => open.filter((r) => r.seat === seat && r.status === "open" && r.type !== "fyi").map((r) => r.id);

  const ids: [string, Identity["role"], string | undefined][] = [["supervisor", "supervisor", local.supervisor], ...seats.map((s) => [s.name, "seat", local.seats?.[s.name]] as [string, "seat", string | undefined])];
  const members = (await Promise.all(ids.map(async ([name, role, id]) => { const agent = await agentOf(paseo, id); return agent && !agent.archivedAt ? { name, role, id: id!, agent } : undefined; }))).filter((m): m is Member => !!m);
  const asking = approvals.pending(root);

  const { ranAt } = readWatch(root), limits = limitsFor(board);
  for (const m of members) {
    const on = working(m.name), where = on.length ? ` on ${list(on.map(named), 60)}` : "";
    if (m.agent.status === "error") add("stuck", RANK.stuck, `${who(m.name)}'s agent shows an error${where}`, false);
    // Permissions and queues are read here from their own source; of what Watch noticed only the missing reports are new.
    for (const t of watch.view(board, root, m.name, m.agent)) if (t.kind === "silent") add("stuck", RANK.stuck, `${who(m.name)}: ${safe(t.text, LINE).replace(/A-\d+/, named)}`, false);
    const compaction = compactor.view(root, m.id);
    if (compaction.held) add("stuck", RANK.stuck, `${who(m.name)}'s messages are on hold: ${safe(compaction.held, LINE)}`, false);
    if (compaction.compacting) add("waits", RANK.queued, `${who(m.name)} is compacting its history; messages to it wait`, false);
    // A seat that has reported and left a server running still counts as running in Paseo.
    const busy = m.agent.status === "running" && !approvals.reported.has(m.id);
    const queue = compactor.active(m.id) ? undefined : await paseo.agents.ref(m.id).queue.list().catch(() => undefined);
    const queued = queue?.items.filter((i) => i.state === "queued") ?? [];
    if (queued.length) {
      const waited = now - Math.min(...queued.map((i) => Date.parse(i.enqueuedAt)));
      const about = [...new Set(queued.flatMap((i) => /\[assignment: (A-\d+)/.exec(i.text)?.[1] ?? []))];
      const what = `${queued.length} message${queued.length === 1 ? "" : "s"} for ${m.name === "supervisor" ? m.name : who(m.name)}${about.length ? ` (${list(about)})` : ""}, the oldest for ${lasted(waited)}`;
      const paused = queue!.held || queued.some((i) => i.held), stuck = paused || (waited >= QUEUED && !busy && m.agent.status !== "initializing" && !m.agent.pendingPermissions.length);
      // The member list shows a stuck queue with the member, not one that waits its turn.
      if (stuck) add("stuck", RANK.stuck, `Not being delivered${paused ? ", the queue is paused" : ""}: ${what}`, false);
      else add("waits", RANK.queued, `Queued: ${what}`);
    }
    if (!busy || compactor.active(m.id)) continue;
    // Without a recorded start of the turn, an older call could pass for one that is running now.
    const since = ranAt?.[m.id];
    if (!since) continue;
    const turn = await readCalls(paseo, m.id, since);
    // A call that waits for a permission is a wait for the user, not a long command.
    if (!m.agent.pendingPermissions.length && !asking.some((a) => a.agentId === m.id)) {
      const long = longCommands({ calls: turn, waits: waitsOf(root, m.name) }, now, limits.command_minutes)[0];
      // Other tools that are still running.
      const other = turn.find((c) => c.end === undefined && c.command === undefined && !c.reading && limits.command_minutes && now - c.start >= limits.command_minutes * 60_000);
      if (long) add("stuck", RANK.stuck, `${who(m.name)} has had ${long.command ? `the command \`${safe(long.command)}\`` : "one of its commands"} running for ${lasted(long.ran)}${where}`);
      else if (other) add("stuck", RANK.stuck, `${who(m.name)} has had the tool ${other.tool} running for ${lasted(now - other.start)}${where}`);
    }
    for (const f of failuresOf(turn, now, limits.failures)) add("stuck", RANK.stuck, `${who(m.name)}: ${f.tool} failed ${f.count} times in this turn${where}${f.last.command ? `, last \`${safe(f.last.command)}\`` : ""}`);
  }
  // Found at a review's report, and not yet on any message.
  for (const s of waiting(root)) add("touch", RANK.touch, s.text);

  for (const a of asking) add("waits", RANK.user, `${who(a.member)} has waited ${lasted(now - a.since)} for the user's approval: ${safe(a.title)}: ${safe(a.what)}`, false);
  for (const s of gateView(board).skips) add("waits", RANK.user, `The user is asked to skip the ${s.needs} of ${named(s.assignment)} (${lasted(now - Date.parse(s.at))})`, false);
  const card = staffCard(board);
  if (card) add("waits", RANK.user, `The user is asked about: ${card.items.map((i) => `${i.action} ${i.member}`).join(", ")} (${lasted(now - Date.parse(card.at))})`, false);
  try {
    for (const q of readSettings(root)?.asks ?? []) add("waits", RANK.user, `The user is asked whether the trigger ${q.spec.name} may run (${lasted(now - q.at)})`, false);
    const events = eventsLine(root);
    if (events) add("waits", RANK.close, events);
  } catch (e) { console.error("[capsule] the events could not be read:", e); }
  const cut = watch.interrupted(board, root, members.map(({ agent, name, role }) => ({ agent, me: { root, role, seat: name } })));
  if (cut) {
    const say = (text: string) => `${text} It waits for the user to press Continue${cut.at ? `; last at work ${lasted(now - Date.parse(cut.at))} ago` : ""}.`;
    const titled = say(cut.text.replace(/A-\d+/g, named));
    add("waits", RANK.user, titled.length <= LINE ? titled : say(cut.text), false);
  }

  for (const r of open) {
    const asks = /^(blocked|error|needs input)/.test(r.status) ? blocker(read(reportFile(board, r.id, r.seat))) : "";
    const why = asks ? `: ${safe(asks, 120)}` : "";
    // The member list shows the status, not what blocks.
    if (/^(blocked|error)/.test(r.status)) add("stuck", RANK.blocked, `${named(r.id)} (${who(r.seat)}) is ${r.status}${age(r.id, r.seat)}${why}`, !!why);
    else if (r.status === "needs input") add("waits", RANK.blocked, `${named(r.id)} (${who(r.seat)}) needs input from the supervisor${age(r.id, r.seat)}${why}`, !!why);
    const g = gates.gates[r.id];
    if (!g || g.stage === "passed" || (g.skipped && r.status === "reported")) continue;
    const kind = g.stage === "check" ? "check" : "review", by = g[kind];
    const open = stillOut(g), both = open.map((p) => `its ${p.kind} by ${p.seat}`).join(" and ") || (g.stage !== "work" && by ? `its ${kind} by ${by}` : "");
    // The Team view says this with the review itself.
    if (g.stop) add("waits", RANK.decide, `${named(r.id)} waits for the supervisor to decide: its ${g.by ?? "review"} found problems again`, false);
    else if (both) {
      const waited = now - g.at;
      if (waited >= GATE) add("stuck", RANK.stuck, `${named(r.id)} has waited ${lasted(waited)} for ${both}`);
      else add("waits", RANK.close, `${named(r.id)} waits for ${both} (${lasted(waited)})`, false);
    }
  }
  const toClose = open.filter((r) => r.status === "reported");
  if (toClose.length) add("waits", RANK.close, listLine("Reported, waiting for the supervisor to close: ", toClose.map((r) => `${named(r.id)}${age(r.id, r.seat)}`)), false, true, LIST);

  // Certain or only said: what is reported and open, and what was closed lately. A review assignment is the looking itself.
  const causes = causeEntries(board);
  // A linked review says that somebody looked, not at which version or what came of it. Only a gate puts work under "Passed".
  const reviewed = (r: (typeof rows)[number]) => r.type === "review" && /^(reported|done|closed)/.test(r.status)
    && [...read(reportFile(board, r.id, r.seat)).matchAll(new RegExp(`^# ${r.id} r\\d+ ${r.seat}: (\\w+) \\(`, "gm"))].at(-1)?.[1] === "done";
  const linked = new Map<string, string[]>();
  for (const e of causes) if (e.of && rows.some((r) => r.id === e.assignment && reviewed(r))) linked.set(e.of, [...new Set([...(linked.get(e.of) ?? []), e.assignment])]);
  const looked: string[] = [], said: string[] = [], skipped: string[] = [], settled = new Map<string, string[]>();
  for (const r of rows) {
    if (r.seat === "supervisor" || r.type === "fyi" || r.type === "review" || gates.subs[r.id] || /^cancelled/.test(r.status)) continue;
    const g = gates.gates[r.id];
    const lately = r.status === "reported" || (isClosedStatus(r.status) && (recent(r.id, r.seat) || now - Date.parse(g?.settled?.at ?? "") <= RECENT));
    const reviews = lately || !isClosedStatus(r.status) ? linked.get(r.id) : undefined;
    // Not cut at LINE: every review is named.
    if (reviews) items.push({ part: "proof", rank: RANK.said, view: true, text: `${named(r.id)} was looked at in ${reviews.join(", ")}: read ${reviews.length === 1 ? "that report" : "those reports"}. This page does not know whether the latest report is covered or findings were settled.` });
    if (!lately) continue;
    // A consult or an incident changes no files, so there is nothing to review.
    if (!g) { if (!reviews && !/^(consult|incident)$/.test(r.type)) said.push(named(r.id)); }
    // Also when a check passed afterwards: nobody who raised the findings saw what became of them.
    else if (g.settled) settled.set(unseenBy(g), [...(settled.get(unseenBy(g)) ?? []), named(r.id)]);
    else if (g.skipped) skipped.push(named(r.id));
    else if (g.stage === "passed") {
      looked.push(`${named(r.id)} (${[g.review && "review", g.check && "check"].filter(Boolean).join(", ")})`);
      const later = notReviewed(board, root, r.id);
      if (later) add("proof", RANK.later, `${named(r.id)}: committed after it passed, and not looked at: ${later.split(", ").map((c) => c.slice(0, 7)).join(", ")}`);
    }
  }
  if (said.length) add("proof", RANK.said, listLine("Only the author's report, no review or check: ", said), true, undefined, LIST);
  for (const [who, of] of settled) add("proof", RANK.said, listLine(`Findings settled by the supervisor, the result not seen again by ${who === "reviewer" ? "a reviewer" : `the ${who}`}: `, of), true, undefined, LIST);
  const past = (part: Part, rank: number, text: string) => items.push({ part, rank, text: clip(text, LIST), view: true, past: true });
  if (skipped.length) past("proof", RANK.said, listLine("Review or check skipped by the user: ", skipped));
  if (looked.length) past("proof", RANK.looked, listLine("Passed: ", looked));

  let backlog: string[];
  try { backlog = stored(board).filter(isBacklog).map((i) => safe(shortOf(i), 100)); }
  catch (e) {
    console.error("[capsule] the backlog could not be read:", e);
    backlog = ["(it could not be read)"];
  }
  const risks = putOff(board).filter((p) => p.kind === "risk").map((p) => (p.text ? `${p.key} ${safe(p.text, 90)}` : p.key));
  // Not in the view's "Worth knowing": it shows them on the Tracking page.
  for (const [title, of] of [["Backlog: ", backlog], ["Accepted risks: ", risks]] as const) {
    if (of.length) add("putoff", RANK.putoff, listLine(title, of), false, undefined, LIST);
  }

  // What touches each other.
  const openSteps = (id: string) => { const g = gates.gates[id]; return !g ? "" : stillOut(g).map((p) => p.kind).join(" and ") || (g.stage === "review" || g.stage === "check" ? g.stage : ""); };
  const dirty = open.some((r) => openSteps(r.id)) ? uncommitted(root) : [];
  for (const r of open) {
    const g = gates.gates[r.id], out = openSteps(r.id);
    if (!g || !out || g.skipped) continue;
    const owns = seats.find((s) => s.name === r.seat)?.owns ?? [];
    const n = dirty.filter((f) => ownsMatch(f, owns)).length;
    if (n) add("touch", RANK.touch, `The ${out} of ${named(r.id)} is open while ${n} file${n === 1 ? "" : "s"} in ${who(r.seat)}'s folders ${n === 1 ? "is" : "are"} not committed`);
  }
  const extras = new Map(seats.map((s) => [s.name, extraFiles(board, s.name)]));
  for (const [seat, files] of extras) for (const file of files) {
    const owner = seats.find((s) => s.name !== seat && ownsMatch(file, s.owns ?? []))?.name;
    const theirs = owner ? open.filter((r) => r.seat === owner && r.type !== "fyi").map((r) => r.id) : [];
    if (theirs.length) add("touch", RANK.touch, `${seat} may edit ${safe(file)}, in ${owner}'s folders, while ${owner} has ${list(theirs.map(named), 60)} open`);
    for (const [other, more] of extras) if (other > seat && more.includes(file)) add("touch", RANK.touch, `${seat} and ${other} may both edit ${safe(file)}`);
  }

  // What comes back: follow-ups and recorded links, never titles. Finished work shares one line.
  const parent = new Map(causes.flatMap((e) => (e.of ? [[e.assignment, e.of] as const] : [])));
  const rootOf = (id: string) => { const seen = new Set<string>(); while (parent.has(id) && !seen.has(id)) { seen.add(id); id = parent.get(id)!; } return id; };
  const families = new Map<string, typeof rows>();
  for (const r of rows) if (!gates.subs[r.id] && !/^cancelled/.test(r.status)) families.set(rootOf(r.id), [...(families.get(rootOf(r.id)) ?? []), r]);
  const finished: { id: string; times: number }[] = [];
  for (const [first, family] of families) {
    const going = family.some((r) => !isClosedStatus(r.status));
    if (!going && !family.some((r) => recent(r.id, r.seat))) continue;
    // A review of the work is not the work coming back; a fix is, also one that is linked to the review.
    const own = family.filter((r) => r.id === first || r.type !== "review");
    const mine = new Set(own.map((r) => r.id));
    const back = causes.filter((e) => mine.has(e.assignment) && e.cause !== "first" && e.cause !== "answer" && e.by === "supervisor" && !beforeReport(e));
    const rounds = own.reduce((n, r) => n + (gates.gates[r.id]?.round ?? 0), 0);
    const after = own.filter((r) => r.id !== first).map((r) => r.id);
    if (!after.length && back.length < 2 && rounds < 2) continue;
    if (!going) { finished.push({ id: first, times: after.length + back.length + rounds }); continue; }
    const why = [["seat_mistake", "the member's mistake"], ["unclear_request", "an unclear request"], ["other_seat", "another seat's part"], ["new_request", "a new request"]]
      .flatMap(([cause, words]) => { const n = back.filter((e) => e.cause === cause).length; return n ? [`${n} for ${words}`] : []; }).join(", ");
    const said = [after.length ? `followed by ${list(after)}` : "", back.length ? `sent back ${back.length} time${back.length === 1 ? "" : "s"} (${why})` : "", rounds ? `${rounds} round${rounds === 1 ? "" : "s"} of findings` : ""].filter(Boolean).join("; ");
    add("again", RANK.again + Math.min(4, after.length + back.length + rounds), `${named(first)}: ${said}`);
  }
  if (finished.length) {
    const start = `Finished in the last day after coming back: ${finished.length === 1 ? "" : `${finished.length}, most often `}`;
    const most = finished.sort((a, b) => b.times - a.times).slice(0, 5).map((f) => `${named(f.id)} (${f.times} time${f.times === 1 ? "" : "s"})`);
    past("again", RANK.looked, `${start}${most.slice(0, fitting(most, LIST - start.length)).join(", ")}`);
  }

  // No cost: Paseo gives a plugin token totals per session and nothing per piece of work.
  return items;
}

function render({ items, left }: Page, title = true): string {
  if (!items.length) return QUIET;
  const parts = (Object.keys(TITLES) as Part[]).flatMap((part) => { const of = items.filter((i) => i.part === part); return of.length ? [`${TITLES[part]}:`, ...of.map((i) => `- ${i.text}`)] : []; });
  return [...(title ? ["Team page"] : []), ...parts, ...(left ? [`(${left} less important left out)`] : [])].join("\n");
}

/** Keeps the most important items that fit in PAGE_MAX characters of text, and counts the rest. */
export function fit(all: Item[]): Page {
  const ranked = [...all].sort((a, b) => b.rank - a.rank);
  let n = ranked.length;
  while (n > 1 && render({ items: ranked.slice(0, n), left: ranked.length - n }).length > PAGE_MAX) n--;
  return { items: ranked.slice(0, n), left: ranked.length - n };
}

export const pageText = (items: Item[]) => render(fit(items));

/** For the message after a compaction, which has its own title and lists the open work: the text, or "" when there is nothing to add. */
export async function pageAfter(sources: Sources, board: Board, root: string): Promise<string> {
  const items = (await teamPage(sources, board, root)).filter((i) => !i.listed && !i.past);
  return items.length ? render(fit(items), false) : "";
}

/** For the Team view: without what it shows elsewhere, by heading. Fitted after that, so that what is not shown takes no room. */
export function pageView(all: Item[], sent: string[] = [], changed: string[] = [], staffed: string[] = []): TeamPage {
  const { items, left } = fit(all.filter((i) => i.view));
  const groups = (Object.keys(TITLES) as Part[]).flatMap((part) => { const lines = items.filter((i) => i.part === part).map((i) => i.text); return lines.length ? [{ title: TITLES[part], lines }] : []; });
  const more = [{ title: "Changes to the team", lines: staffed }, { title: "Signals sent", lines: sent }, { title: "Skill changes", lines: changed }];
  return { groups: [...groups, ...more.filter((g) => g.lines.length)], left };
}
