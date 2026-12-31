// Reading the logs of Pi and Claude Code chats, as the events that ledger.ts counts. Only read, and no message text is kept.
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { MAX_LINE, readLines, type Event } from "./log.ts";

export type Provider = "pi" | "claude";
export const isBilled = (provider: string | undefined): provider is Provider => provider === "pi" || provider === "claude";

const claudeProjects = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
const list = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch (e) {
    if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code!)) return [];
    throw e;
  }
};
const exists = (path: string) => !!statSync(path, { throwIfNoEntry: false });

/** The file of a Claude Code chat: it lies in the folder of the project it started in, which its session id does not tell. */
export function claudeFile(session: string): string {
  if (session !== basename(session)) return "";
  for (const project of list(claudeProjects())) {
    const path = join(claudeProjects(), project, `${session}.jsonl`);
    if (exists(path)) return path;
  }
  return "";
}

const counts = (line: string) => {
  try {
    const e = JSON.parse(line) as Entry;
    return (e.type === "user" || e.type === "assistant") && e.isSidechain !== true;
  } catch {
    return false;
  }
};

/**
 * Whether Claude Code can resume the session: its file holds a whole user or assistant line that is not a subagent's.
 * Undefined: that cannot be seen, as for a provider with a CLAUDE_CONFIG_DIR of its own. Stops at the first such line.
 */
export function resumable(session: string): boolean | undefined {
  try {
    const file = claudeFile(session);
    if (!file) return;
    const fd = openSync(file, "r");
    try {
      const block = Buffer.alloc(65536), text = new StringDecoder("utf8");
      let line: string[] = [];
      for (let n; (n = readSync(fd, block, 0, block.length, null)) > 0;) {
        const [end, ...more] = text.write(block.subarray(0, n)).split("\n");
        line.push(end);
        if (!more.length) continue;
        if ([line.join(""), ...more.slice(0, -1)].some(counts)) return true;
        line = more.slice(-1);
      }
      return counts(line.join(""));
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
}

/** The files a Claude Code chat writes besides its own, by path from the chat's folder: one of each subagent, and of compaction. */
export function partsOf(file: string): string[] {
  const dir = join(file.replace(/\.jsonl$/, ""), "subagents");
  const calls = "model-calls/calls.jsonl.record";
  return [...list(dir).filter((f) => f.endsWith(".jsonl")).sort(), ...(exists(join(dir, calls)) ? [calls] : [])].map((f) => `subagents/${f}`);
}
export const partFile = (file: string, part: string) => join(file.replace(/\.jsonl$/, ""), part);

const whole = (x: unknown) => (Number.isFinite(x) && (x as number) >= 0 ? (x as number) : 0);
const nano = (usd: unknown) => (Number.isFinite(usd) && (usd as number) >= 0 ? Math.round((usd as number) * 1e9) : null);
const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n") : "";

/** Lines of Claude Code that hold no call and no message; some are long. */
const SKIPPED = /^\{"type":"(api-request|file-history|queue-operation|last-prompt|mode"|tools-used|atis-latch)/;

type Entry = Record<string, any>;
type Say = (type: string, data?: object, side?: boolean) => void;

/** `input`, as these logs give it, is what was not read from or written to the cache. */
const tokens = (input: unknown, output: unknown, read: unknown, written: unknown) =>
  Number.isFinite(input) && Number.isFinite(output) ? [whole(input) + whole(read) + whole(written), whole(read), whole(output)] : null;

function pi(e: Entry, say: Say) {
  const call = (usage: Entry | undefined, side: boolean, stopped = false) => {
    // Pi writes 0 for a model whose price it does not know; only a cost the provider itself gave can be 0.
    const unknown = !usage?.cost?.total && !usage?.cost?.totalFromProvider && !!(usage?.input || usage?.output || usage?.cacheRead || usage?.cacheWrite);
    say("bill.call", { key: e.id, tokens: tokens(usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite), usd: unknown ? null : nano(usage?.cost?.total), ...(stopped ? { stopped } : {}) }, side);
  };
  const m = e.type === "message" ? e.message : undefined;
  if (m?.role === "user") say("user.message", { content: textOf(m.content) });
  else if (m?.role === "toolResult") {
    say("bill.activity");
    say("tool.execution_complete", { toolCallId: m.toolCallId });
    // A tool that calls a model, as codemode's classify does, records its usage on the result, and Pi's total has it.
    if (m.usage) call(m.usage, true);
  }
  else if (m?.role === "assistant") {
    // A request that failed or was stopped is written with zeros.
    call(m.usage, false, m.stopReason === "aborted");
    for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "toolCall") say("tool.execution_start", { toolCallId: b.id, toolName: b.name });
    if (m.stopReason !== "toolUse") say("session.usage_checkpoint");
  } else if (e.type === "compaction" || e.type === "branch_summary") {
    say("session.compaction_complete", { success: true }, true);
    if (e.usage) call(e.usage, true);
  } else if (e.type === "usage" && e.usage) call(e.usage, true);
}

function claude(e: Entry, say: Say) {
  const side = !!e.isSidechain;
  const call = (usage: Entry | undefined, key: unknown, compact = false) => say("bill.call", {
    key, tokens: tokens(usage?.input_tokens, usage?.output_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens), ...(compact ? { compact } : {}),
  }, side);
  if (e.type === "assistant") {
    call(e.message?.usage, e.message?.id ?? e.uuid);
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) if (b?.type === "tool_use") say("tool.execution_start", { toolCallId: b.id, toolName: b.name }, side);
    if (!side && ["end_turn", "stop_sequence", "max_tokens", "refusal"].includes(e.message?.stop_reason)) say("session.usage_checkpoint");
  } else if (e.type === "user") {
    if (e.isMeta || e.isCompactSummary) return;
    const content = e.message?.content, text = textOf(content);
    if (side || (Array.isArray(content) && content.some((b) => b?.type === "tool_result"))) {
      say("bill.activity", {}, side);
      for (const b of Array.isArray(content) ? content : []) if (b?.type === "tool_result") say("tool.execution_complete", { toolCallId: b.tool_use_id }, side);
    } else if (text.startsWith("[Request interrupted by user")) say("abort");
    else if (e.promptSource === "system") say("assistant.turn_start");
    else if (!/^<(command-|local-command)/.test(text)) say("user.message", { content: text });
  } else if (e.type === "system" && e.subtype === "compact_boundary") say("session.compaction_complete", { success: true });
  else if (e.type === "cost-state") {
    const usd = nano(e.totalCostUSD);
    if (usd !== null) say("bill.total", { usd });
  } else if (e.attachment?.type === "model_call" && e.attachment.source === "compact" && e.attachment.came?.usage) call(e.attachment.came.usage, e.uuid, true);
}

/** A usage as a key of the line, not as text within a string. */
const USAGE = /"usage":\{/;
const hadUsage = (line: () => string) => {
  try {
    return USAGE.test(line());
  } catch {
    return true;
  }
};

/** The next part of one file of a chat. A line over MAX_LINE is not parsed: what it held is not known. */
export function readChat(provider: Provider, path: string, from: number, seen: number, limit: number) {
  const events: Event[] = [];
  let time = "";
  const read = readLines(path, from, seen, limit, (head, length, line) => {
    if (provider === "claude" && SKIPPED.test(head)) return;
    let e: Entry;
    try {
      if (length > MAX_LINE) throw new Error("too long");
      e = JSON.parse(line()) as Entry;
    } catch {
      events.push({ type: hadUsage(line) ? "bill.lost" : "bill.activity", timestamp: time, data: {}, broken: true });
      return;
    }
    if (typeof e?.timestamp === "string") time = e.timestamp;
    let n = 0;
    (provider === "pi" ? pi : claude)(e, (type, data = {}, side = false) =>
      events.push({ type, timestamp: time, id: `${e.id ?? e.uuid ?? time}:${n++}:${type}`, data, ...(side ? { agentId: "side" } : {}) }));
  });
  return read && { events, ...read };
}
