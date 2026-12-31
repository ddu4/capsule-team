// What a chat's log says about context windows: the chat's context setting and, under it, the most each model was given.
// The same model has a short or a long window by that setting, so what was logged under another one says nothing.
import { closeSync, openSync, readSync } from "node:fs";
import { logPath, logSize, readEvents, type Event } from "./core/log.ts";

/** `tier`: null is the usual setting, undefined that the log does not say. */
export type Chat = { tier?: string | null; windows: Map<string, number> };

/** The roster is read often and a log grows large: the end is read first, further back only for the setting, and then what is new. */
const TAILS = [1024 * 1024, 16 * 1024 * 1024];
const BLOCK = 4 * 1024 * 1024;
/** The setting is searched for no further back than this, so that a huge log does not hold up the plugin. */
const FURTHEST = 256 * 1024 * 1024;
const SETS_TIER = /^\{"type":"session\.(start|model_change|resume)"/;

const read = new Map<string, Chat & { end: number }>();

function apply(chat: Chat, events: readonly Event[]) {
  for (const { type, data } of events) {
    if ((type === "session.model_change" || type === "session.resume") && "contextTier" in data) {
      const tier: string | null = data.contextTier ?? null;
      if (chat.tier !== tier) chat.windows.clear();
      chat.tier = tier;
    }
    const [model, size] = type === "session.usage_record" ? [data.usage.model, data.usage.maxPromptTokens]
      : type === "session.compaction_start" ? [data.model, data.tokenLimit] : [];
    if (model && size > 0) chat.windows.set(model, size);
  }
}

/** The setting logged last before the offset `to`, at the start of the chat or at a change. Every line in between is looked at. */
function lastTier(path: string, to: number): string | null | undefined {
  const fd = openSync(path, "r");
  try {
    // The part of a line whose start is in an earlier block.
    let rest = Buffer.alloc(0);
    for (let at = to; at > 0 && to - at < FURTHEST;) {
      const block = Buffer.alloc(Math.min(BLOCK, at));
      at -= block.length;
      readSync(fd, block, 0, block.length, at);
      const bytes = Buffer.concat([block, rest]);
      const first = at ? bytes.indexOf(10) + 1 : 0;
      rest = bytes.subarray(0, at ? first || bytes.length : 0);
      if (at && !first) continue;
      for (let hit = bytes.lastIndexOf('"contextTier":'); hit >= first;) {
        const start = bytes.lastIndexOf(10, hit) + 1, end = bytes.indexOf(10, hit);
        if (SETS_TIER.test(bytes.toString("latin1", start, start + 64))) {
          const { data, agentId } = JSON.parse(bytes.toString("utf8", start, end < 0 ? bytes.length : end)) as Event;
          if (!agentId && "contextTier" in data) return data.contextTier ?? null;
        }
        if (!start) break;
        hit = bytes.lastIndexOf('"contextTier":', start - 1);
      }
    }
  } finally {
    closeSync(fd);
  }
}

function fresh(session: string, size: number): Chat & { end: number } {
  for (const tail of TAILS) {
    const { events, end } = readEvents(session, Math.max(0, size - tail));
    const chat = { windows: new Map<string, number>(), end } as Chat & { end: number };
    apply(chat, events);
    if (chat.tier !== undefined) return chat;
    if (tail >= size || tail === TAILS.at(-1)) return { ...chat, tier: lastTier(logPath(session), end) };
  }
  return { windows: new Map(), end: 0 };
}

/** Empty for a chat without a log, or with one that cannot be read. */
export function chatOf(session: string): Chat {
  try {
    const path = logPath(session), size = logSize(session);
    if (size === undefined) return { windows: new Map() };
    let chat = read.get(path);
    if (!chat || size < chat.end) read.set(path, chat = fresh(session, size));
    else if (size > chat.end) {
      const { events, end } = readEvents(session, chat.end);
      apply(chat, events);
      chat.end = end;
    }
    return chat;
  } catch {
    return { windows: new Map() };
  }
}
