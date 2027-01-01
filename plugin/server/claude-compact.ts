import type { PaseoApi } from "@getpaseo/client";
import { join } from "node:path";
import { compaction, COMPACTION_MAY_RUN, COMPACTION_NOT_KNOWN, type Compaction } from "../shared/team.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { COMPACT_COMMAND, ownMessageId } from "./instructions.ts";
import { answered } from "./queue.ts";
import { agentOf, openTeam, type Identity } from "./team.ts";
import { readPage } from "./timeline.ts";
import { roleAfterTurn } from "./told.ts";

export const NOT_COMPACTED = "The chat was not compacted. Its chat says why.";
const TAKEN_BACK = "The chat was not compacted: the member went on to other work, so Capsule took /compact back.";
const busy = (a: { status: string } | undefined) => a?.status === "running" || a?.status === "initializing";

/** Kept apart from compactions.jsonl, whose readers take each line for a Copilot chat. */
const file = (root: string) => join(root, ".team", "run", "claude-compactions.json");

export function lastClaude(root: string, agentId: string): Compaction | undefined {
  return compaction.safeParse(readJson<Record<string, unknown>>(file(root), {})[agentId]).data;
}

type Running = { paseo: PaseoApi; me: Identity; at: string; before: number; ended: boolean; timer?: ReturnType<typeof setTimeout> };

/**
 * A `/compact` that the user asked of a Claude member. Claude Code shortens the chat itself: there is no model to switch and no message to hold.
 * It worked if the timeline has a completed compaction newer than the send; a failed one leaves its row on "loading" for good.
 */
export class ClaudeCompactions {
  private readonly running = new Map<string, Running>();
  private readonly failed: (me: Identity, agentId: string, title: (name: string) => string, error: string) => void;
  private readonly limit: number;
  private readonly settle: number;

  constructor(failed: (me: Identity, agentId: string, title: (name: string) => string, error: string) => void, limit: number, settle: number) {
    this.failed = failed;
    this.limit = limit;
    this.settle = settle;
  }

  active(agentId: string) {
    const r = this.running.get(agentId);
    return !!r && !r.ended;
  }

  async start(paseo: PaseoApi, me: Identity, agentId: string, before: number): Promise<void> {
    const r: Running = { paseo, me, at: new Date().toISOString(), before, ended: false };
    this.running.set(agentId, r);
    try {
      await answered(paseo.agents.ref(agentId).send(COMPACT_COMMAND, { activeTurnBehavior: "queue", messageId: ownMessageId() }));
    } catch (e) {
      this.running.delete(agentId);
      throw e;
    }
    this.arm(agentId, r);
  }

  /** True if the turn that ended was the command's. The result is read after. */
  turnOver(agentId: string): boolean {
    const r = this.running.get(agentId);
    if (!r || r.ended) return false;
    r.ended = true;
    clearTimeout(r.timer);
    void this.finish(agentId, r).catch((e) => console.error("[capsule] the result of /compact was not saved:", e));
    return true;
  }

  private arm(agentId: string, r: Running) {
    r.ended = false;
    r.timer = setTimeout(() => this.turnOver(agentId), this.limit);
    r.timer.unref?.();
  }

  private async finish(agentId: string, r: Running) {
    const ref = r.paseo.agents.ref(agentId), pause = () => new Promise((resolve) => setTimeout(resolve, this.settle));
    // Of the rows since the send; one that Claude Code made by itself is another turn's.
    const rows = async () => (await answered(readPage(ref.timeline, { direction: "tail", limit: 300 }))).entries
      .filter(({ item, timestamp }) => item.type === "compaction" && item.trigger !== "auto" && Date.parse(timestamp) >= Date.parse(r.at));
    let found: Awaited<ReturnType<typeof rows>> | undefined, done: Awaited<ReturnType<typeof rows>>[number] | undefined, takenBack: boolean | undefined;
    for (let tries = 0; tries < 3 && !done; tries++) {
      if (tries) await pause();
      // Somebody's own turn can have begun just before the send: then that one ended, and the command still waits.
      const queue = await answered(ref.queue.list()).catch(() => undefined);
      const waits = queue?.items.find((i) => i.state === "queued" && i.text.includes(COMPACT_COMMAND));
      if (waits) {
        if (!queue!.held && Date.now() - Date.parse(r.at) < this.limit) return this.arm(agentId, r);
        takenBack = await answered(ref.queue.withdraw(waits.id)).then((w) => w.withdrawn, (e) => (console.error("[capsule] /compact was not taken back:", e), false));
        break;
      }
      try {
        found = await rows();
        done = found.findLast(({ item }) => item.type === "compaction" && item.status === "completed");
      } catch (e) {
        console.error("[capsule] the result of /compact was not read:", e);
      }
    }
    // No row at all while it works: the command's turn has not begun to show.
    if (takenBack === undefined && found && !found.length && busy(await answered(agentOf(r.paseo, agentId)).catch(() => undefined)) && Date.now() - Date.parse(r.at) < this.limit) return this.arm(agentId, r);
    if (this.running.get(agentId) === r) this.running.delete(agentId);
    const board = openTeam(r.me.root);
    if (!board) return;
    const error = done ? null : takenBack ? TAKEN_BACK : takenBack === false ? COMPACTION_MAY_RUN : found ? NOT_COMPACTED : COMPACTION_NOT_KNOWN;
    const size = (done?.item as { preTokens?: number } | undefined)?.preTokens ?? r.before;
    const result: Compaction = { at: r.at, reason: "asked", compacted: !!done, error,
      before: size, after: null, aiu: 0, seconds: Math.round((Date.now() - Date.parse(r.at)) / 1000), first: null };
    writeTextAtomic(file(r.me.root), JSON.stringify({ ...readJson<object>(file(r.me.root), {}), [agentId]: result }, null, 1));
    if (error) this.failed(r.me, agentId, (name) => (error === COMPACTION_NOT_KNOWN ? `Compaction of ${name} was not checked`
      : error === COMPACTION_MAY_RUN ? `/compact may still run for ${name}` : `${name} was not compacted`), error);
    // It looks for a completed row itself.
    if (done || error === COMPACTION_NOT_KNOWN) await roleAfterTurn(r.paseo, board, r.me, agentId, true).catch((e) => console.error("[capsule] the chat was not looked at for a shortening:", e));
  }
}
