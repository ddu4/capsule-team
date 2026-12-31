// Reading Copilot's log of a session. Only read: nothing is ever written beside it.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Event = { type: string; timestamp: string; id?: string; agentId?: string; data: any; /** The line could not be read: only its type is known. */ broken?: true };

const KINDS = /^\{"type":"(session\.(usage_record|compaction_start|compaction_complete|model_change)|user\.message|abort)"/;
/**
 * `readSlice` also keeps the end of each turn, from which on a member is idle, the start, which ends that, and what tells a running
 * command from a wait: tool calls, permission requests, finished background commands, and a process that ended.
 */
const COUNTED = new RegExp(KINDS.source.replace("abort", "abort|session\\.usage_checkpoint|assistant\\.turn_start|tool\\.execution_(?:start|complete)"
  + "|(?:permission|elicitation|user_input)\\.(?:requested|completed)|system\\.notification|session\\.shutdown|session\\.resume"));

/** Only what the count needs of a tool event: no arguments and no output are kept. */
function slim(e: Event): Event {
  const d = e.data ?? {}, args = d.arguments ?? {};
  if (e.type === "tool.execution_start") {
    const loose = args.detach === true || args.mode === "async";
    const shell = /^(read|stop)_bash$/.test(d.toolName) ? args.shellId : undefined;
    return { ...e, data: { toolCallId: d.toolCallId, toolName: d.toolName, ...(loose ? { loose } : {}), ...(shell !== undefined ? { shell } : {}) } };
  }
  if (e.type === "tool.execution_complete") {
    const id = d.result?.structuredContent?.shellId;
    const done = typeof d.result?.content === "string" && /<shellId: [^>]* completed with exit code/.test(d.result.content);
    const stopped = typeof d.result?.content === "string" && /^<command with id: [^>]* stopped>/.test(d.result.content);
    return { ...e, data: { toolCallId: d.toolCallId, ...(id !== undefined && !done ? (stopped ? { stopped: id } : { runs: id }) : {}), ...(done ? { done: true, ...(id !== undefined ? { over: id } : {}) } : {}) } };
  }
  if (e.type === "system.notification") return { ...e, data: { kind: d.kind } };
  if (/^(permission|elicitation|user_input)\./.test(e.type)) return { ...e, data: { requestId: d.requestId, toolCallId: d.toolCallId ?? d.permissionRequest?.toolCallId } };
  if (e.type === "session.shutdown" || e.type === "session.resume") return { ...e, data: {} };
  return e;
}
/** Only `readEvents` keeps these: in `readSlice` they would change the time that is counted as worked. */
const RESUME = /^\{"type":"session\.resume"/;

/** A log can be longer than the longest string Node can make, so it is read in blocks and only the lines that count become text. */
const BLOCK = 4 * 1024 * 1024;

export const logPath = (session: string) => join(process.env.COPILOT_HOME ?? join(homedir(), ".copilot"), "session-state", session, "events.jsonl");

/** The size of the log, or undefined if there is none. */
export const logSize = (session: string): number | undefined => statSync(logPath(session), { throwIfNoEntry: false })?.size;

function opened<T>(path: string, run: (fd: number, size: number) => T): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return run(fd, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
}

/** The member's own events from a byte offset on, without those of its subagents, and the offset after the last whole line. */
export function readEvents(session: string, from = 0, block = BLOCK): { events: Event[]; end: number } {
  return opened(logPath(session), (fd, size) => {
    const bytes = Buffer.alloc(Math.min(block, Math.max(0, size - from)));
    const events: Event[] = [];
    // What earlier blocks had of the line that goes on. Lines are cut at newline bytes, so no character is split.
    let begun: Buffer[] = [], end = from;
    for (let at = from, read = 0; at < size && (read = readSync(fd, bytes, 0, Math.min(bytes.length, size - at), at)) > 0; at += read) {
      const part = bytes.subarray(0, read);
      let start = 0;
      for (let nl = part.indexOf(10); nl >= 0; nl = part.indexOf(10, start)) {
        const rest = part.subarray(start, nl), line = begun.length ? Buffer.concat([...begun, rest]) : rest;
        // The kinds are told by the first few bytes.
        const head = line.toString("latin1", 0, 64);
        if (KINDS.test(head) || RESUME.test(head)) {
          const event = JSON.parse(line.toString("utf8")) as Event;
          if (!event.agentId) events.push(event);
        }
        begun = [];
        start = nl + 1;
        end = at + start;
      }
      if (start < read) begun.push(Buffer.from(part.subarray(start)));
    }
    return { events, end };
  }) ?? { events: [], end: 0 };
}

/** A longer line is not read: parsing it would hold up the plugin. */
export const MAX_LINE = 8 * 1024 * 1024;

const bytesAt = (fd: number, from: number, length: number) => {
  const bytes = Buffer.alloc(Math.max(0, length));
  return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, from));
};
/** Tells whether a log still has, before this offset, what it had. */
const markOf = (fd: number, at: number) => createHash("sha1").update(bytesAt(fd, Math.max(0, at - 128), Math.min(128, at))).digest("hex").slice(0, 16);

export const markAt = (session: string, at: number) => markIn(logPath(session), at);
export const markIn = (path: string, at: number) => opened(path, (fd) => markOf(fd, at));

export type Slice = { events: Event[]; /** After the last whole line. */ end: number; /** How far the log has been looked through, and its mark there. */ seen: number; mark: string; size: number };

/**
 * Looks through at most `limit` bytes of a file from `seen` on; `from` is where the line that goes on there begins. So a long or
 * unfinished line is never looked through twice. `take` gets each whole line: its first 64 bytes, its length, and all of it on demand.
 * Undefined if there is no file.
 */
export function readLines(path: string, from: number, seen: number, limit: number, take: (head: string, length: number, line: () => string) => void): Omit<Slice, "events"> | undefined {
  return opened(path, (fd, size) => {
    const part = bytesAt(fd, seen, Math.min(limit, size - seen));
    let end = from;
    for (let nl = part.indexOf(10); nl >= 0; nl = part.indexOf(10, nl + 1)) {
      const start = end, length = seen + nl - start;
      end = start + length + 1;
      take((start < seen ? bytesAt(fd, start, Math.min(64, length)) : part.subarray(start - seen, nl)).toString("latin1", 0, 64), length,
        () => (start < seen ? bytesAt(fd, start, length) : part.subarray(start - seen, nl)).toString("utf8"));
    }
    return { end, seen: seen + part.length, mark: markOf(fd, seen + part.length), size };
  });
}

/** The next part of Copilot's log of a session. Events of subagents are included. */
export function readSlice(session: string, from: number, seen: number, limit: number): Slice | undefined {
  const events: Event[] = [];
  const read = readLines(logPath(session), from, seen, limit, (head, length, line) => {
    const kind = COUNTED.exec(head)?.[1];
    if (!kind) return;
    try {
      if (length > MAX_LINE) throw new Error("too long");
      events.push(slim(JSON.parse(line()) as Event));
    } catch {
      events.push({ type: kind, timestamp: "", data: {}, broken: true });
    }
  });
  return read && { events, ...read };
}
