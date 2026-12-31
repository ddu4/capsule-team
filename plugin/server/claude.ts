// What a request of Claude Code's built-in tools does. Claude sends a tool's name and arguments, no list of actions
// and no raw call as Copilot does. A tool that is not named here waits for the user.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ReasonId } from "./danger.ts";
import type { Request } from "./scope.ts";

// Claude Code puts a file into the chat, without a request, when a prompt names it with "@" at the start, after white space or after 。、？！
// A backslash before the "@" stops that and keeps the name readable. A text that has one there already
// gets another, so that `asWritten` gives back exactly what was sent.
export const noMentions = (text: string) => text.replace(/(?<=(?:^|[\s。、？！])\\*)@(?=\S)/g, "\\@");
export const asWritten = (text: string) => text.replace(/(?<=(?:^|[\s。、？！])\\*)\\@(?=\S)/g, "@");

/** The files Claude Code reads by itself, with what they import. It takes an "@" as an import in more places than in a prompt, also after Markdown marks. */
const MEMORY = /(^|\/)((claude(\.local)?|agents)\.md|\.claude\/rules\/.+\.md)$/i;
const IMPORT = /(?<![\w\\])@(?=\S)/;
function imports(input: Record<string, unknown>) {
  const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [];
  return [input.content, input.new_string, ...edits.map((e) => e?.new_string)].some((t) => typeof t === "string" && IMPORT.test(t));
}

/** MCP tools keep the rules of every provider. */
export const isClaude = (r: Request) => r.provider === "claude" && !r.mcp;

export type ClaudeCall = { command: string } | { paths: string[]; edits: boolean; /** It reads what is in the files, not only their names. */ searches?: true; /** It takes in only files of this name. */ glob?: string } | { stop: string; id: ReasonId } | { deny: string } | { pass: true };

/** Tools that change nothing by themselves. A subagent's own calls arrive as requests of their own. */
const HARMLESS = new Set(`ToolSearch Skill Agent Task TaskStop TaskOutput TaskCreate TaskGet TaskList TaskUpdate TodoWrite KillShell KillBash BashOutput EnterPlanMode
  WebFetch WebSearch ReportFindings ScheduleWakeup ListAgents CronCreate CronList CronDelete SendMessage ListMcpResourcesTool ReadMcpResourceTool`.split(/\s+/));
/** Claude Code takes `~` for the home folder. */
const home = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);
const UNREAD = { stop: "sent a call that could not be read", id: "unreadable" as const };

/** Claude Code's own plan file: a plain .md directly in ~/.claude/plans, written with its edit tools, with no link on the way. The request does not say whether it is in plan mode. */
export function ownPlan(r: Request): boolean {
  if (r.name !== "Write" && r.name !== "Edit") return false;
  const path = (r.input as { file_path?: unknown } | undefined)?.file_path;
  if (typeof path !== "string" || !/^\w[\w.-]*\.md$/.test(basename(path))) return false;
  const folders = [join(homedir(), ".claude"), join(homedir(), ".claude", "plans")], full = `${folders[1]}/${basename(path)}`;
  // As written: `join` would drop a `..` that the disk follows.
  if (path !== full && path !== `~/.claude/plans/${basename(path)}`) return false;
  const stat = (at: string) => lstatSync(at, { throwIfNoEntry: false });
  const file = stat(full);
  return folders.every((f) => stat(f)?.isSymbolicLink() !== true) && (!file || (file.isFile() && file.nlink === 1));
}

export function claudeCall(r: Request): ClaudeCall {
  const input = (r.input ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof input[key] === "string" && input[key] !== "" ? (input[key] as string) : undefined);
  const file = (key: string, edits: boolean): ClaudeCall => { const path = text(key); return path ? { paths: [home(path)], edits } : UNREAD; };
  switch (r.name) {
    case "Bash": { const command = text("command"); return command ? { command } : UNREAD; }
    case "Monitor": { const command = text("command"); return command && !input.ws ? { command } : { stop: "opens a connection that Capsule cannot check", id: "connection" }; }
    case "Read": return file("file_path", false);
    case "Write": case "Edit": case "MultiEdit":
      return MEMORY.test(text("file_path") ?? "") && imports(input) ? { stop: "writes an @ import, which makes Claude Code load that file without a request", id: "memory-import" } : file("file_path", true);
    case "NotebookEdit": return file("notebook_path", true);
    case "Glob": case "Grep": case "LS": {
      const pattern = r.name === "Glob" ? text("pattern") : undefined;
      const glob = r.name === "Grep" ? text("glob") : undefined;
      return { paths: [text("path"), pattern && /^[/~]|\.\./.test(pattern) ? pattern : undefined].flatMap((p) => (p ? [home(p)] : [])), edits: false, ...(r.name === "Grep" ? { searches: true as const } : {}), ...(glob ? { glob } : {}) };
    }
    // Capsule judges a command from the team's folder, so a member that moved would be judged wrongly.
    case "EnterWorktree": case "ExitWorktree": return { deny: "Capsule checks commands from the team's folder, so a member does not move to another worktree. Work in this folder." };
  }
  if ((r.name === "Agent" || r.name === "Task") && input.isolation === "remote") return { stop: "starts an agent outside this machine", id: "outside-team" };
  if (r.name === "CronCreate" && input.durable) return { stop: "saves a prompt that Claude runs later, outside the team", id: "outside-team" };
  if (r.name === "SendMessage" && /:/.test(text("to") ?? "")) return { stop: "sends a message to another session", id: "outside-team" };
  return HARMLESS.has(r.name) ? { pass: true } : { stop: `uses a tool Capsule does not know (${r.name})`, id: "unknown-tool" };
}
