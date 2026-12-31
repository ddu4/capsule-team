// What a permission request is, whether it waits for the user, and what is worth a look afterwards.
// It guards against mistakes, not malice: a script a seat runs can still do anything.
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { TOOL_NAMES } from "../shared/team.ts";
import { worthIn } from "./audit.ts";
import { bounded } from "./bound.ts";
import { claudeCall, isClaude, ownPlan } from "./claude.ts";
import { follow } from "./commands.ts";
import { onlyReads } from "./reads.ts";
import { decideTool, toolCall, toolPrefix } from "./tool-name.ts";
import { PASEO_BYPASS } from "./programs.ts";
import { canonical, ofOthers, real, within, type Context, type Request } from "./scope.ts";
import { setsVariables, unsure, type Grant } from "./standing.ts";
import { hookWritten, readStop, stopAt, stopsIn, teamFile } from "./stops.ts";
import { mcpDanger, productionBranch, readsSecret, riskyTool, stopped, targetsOf, underGithub, whose, type ReasonId, type Stop } from "./danger.ts";

export type { Context, Request } from "./scope.ts";
export const PATH_TITLE = "Access paths outside trusted directories";

type Raw = { toolCall?: { kind?: string; locations?: { path?: unknown }[]; rawInput?: Record<string, unknown> }; _meta?: Record<string, { readOnly?: unknown } | undefined> };
const raw = (r: Request) => (r.metadata?.rawRequest ?? {}) as Raw;
export const command = (r: Request) => {
  if (!isClaude(r)) return r.detail?.type === "shell" ? r.detail.command : undefined;
  const call = claudeCall(r);
  return "command" in call ? call.command : undefined;
};
/** Claude's requests list no actions: its answer is a plain allow or deny. Where actions are listed, one of them has to allow once. */
export const answerable = (r: Request) => (r.provider === "claude" && !r.actions?.length) || r.actions?.some((a) => a.id === "allow_once" && a.behavior === "allow") === true;

type Files = { filePath?: string } | undefined;
const files = (r: Request) => {
  const call = raw(r).toolCall;
  const named = [...(call?.locations ?? []).map((l) => l.path), call?.rawInput?.fileName, call?.rawInput?.path].filter((v): v is string => typeof v === "string" && v !== "");
  // Paseo's own field falls back to the tool's name ("apply_patch") when the request names a file elsewhere.
  return [...new Set(named.length ? named : [(r.detail as Files)?.filePath ?? ""].filter(Boolean))];
};

/** The files that a request of the built-in edit tool names, and where a move takes its file from. */
export const editedFiles = (r: Request) => {
  if (isClaude(r)) { const call = claudeCall(r); return "paths" in call && call.edits ? call.paths : []; }
  return r.name === "edit" && !mcpTool(r) ? [movedFrom(r) ?? "", ...files(r)].filter((f) => f && f !== "apply_patch") : [];
};

/**
 * The MCP tool a request is for, or undefined for Copilot's built-in tools. Copilot guesses a label for MCP tools from their name (get_x is "read",
 * write_x "edit", run_x "execute"), and Paseo passes it on as `name` with the tool's arguments in `detail`, so neither can be trusted. The raw kind can:
 * built-in tools have their own, every MCP tool has "other".
 */
export function mcpTool(r: Request): { server: string; tool: string } | undefined {
  if (r.mcp) return r.mcp;
  if (r.provider === "claude") return;
  const call = raw(r).toolCall;
  if (["read", "edit", "execute", "fetch"].includes(call?.kind ?? "")) return;
  // Another provider may not send Copilot's raw request. Then Paseo's own description of the call has to do.
  if (!call?.kind && ["shell", "read", "edit", "write", "search", "fetch"].includes(r.detail?.type ?? "")) return;
  // Without a path argument, Paseo puts "<server>-<tool>" where the file would be. With one, the server stays unknown.
  const name = (r.detail as Files)?.filePath ?? "";
  const given = call?.locations?.length || ["path", "filePath", "file"].some((k) => k in (call?.rawInput ?? {}));
  return !given && /^paseo-\w+$/.test(name) ? { server: "paseo", tool: name.slice(6) } : { server: "", tool: r.title ?? r.name };
}
const list = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** For people: what the request does (`title`), and everything it touches, uncut (`what`). Workspace paths are shown relative to it. */
export function describe(r: Request, root: string): { title: string; what: string } {
  const short = (text: string) => text.replace(`cd ${root} && `, "").replaceAll(`${root}/`, "");
  const mcp = mcpTool(r);
  if (mcp) return { title: `wants to use ${mcp.server ? `${mcp.server}: ` : "the MCP tool "}${mcp.tool}`, what: JSON.stringify(raw(r).toolCall?.rawInput ?? r.input ?? {}, null, 1) };
  if (isClaude(r)) return describeClaude(r, root, short);
  const text = command(r);
  const paths = files(r).map(short);
  if (r.title === PATH_TITLE) return { title: "wants to reach files outside the workspace", what: [text && short(text), ...paths].filter(Boolean).join("\n") };
  if (text !== undefined) {
    const names = ((raw(r).toolCall?.rawInput?.commands ?? []) as unknown[]).map((c) => (typeof c === "string" ? c : String((c as { identifier?: unknown }).identifier)));
    return { title: runs(names), what: short(text) };
  }
  const from = r.name === "edit" ? movedFrom(r) : undefined;
  if (from !== undefined) return { title: `wants to move ${short(from) || "a file"} to ${paths.join(", ")}`, what: [short(from) || "(the old place is not named)", ...paths].join("\n") };
  if (r.name === "edit") return { title: `wants to ${deletes(r) ? "delete" : "edit"} ${paths.length === 1 ? paths[0] : `${paths.length} files`}`, what: paths.join("\n") };
  return { title: r.kind === "question" ? "has a question" : `wants to use ${r.title ?? r.name}`, what: [r.description ?? r.title ?? r.name, ...paths].join("\n") };
}

const runs = (all: readonly string[]) => {
  const names = [...new Set(all)];
  return `wants to run ${names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : list(names) || "a command"}`;
};

/** Programs whose first word says what they do. */
const SUBCOMMANDS = new Set("gh npm pnpm yarn bun cargo go make docker kubectl terraform vercel az gcloud aws brew pip".split(" "));

/** The programs that a command runs, with their subcommand, as Copilot names them. */
function programs(text: string, root: string): string[] {
  const names: string[] = [];
  try {
    bounded(text, () => follow(text, { root, cwd: root, role: "seat", seat: "", owners: [] }, (p) => {
      const first = p.step.plain[0] ?? "", sub = p.sub || (SUBCOMMANDS.has(p.program) && /^[a-z][\w:-]*$/i.test(first) ? first : "");
      if (p.program && p.program !== "cd") names.push(sub ? `${p.program} ${sub}` : p.program);
    }));
  } catch { return []; }
  return names;
}

function describeClaude(r: Request, root: string, short: (text: string) => string): { title: string; what: string } {
  const input = (r.input ?? {}) as Record<string, unknown>, call = claudeCall(r);
  if (r.kind === "question") return { title: "has a question", what: r.title ?? r.description ?? r.name };
  if (r.kind === "plan") return { title: "has a plan to approve", what: String(r.metadata?.planText ?? input.plan ?? r.title ?? r.name) };
  if ("command" in call) return { title: runs(programs(call.command, root)), what: short(call.command) };
  if ("paths" in call) {
    const paths = call.paths.map(short), verb = call.edits ? (r.name === "Write" ? "write" : "edit") : "read";
    return { title: `wants to ${verb} ${paths.length === 1 ? paths[0] : "files"}`, what: paths.join("\n") || JSON.stringify(input, null, 1) };
  }
  return { title: `wants to use ${r.name}`, what: JSON.stringify(input, null, 1) };
}

/** A patch can also delete or move a file. Copilot asks about both as an edit. */
const deletes = (r: Request) => r.title === "Delete file" || /^\+\+\+ (b\/|\/)?dev\/null$/m.test(String(raw(r).toolCall?.rawInput?.diff ?? ""));
/** Where a patch moves its file from. Copilot names only the new place as the file; the old one is in the first line of the diff. */
function movedFrom(r: Request): string | undefined {
  const input = raw(r).toolCall?.rawInput ?? {};
  const first = String(input.diff ?? "").trimStart().split("\n", 1)[0];
  const end = ` b${String(input.fileName)}`;
  const from = first.startsWith("diff --git a/") && first.endsWith(end) ? first.slice("diff --git a".length, -end.length) : undefined;
  if (from !== undefined && from !== input.fileName) return from;
  return /^move\b/i.test(r.title ?? "") ? "" : undefined;
}

// ---------- the answer ----------
const BYPASS = {
  seat: "Members reach the supervisor only through Capsule's report tool. If you need a decision, call report with status needs_input and your question, then end your turn. The answer arrives as a message; there is nothing to subscribe to or wait for.",
  supervisor: "The supervisor reaches members only through Capsule's assign tool (with follow_up to continue an assignment). Reports arrive as messages; there is nothing to subscribe to.",
};
const answering = (provider: string) => `Answer only the permission requests that Capsule sends you, with the ${decideTool(provider)} tool; search for it if it is not loaded. All others are the user's.`;
/** Tools of other servers whose name says that they send, publish or delete something. */
const READS_FIRST = /^(get|list|read|search|find|fetch|show|describe|view|query|check|count|lookup|browse|diff|inspect|poll|is|has)$/i, READS_LAST = /^(status|state|info|logs?|history|list)$/i;
/** `get_post` and `list_merge_requests` read, and so does `deploy_status`: the first word says what it does, and a name of an action followed by a state only asks for that state. */
const reads = (tool: string) => { const w = tool.split(/[_-]/).filter(Boolean); return !/(^|[_-])(and|or|then)[_-]/i.test(tool) && (READS_FIRST.test(w[0] ?? "") || (/^(deploy|publish|release)$/i.test(w[0] ?? "") && w.length > 1 && READS_LAST.test(w.at(-1)!))); };
const REACHES = /(^|[_-])(send|post|publish|deploy|release|delete|merge|push|upload|reply|submit|provision|destroy|restart)([_-]|$)|(^|_)create_(or_update|issue|pull_request|repository|release|gist|branch)/i;
/** Tools of a forge that commit, push, open a request or write an issue. */
const GIT_WORK = /pull_?request|merge_?request|(^|_)(push|commit|branch|issue)(es|s)?(_|$)|(^|_)(create_or_update|push|delete)_files?$/i;
/** Paseo's own tools that change what the user's Paseo runs. */
const PASEO_CHANGES = /archive|delete|kill|remove|stop|cancel|restart|reload|install|update|send|respond|prompt/i;
/** And those that start something that Capsule does not judge. A Claude member's is the user's, as his own Paseo; the others' go to whoever decides. */
const PASEO_STARTS = new Set("create_agent create_terminal create_workspace run_schedule_once resume_schedule start_workspace_script set_agent_mode".split(" "));
/** A team watches with Capsule's triggers, so a member makes no new timer of Paseo's. Those that exist are left alone. */
const TIMER = /^create_(schedule|heartbeat)$/, TIMER_COMMAND = /^changes your own Paseo \(paseo (schedule|heartbeat) create\)$/;
const noTimer = (provider: string, role: Context["role"]) => `Not made. A team uses Capsule's triggers instead of Paseo's heartbeats and schedules. ${role === "supervisor"
  ? `Offer the user a trigger now, or add one with ${toolCall(toolPrefix(`${provider}/`), "trigger")} (action add, name, watches, a command that lists what is new, every in minutes)`
  : "Only the supervisor adds one, so report what to watch, with which command and how often"}.`;

/** What a member is told who asks for a new heartbeat or schedule, as a tool or as a command. It never becomes a card. */
export function timerRefusal(r: Request, context: Context): string | undefined {
  const tool = mcpTool(r)?.server === "paseo" ? mcpTool(r)!.tool : r.name.match(/^mcp__paseo__(.+)$/)?.[1];
  if (tool) return TIMER.test(tool) ? noTimer(r.provider, context.role) : undefined;
  const text = command(r);
  if (text === undefined) return;
  // A command that cannot be read is left to whoever asks next.
  try {
    const where = { ...context, root: realpathSync(context.root), alias: context.root, cwd: folderOf(r, context.cwd) };
    return bounded(text, () => stopsIn(text, where)).some((s) => TIMER_COMMAND.test(s.why)) ? noTimer(r.provider, context.role) : undefined;
  } catch { return; }
}
/** A mode in which an agent asks for nothing: a matter of access rights, which are the user's. */
const UNASKING = /bypass|allow.?all|yolo|full.?access|autopilot/i;

/** The values of the arguments that name a file. */
function pathsIn(value: unknown, key = ""): string[] {
  if (typeof value === "string") return /path|file|destination|target|source|uri/i.test(key) ? [value.replace(/^file:\/\//, "")] : [];
  return value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => pathsIn(v, Array.isArray(value) ? key : k)) : [];
}

type Judged = { deny?: string;
  /** The one thing that would settle it from now on if the user allowed it for good, and what of that it uses already. */ offer?: Grant; standing?: string;
  /** Why a person may want to know about it afterwards. */ worth?: string };
/** `deny`: declined, and this tells the agent what to do instead. `stop`: why it waits for the user; everything else is approved. `user`: the supervisor may not answer it instead. */
export type Judgement = Judged & ({ stop: string; user: boolean; /** It names production, though what Capsule could tell only reads. */ production?: true; /** It runs hidden text, which nobody can allow without reading it. */ hidden?: true; sends?: string } | { stop?: undefined; user?: undefined; production?: undefined; hidden?: undefined; sends?: undefined });

/** It waits, for one reason or for several. The first one is shown. */
const waits = (stops: readonly Stop[], text = "") => ({ stop: stops[0].why, ...whose(stops, text), ...(stops.some((s) => s.id === "hidden") ? { hidden: true as const } : {}), ...(stops.some((s) => s.sends) ? { sends: stops.map((s) => s.sends ?? "").join("\0") } : {}) });
const wait = (id: ReasonId, why: string) => waits([stopped(id, why)]);

/** The folder a request runs in: what it is judged in, and where its files are compared before an allow. */
export const folderOf = (r: Request, cwd: string) => (r.detail?.type === "shell" && r.detail.cwd ? real(resolve(cwd, r.detail.cwd)) : realpathSync(cwd));

/** Claude Code's tools that pass unasked but leave something behind for later or for others. */
const LASTING = /^(CronCreate|CronDelete|SendMessage|ScheduleWakeup)$/;

/** A call of one of Capsule's own tools. */
export function ownTool(r: Request): boolean {
  const mcp = mcpTool(r);
  return mcp?.server === "paseo" && (TOOL_NAMES as readonly string[]).includes(mcp.tool);
}

/** Whether all that a request does is read, so that it may run in a turn that may not change things. */
export function plainRead(r: Request, where?: { cwd: string; root: string }): boolean {
  const mcp = mcpTool(r);
  if (mcp) return (mcp.server === "paseo" && (TOOL_NAMES as readonly string[]).includes(mcp.tool)) || reads(mcp.tool);
  if (r.provider === "claude" && r.name.startsWith("mcp__")) return reads(r.name.split("__").slice(2).join("__"));
  const claude = isClaude(r) ? claudeCall(r) : undefined;
  if (claude && "paths" in claude) return !claude.edits;
  if (claude && "pass" in claude) return !LASTING.test(r.name);
  const text = command(r);
  if (text !== undefined) return bounded(text, () => onlyReads(text, process.env, where && { ...where, cwd: folderOf(r, where.cwd) })) === undefined;
  return ["read", "search", "fetch"].includes(r.detail?.type ?? "") && r.name !== "edit" && r.title !== PATH_TITLE;
}

/** Anything unexpected waits for the user. */
export function judge(r: Request, context: Context & { standing?: readonly { key: string }[] }): Judgement {
  try {
    if (r.kind !== "tool") return wait("question", r.kind === "question" ? "asks a question" : `asks about a ${r.kind}`);
    const timer = timerRefusal(r, context);
    if (timer) return { deny: timer };
    if (!answerable(r)) return wait("once-impossible", "cannot be allowed once");
    const mcp = mcpTool(r);
    const claude = isClaude(r) ? claudeCall(r) : undefined;
    if (r.provider === "claude" && !r.mcp && r.name.startsWith("mcp__")) {
      // Paseo did not name the server; the tool's own name is read all the same.
      const tool = r.name.split("__").slice(2).join("__") || r.name, input = raw(r).toolCall?.rawInput ?? r.input ?? {};
      const danger = readsSecret(tool) || (!reads(tool) && (mcpDanger(tool, input) || !!teamFile({ ...context, root: real(context.root), alias: context.root }, pathsIn(input).map((p) => resolve(context.cwd, p)))));
      return waits([stopped("unknown-tool", `uses a tool Capsule does not know (${r.name})`, danger)]);
    }
    if (claude && "deny" in claude) return claude;
    if (claude && "stop" in claude) return wait(claude.id, claude.stop);
    if (claude && "pass" in claude) return {};
    // Server "paseo" carries Paseo's own tools and those that any plugin adds, Capsule's among them.
    const paseo = mcp?.server === "paseo", ours = paseo && (TOOL_NAMES as readonly string[]).includes(mcp.tool);
    if (paseo && PASEO_BYPASS.has(mcp.tool)) return { deny: context.decides && context.role === "supervisor" && mcp.tool === "respond_to_permission" ? answering(r.provider) : BYPASS[context.role] };
    if (paseo && !ours && PASEO_CHANGES.test(mcp.tool) && !reads(mcp.tool)) return wait("paseo-agents", `changes agents in your own Paseo (${mcp.tool})`);
    if (paseo && PASEO_STARTS.has(mcp.tool)) {
      const input = raw(r).toolCall?.rawInput ?? r.input ?? {};
      const danger = r.provider === "claude" || mcp.tool === "set_agent_mode" || UNASKING.test(JSON.stringify(targetsOf(input))) || mcpDanger(mcp.tool, input);
      return wait(danger ? "paseo-agents" : "paseo-starts", `starts work in your own Paseo that Capsule does not check (${mcp.tool})`);
    }
    // Also where the tool's name says that it only reads.
    if (mcp && !ours && readsSecret(mcp.tool)) return waits([stopped("secrets", `reads the value of a secret (${mcp.tool})`)]);
    const given = mcp && !ours && !reads(mcp.tool) ? raw(r).toolCall?.rawInput ?? r.input ?? {} : undefined;
    // A tool of another server can change the team's files too.
    const at = given === undefined ? [] : pathsIn(given).map((p) => resolve(context.cwd, p)), top = { ...context, root: real(context.root), alias: context.root };
    const held = given === undefined ? undefined : teamFile(top, at);
    if (held) return wait("team-files", held);
    // A tool of another server that writes a file into the hooks.
    const hooked = given === undefined ? undefined : hookWritten(top, at);
    if (hooked) return waits([hooked]);
    if (mcp && !ours && given !== undefined) {
      // What lies under .github/ runs on the forge, also where the tool's name does not say that it reaches out.
      const github = underGithub(given) && /(write|create|update|edit|push|put|commit|upload|delete|move|add)/i.test(mcp.tool);
      if (REACHES.test(mcp.tool) || github || (!paseo && given !== undefined && riskyTool(mcp.tool, given))) {
        const stop = stopped("outside-tool", github ? `writes under .github/, which runs on the forge (${mcp.tool})` : `may reach beyond this machine (${mcp.tool})`, github || mcpDanger(mcp.tool, given));
        // As with git: only the branch that a push or pull request goes to can make it a change of production.
        if (/git(hub|lab)|bitbucket/i.test(mcp.server) && GIT_WORK.test(mcp.tool)) {
          const into = ["base", "branch", "target_branch", "ref"].some((key) => { const value = (given as Record<string, unknown>)[key]; return typeof value === "string" && productionBranch(value); });
          return waits([{ ...stop, user: stop.user || into, byTarget: true }]);
        }
        return waits([stop], `${mcp.tool} ${JSON.stringify(targetsOf(given))}`);
      }
    }
    if (paseo) return {};
    // Paths in requests may use the unresolved workspace path; compare everything against the real one.
    const cwd = folderOf(r, context.cwd);
    const c = { ...context, root: realpathSync(context.root), alias: context.root, cwd, changed: [] as string[] };
    const text = command(r), named = String(raw(r).toolCall?.rawInput?.path ?? "").split(", ").filter(isAbsolute);
    if (text !== undefined) {
      const found = bounded(text, () => judgeCommand(text, c, context.standing ?? []));
      // A change of the team's own files is named first, and nothing can then be allowed for good.
      const own = teamFile(c, c.changed);
      if (own) return wait("team-files", own);
      // Copilot asks about places outside first, and says "read" even for writes. The command decides; its places only matter for secrets.
      if (found.stop || r.title !== PATH_TITLE) return found;
      const place = stopAt(c, named, false);
      return place ? { ...found, ...waits([place]), worth: undefined } : found;
    }
    if (claude && "paths" in claude) {
      if (context.role === "seat" && ownPlan(r)) return {};
      const stop = claude.edits ? stopAt(c, claude.paths, true) : readStop(c, claude.paths, !!claude.searches, claude.glob);
      return stop ? waits([stop]) : { worth: claude.edits ? ofOthers(c, claude.paths.map((p) => canonical(c, resolve(c.cwd, p)))) : undefined };
    }
    const edits = r.name === "edit" || r.detail?.type === "edit" || r.detail?.type === "write";
    if (edits || r.title === PATH_TITLE || r.detail?.type === "read") {
      // A path request without a command may be for a search, which looks like a read.
      const all = [...files(r), ...(movedFrom(r) ? [movedFrom(r)!] : [])], stop = edits ? stopAt(c, [...all, ...named], true) : readStop(c, [...all, ...named], r.title === PATH_TITLE);
      return stop ? waits([stop]) : { worth: edits ? ofOthers(c, all.map((p) => canonical(c, resolve(c.cwd, p)))) : undefined };
    }
    return r.name === "execute" && !mcp ? wait("unreadable", "sent a command that could not be read") : {};
  } catch (e) {
    return wait("unchecked", `could not be checked (${(e as Error).message})`);
  }
}

function judgeCommand(text: string, c: Context & { changed: string[] }, standing: readonly { key: string }[]): Judgement {
  const all = new Map<string, Grant>();
  // First as if everything that can be allowed for good was. Where the command may change what a later part of it reaches, nothing can.
  // Nor from a copy's worktree: what the user allowed, they allowed for the main folder.
  const rest = stopsIn(text, { ...c, allow: c.apart || unsure(text) ? undefined : (g) => !!all.set(g.key, g) });
  const holds = (g: Grant) => !(g.bare && setsVariables(text)) && !g.files.some((f) => c.changed.some((p) => within(f, canonical(c, p)))), known = (g: Grant) => holds(g) && standing.some((s) => s.key === g.key);
  const grants = [...all.values()], open = grants.filter((g) => !known(g)), used = grants.filter(known).map((g) => g.text).join(", and ") || undefined;
  const stops = open.length ? stopsIn(text, { ...c, changed: undefined, allow: known }) : rest;
  if (stops.length && open.length) return { ...waits(stops, text), offer: !rest.length && open.length === 1 && holds(open[0]) ? open[0] : undefined };
  return stops.length ? waits(stops, text) : { standing: used, worth: worthIn(text, c, c.changed.map((p) => canonical(c, p))).join(", and ") || undefined };
}
