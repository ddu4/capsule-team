import assert from "node:assert/strict";
import { test } from "node:test";
import { readCalls } from "../server/signals.ts";
import { worksOn } from "../server/stop.ts";
import { readPage, type Timeline } from "../server/timeline.ts";

/** A chat of `rows` rows that gives at most `cap` of them at a time, as Paseo 0.23.0 does. */
function chat(rows: number, cap: number, reset = false) {
  const all = Array.from({ length: rows }, (_, i) => ({ seq: i, timestamp: "2026-12-30T00:00:00Z", item: { type: "tool_call", callId: `c${i}`, name: "shell", status: "completed", detail: { type: "shell", command: "true" } } }));
  const reads: number[] = [];
  const timeline = { refetch: async ({ direction, cursor, limit }: { direction: string; cursor?: { seq: number }; limit: number }) => {
    const end = direction === "tail" ? all.length : cursor!.seq;
    const start = Math.max(0, end - Math.min(limit, cap));
    reads.push(end - start);
    return { entries: all.slice(start, end), hasOlder: start > 0, startCursor: { seq: start }, reset: reset && direction === "before", agent: "as read first" };
  } } as unknown as Timeline;
  return { timeline, reads, all };
}
const seqs = (entries: unknown[]) => (entries as { seq: number }[]).map((e) => e.seq);

test("a page that Paseo cuts short is filled from older ones, oldest first, up to what was asked", async () => {
  const x = chat(700, 200);
  const page = await readPage(x.timeline, { direction: "tail", limit: 500 });
  assert.deepEqual(seqs(page.entries), Array.from({ length: 500 }, (_, i) => 200 + i));
  assert.deepEqual(x.reads, [200, 200, 100]);
  assert.equal(page.hasOlder, true);
  assert.deepEqual(page.startCursor, { seq: 200 });
});

test("a chat that gives all at once is read once, and a short chat ends at its start", async () => {
  const whole = chat(700, 500), short = chat(250, 200);
  await readPage(whole.timeline, { direction: "tail", limit: 500 });
  assert.deepEqual(whole.reads, [500]);
  const page = await readPage(short.timeline, { direction: "tail", limit: 500 });
  assert.equal(page.entries.length, 250);
  assert.equal(page.hasOlder, false);
});

test("a history that changed while it was read is not taken for the whole chat", async () => {
  await assert.rejects(readPage(chat(700, 200, true).timeline, { direction: "tail", limit: 500 }), /history changed/);
  // Also where the first fetch of an older page finds that its cursor is stale.
  await assert.rejects(readPage(chat(700, 500, true).timeline, { direction: "before", cursor: { seq: 200 } as never, limit: 500 }), /history changed/);
});

test("rows of a changed history are not read as older ones when Capsule looks for whose turn it is", async () => {
  const told = { timestamp: "2026-12-30T00:00:00Z", item: { type: "user_message", text: "stop that" } };
  const timeline = { refetch: async ({ direction }: { direction: string }) => direction === "tail"
    ? { entries: chat(500, 500).all, hasOlder: true, startCursor: { seq: 500 } }
    : { entries: [told], hasOlder: false, reset: true } };
  assert.equal(await worksOn({ agents: { ref: () => ({ timeline }) } } as never, "a", "A-001", []), "unread");
});

test("a member's calls are seen as far back as on a Paseo that gives them all at once", async () => {
  const x = chat(450, 200);
  const calls = await readCalls({ agents: { ref: () => ({ timeline: x.timeline }) } } as never, "a", 0);
  assert.equal(calls.length, 400);
});
