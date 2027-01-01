// The user can move a chat to another provider in Paseo's own picker. The new session has none of the options Capsule started the chat with
// (seen with Paseo 0.22.3): a Claude chat then sends none of its own requests, and Capsule does not see what it does. This puts them back.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { CODEX_UNCHECKED, shownName } from "../shared/team.ts";
import type { Approvals } from "./approvals.ts";
import type { Compactor } from "./compaction.ts";
import type { Board } from "./core/board.ts";
import { resumable } from "./core/chats.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { readJson } from "./files.ts";
import { agentModeOf, changeEntry, entryOf, MODAL, neverAsks, pickedMode, picking, pickOf, setChoice, type Mode } from "./permissions.ts";
import { answered } from "./queue.ts";
import { readPage } from "./timeline.ts";
import { keepProvider } from "./staff.ts";
import { agentOf, autoAccepts, claudeSettings, hasClaudeRules, identityOf, OPENING, openTeam, paseoLocal, windowOf } from "./team.ts";
import { claudeShortenOf, ownModel } from "./shorten.ts";
import { roleReopened, unsaid } from "./told.ts";

/**
 * .team/run/chats.json, by agent. `provider`: the one it was last seen on. `setAuto`: it came to Copilot, whose Auto Accept is still to be set off.
 * `told`: the last warning that reached the user, so that each is sent once. `unsent`: one that did not, and is tried again.
 * `ran`: the Claude session that last completed a turn; only `noteRan` sets it.
 */
type Chat = { provider?: string; /** The Claude mode it was last seen in, without Plan and Accept Edits once one is noted. */ mode?: string; /** Auto, as Paseo sent it with a move to Claude, while the chat has not been in another mode since. Empty: moved, and no mode seen yet. */ came?: string; setAuto?: boolean; /** When the last move in the chat's history was, as last read; empty: none. */ moved?: string; told?: string; unsent?: { key: string; what: string; title: string; body: string }; ran?: string };
const file = (board: Board) => join(board.team, "run", "chats.json");
const read = (board: Board) => readJson<Record<string, Chat>>(file(board), {});
function put(board: Board, agentId: string, chat: Chat) {
  mkdirSync(dirname(file(board)), { recursive: true });
  writeTextAtomic(file(board), JSON.stringify({ ...read(board), [agentId]: chat }, null, 1));
}
// A turn may complete while a look is under way: what it noted stays.
const write = (board: Board, agentId: string, chat: Chat) => put(board, agentId, { ...chat, ran: read(board)[agentId]?.ran });

/** Sessions that were set up, and how often Paseo did not let Capsule set one up: after `TRIES` it is left until the plugin is loaded anew. */
const settled = new Set<string>();
const failures = new Map<string, number>();
/** By agent: when a look last found it working. */
const seenRunning = new Map<string, number>();
const TRIES = 3;
/** Paseo takes no settings while it moves a chat. That passes. */
const MOVING = /switching providers/i;

export type Keeper = { paseo: PaseoApi; compactor: Compactor; approvals: Approvals; /** team.toml took the provider of a moved chat. */ changed?: (board: Board, line: string) => unknown;
  /** Sets a chat's mode. The SDK that hooks and handlers get cannot. */ setMode?: (agentId: string, provider: string, mode: string) => Promise<unknown>;
  /** Why no mode can be set now, or nothing if it can. */ unreachable?: () => Promise<string | undefined> };

/** To or from Allow All, Paseo reports Agent for a moment before the mode that was picked. */
const PASSING = 1_000;

const PAGES = 20;
/** The last move to another provider that the chat's timeline shows. */
async function lastMove(paseo: PaseoApi, agent: PaseoAgent) {
  const timeline = paseo.agents.ref(agent.id).timeline;
  let page = await answered(readPage(timeline, { direction: "tail", limit: 500 }));
  for (let read = 1; ; read++) {
    const last = page.entries.findLast((e) => e.item.type === "provider_switch");
    if (last?.item.type === "provider_switch") return { to: last.item.toProvider, at: last.timestamp };
    if (!page.hasOlder || !page.startCursor || read === PAGES) return;
    page = await answered(readPage(timeline, { direction: "before", cursor: page.startCursor, limit: 500 }));
  }
}

/** By chat and choice: the newest entry up to which no move was found, so that a look reads only what came since. */
const unmoved = new Map<string, string>();
/** Whether the chat's timeline shows a move to another provider after `since`, also one that came back between two looks. */
async function movedSince(paseo: PaseoApi, agent: PaseoAgent, since: string) {
  const timeline = paseo.agents.ref(agent.id).timeline, key = `${agent.id}:${since}`;
  const floor = Date.parse(unmoved.get(key) ?? since);
  let page = await answered(readPage(timeline, { direction: "tail", limit: 500 }));
  const newest = page.entries.at(-1)?.timestamp;
  for (let read = 1; ; read++) {
    if (page.entries.some((e) => e.item.type === "provider_switch" && Date.parse(e.timestamp) > floor)) return true;
    if (Date.parse(page.entries[0]?.timestamp ?? "") <= floor || !page.hasOlder || !page.startCursor || read === PAGES) break;
    page = await answered(readPage(timeline, { direction: "before", cursor: page.startCursor, limit: 500 }));
  }
  if (newest && Date.parse(newest) > floor) unmoved.set(key, newest);
  return false;
}

/**
 * Notes, when Paseo says a turn completed, which Claude session ran it: the fallback where Capsule cannot read the session's file.
 * A session whose turns were all stopped, failed or cut off may have no conversation, and after a reload it takes no message again.
 */
export function noteRan(board: Board, agentId: string, session: string | undefined): void {
  if (session && !hasRun(board, agentId, session)) put(board, agentId, { ...read(board)[agentId], ran: session });
}

/** Whether a turn of this session is known to have completed. */
export const hasRun = (board: Board, agentId: string, session: string | undefined) => !!session && read(board)[agentId]?.ran === session;

/** Whether the session may be reloaded. Its file says; where Capsule cannot see that, a completed turn of it does. */
export const reopenable = (board: Board, agentId: string, session: string | undefined) => !!session && (resumable(session) ?? hasRun(board, agentId, session));

/**
 * Looks at one chat of the team (`name`: a seat, or "supervisor") and makes it safe again where a move to another provider left it open.
 * Never in the middle of a turn: what cannot be done now is done at a later look, and the user is told once that Capsule does not see the chat until then.
 * `holding`: a compaction holds messages for the chat and asks before it sends them. True: only a turn can bring the rules, so they may go.
 */
export async function keepSafe({ paseo, compactor, approvals, changed, setMode }: Keeper, board: Board, name: string, agentId: string, holding = false): Promise<boolean | void> {
  // In the member's lane: no message of Capsule goes out during the reload, and there is one look at a time.
  return compactor.alone(paseo, agentId, async (): Promise<boolean | void> => {
    // From here on, a newer choice of the user ends this look: the one that follows it has the say.
    const root = dirname(board.team), seen = pickOf(root, name), stale = () => pickOf(root, name) !== seen;
    const agent = await agentOf(paseo, agentId);
    if (!agent || agent.archivedAt) return;
    if (agent.status === "running") seenRunning.set(agentId, Date.now());
    const known = read(board)[agentId];
    const claude = agent.provider === "claude";
    // A move there and back between two looks leaves the provider as it was: then only the history shows that this is a new chat.
    // A new Claude chat comes without the rules, so it is read for one that is without them, and once to know the move before.
    const returned = claude && known?.provider === "claude" && (known.moved === undefined
      || (!hasClaudeRules(agent) && (!entryOf(root, name).choice || (agent.currentModeId === "auto" && known.mode !== "auto"))));
    let found: boolean | undefined = false, move: { to: string; at: string } | null | undefined, unread = false;
    if (!known?.provider || returned || (claude && known.provider !== "claude")) {
      try {
        move = await lastMove(paseo, agent) ?? null;
        if (!known?.provider) found = move?.to === agent.provider;
      } catch (e) {
        console.error(`[capsule] the history of ${name}'s chat could not be read:`, e);
        if (!known?.provider) {
          // Looked at again later. A Claude chat without the rules needs no history to be set up.
          if (!claude) return;
          found = undefined;
        } else unread = !hasClaudeRules(agent);
      }
    }
    const saved = name === "supervisor" ? (board.config().models?.supervisor as string | undefined) : board.members().find((m) => m.name === name)?.model;
    const moved = known?.provider ? known.provider !== agent.provider || (returned && known.moved !== undefined && move?.to === "claude" && move.at !== known.moved)
      : !!found || (claude && !hasClaudeRules(agent) && !!saved && !saved.startsWith("claude/"));
    const chat: Chat = { ...(moved ? (agent.provider === "copilot" ? { setAuto: true } : { came: "" }) : known) };
    if (move !== undefined) chat.moved = move?.at ?? "";
    // Without the history, the next look reads it again.
    if (found !== undefined || known?.provider) chat.provider = agent.provider;
    if (moved) {
      // What was set up, or given up on, belongs to the chat as it was.
      for (const key of [...settled, ...failures.keys()]) if (key.startsWith(`${agentId}:`)) { settled.delete(key); failures.delete(key); }
      // The new chat has a summary of the old one, not Capsule's role for this provider's tools.
      unsaid(board, name, agentId);
      const model = agent.model ?? agent.runtimeInfo?.model;
      if (board.copies()[name]) {
        if (model) board.updateLocal((l) => { const copy = (l.copies as Record<string, { model: string }> | undefined)?.[name]; if (copy) copy.model = `${agent.provider}/${model}`; });
      } else if (model) {
        const line = await keepProvider(board, name, `${agent.provider}/${model}`);
        if (line) await changed?.(board, line);
      }
    }
    const save = () => { if (JSON.stringify(chat) !== JSON.stringify(known)) write(board, agentId, chat); };
    save();

    const who = shownName(name, board.members()), sessionId = agent.persistence?.sessionId;
    // Paseo 0.23.0 gives a moved chat no session id before its first message: then the move that made it tells it from the one before.
    const mark = sessionId ?? (agent.provider === "claude" ? await lastMove(paseo, agent).then((m) => m ? `moved ${m.at}` : "never moved", () => undefined) : undefined);
    const session = `${agentId}:${mark ?? ""}`;
    // Whether the next chat of this agent would be told apart from this one.
    const distinct = !!mark && mark !== "never moved";
    const deliver = async () => {
      const n = chat.unsent;
      if (!n || !(await approvals.alert(paseoLocal(board)?.workspace_id, `chat-${agentId}-${n.what}`, n.title, n.body))) return;
      chat.told = n.key;
      delete chat.unsent;
      save();
    };
    const tell = async (what: string, title: string, body: string) => {
      const key = `${session}:${what}`;
      if (chat.told === key || chat.unsent?.key === key) return;
      chat.unsent = { key, what, title, body };
      save();
      await deliver();
    };
    // What did not reach the user is tried again, unless it was about an earlier session, or says "set" of a chat without the rules.
    if (chat.unsent && (!chat.unsent.key.startsWith(`${session}:`) || (chat.unsent.what === "set" && agent.provider === "claude" && !hasClaudeRules(agent)))) delete chat.unsent;
    await deliver();

    const label = (id: string) => agent.availableModes?.find((m) => m.id === id)?.label ?? id;
    if (stale()) return;
    let entry = entryOf(root, name);
    // Whether the live chat shows that Capsule's rules hold in it.
    const confirmed = (a: PaseoAgent) => a.provider === "claude" ? hasClaudeRules(a) : a.provider === "copilot" && a.currentModeId === agentModeOf(a) && !autoAccepts(a);
    const fail = (failed: boolean) => { if (!stale() && !!entryOf(root, name).failed !== failed) changeEntry(root, name, (e) => { e.failed = failed || undefined; }); };
    // A choice holds only for the provider it was made for, while that one has the mode.
    let elsewhere = [entry.choice, entry.was, entry.ask].some((m) => m && m.provider !== agent.provider);
    if (!elsewhere && entry.choice?.at) {
      try { elsewhere = await movedSince(paseo, agent, entry.choice.at); } catch (e) {
        console.error(`[capsule] the history of ${name}'s chat could not be read, so its mode is not set for now:`, e);
        return;
      }
      if (stale()) return;
    }
    const gone = !elsewhere && !!entry.choice && !!agent.availableModes?.length && !agent.availableModes.some((m) => m.id === entry.choice!.mode);
    if (elsewhere || gone) {
      const was = entry.choice;
      changeEntry(root, name, (e) => { delete e.choice; delete e.was; delete e.ask; delete e.kept; e.pending = gone; });
      entry = entryOf(root, name);
      again(agentId);
      if (was) {
        const reason = elsewhere ? "It was moved to another provider, where the mode you picked for it does not hold." : `Its provider no longer has the ${was.label} mode that you picked for it.`;
        // One message, true whenever it arrives: what Capsule did, and not how the chat is by then.
        const state = !confirmed(agent) && MODAL.includes(agent.provider) ? " Until its rules are back in the chat, it is unchecked." : "";
        // Each choice that ends is told: the key names it.
        await tell(`back-${was.mode}-${was.at}`, `The mode you picked for ${who} has ended`, `${reason} Capsule cleared that choice.${state}`);
      }
      if (stale()) return;
    }

    // A mode seen in Paseo that the user did not pick here is never his choice: he is asked once, and what he did pick holds.
    let current = agent.currentModeId ?? undefined;
    const base = agent.provider === "copilot" ? agentModeOf(agent) : undefined;
    const want = entry.choice?.mode ?? base;
    if (entry.choice && !entry.pending && current === base && want !== base) {
      await new Promise((r) => setTimeout(r, PASSING));
      current = (await agentOf(paseo, agentId))?.currentModeId ?? current;
      if (stale()) return;
    }
    // What a Claude chat was already in when first looked at, as after an update, is nobody's switch: with the rules in it, that is
    // only noted. Plan and Accept Edits, which Claude enters by itself, do not replace what was noted.
    // Nor is the Auto that Paseo sends along with a move to Claude, also before the rules are back.
    let asBefore = false;
    if (agent.provider === "claude" && current && !unread) {
      if (chat.came === "" && current === "auto") chat.came = current;
      asBefore = !entry.choice && (chat.came === current || (hasClaudeRules(agent) && (chat.mode === undefined || chat.mode === current)));
      if (chat.mode === undefined || neverAsks(current) || current === "default") chat.mode = current;
      if (chat.came !== current && (neverAsks(current) || current === "default")) delete chat.came;
      save();
    }
    const outside = !asBefore && !unread && MODAL.includes(agent.provider) && !!current && !entry.pending && current !== want && (agent.provider === "copilot" || neverAsks(current));
    const switchMode = (mode: string) => answered(setMode ? setMode(agentId, agent.provider, mode) : Promise.reject(new Error("Capsule has no connection to Paseo")));
    // Whether this look told the user that a set-back failed.
    let told = false;
    if (outside) {
      const to = current!, at = new Date().toISOString();
      const ask = to !== base && !entry.kept?.includes(`${agent.provider}:${to}`) && entry.ask?.mode !== to;
      if (ask) changeEntry(root, name, (e) => { e.ask = { provider: agent.provider, mode: to, label: label(to), at }; });
      // Set back before the user is told, which can take a while. With the rules, a Claude chat asks in every mode.
      if (want && (agent.provider === "copilot" || entry.choice)) {
        try { await switchMode(want); current = want; } catch (e) { console.error(`[capsule] the mode of ${name} could not be set:`, e); }
        if (stale()) return;
      }
      if (ask) {
        const state = entry.choice ? (current === want ? `Capsule switched it back to ${entry.choice.label}, the mode you picked.` : `Capsule could not switch it back to ${entry.choice.label}, the mode you picked, and tries again.`)
          : agent.provider === "claude" ? (hasClaudeRules(agent) ? "Until you answer, Capsule does not take it as your choice." : "Its chat is without Capsule's rules: Capsule is putting them back, and until then it is unchecked.")
          : current === want && !autoAccepts({ ...agent, currentModeId: current ?? null }) ? "Capsule switched it back to Agent."
          : "Capsule could not switch it back to Agent: until it does, the chat is unchecked, and Capsule tries again.";
        told = !entry.choice && current !== want;
        await tell(`ask-${at}`, "Was that you?", `${who}'s chat was switched to ${label(to)} in Paseo. ${state} Answer under Needs you on the Team screen.`);
      } else if (entry.choice && to === base && current === want) await tell(`again-${at}`, `Capsule switched ${who} back to ${entry.choice.label}`, `Its chat was switched to ${label(to)}, and Capsule switched it back to the mode you picked. To choose Capsule's rules, open ${who} on the Team screen.`);
      if (stale()) return;
    }
    // Not for a choice that the user made while this look was under way.
    const arrived = () => {
      if (stale()) return;
      if (entry.pending) changeEntry(root, name, (e) => { e.pending = false; });
      fail(false);
    };

    if (agent.provider === "copilot") {
      if (chat.setAuto) {
        try {
          // Takes effect at once, also in a turn.
          await answered(paseo.agents.ref(agentId).setOptions({ auto_accept: false }));
          delete chat.setAuto;
          save();
        } catch (e) {
          console.error(`[capsule] Auto Accept of ${name} could not be set off:`, e);
          if (MOVING.test((e as Error).message)) return;
        }
        const now = await agentOf(paseo, agentId);
        if (now && autoAccepts(now) && !(entry.choice && entry.choice.mode === now.currentModeId)) await tell("auto", `Capsule does not see what ${who} does`, `Its chat was moved to Copilot in Paseo and accepts everything by itself: turn Auto Accept off in that chat.`);
      }
      if (!current || !want || stale()) return;
      // Takes effect at once, also in a turn. What a member on the rules was switched to in Paseo is put back.
      if (current !== want) {
        try { await switchMode(want); } catch (e) {
          console.error(`[capsule] the mode of ${name} could not be set:`, e);
          if (MOVING.test((e as Error).message) || stale()) return;
          if (!entry.choice) fail(true);
          // One message for one failure: the question said it already.
          if (!told && !(entry.ask && entry.ask.mode === current)) await tell(`mode-${want}`, entry.choice ? `${who} is not on ${entry.choice.label}` : `Capsule does not see what ${who} does`,
            `Capsule could not switch its chat to ${label(want)} (${(e as Error).message.slice(0, 120)}). ${entry.choice ? "It" : "Until it can, the chat is unchecked. It"} tries again.`);
          return;
        }
      }
      if ((await agentOf(paseo, agentId))?.currentModeId === want) arrived();
      return;
    }
    if (agent.provider !== "claude") {
      // Also after a failed delivery: the next look finds `unsent`.
      if (moved) await tell("untested", `Capsule may not see what ${who} does`, agent.provider === "codex"
        ? `Its chat was moved to Codex in Paseo. ${CODEX_UNCHECKED} Move it back to Copilot or Claude in Paseo's picker.`
        : `Its chat was moved to ${agent.provider} in Paseo, which Capsule is not tested with: pushes and deploys may not wait for you. Move it back to Copilot or Claude in Paseo's picker.`);
      return;
    }
    const choice = entry.choice;
    // What "Shorten chat at" gives the chat now.
    const window = claudeShortenOf(root, name, ownModel(compactor, root, agent), sessionId).claude.window;
    // Whether the chat's start options and mode are those of what the user picked.
    const optioned = (a: PaseoAgent) => hasClaudeRules(a) !== !!choice;
    const mode = choice?.mode ?? (entry.pending ? "default" : undefined);
    const inMode = (a: PaseoAgent) => !entry.pending || !mode || a.currentModeId === mode;
    const ready = optioned(agent) && inMode(agent);
    // A chat that is only to take another window says nothing and holds nothing: it is left as it is until it can.
    const resize = `${session}:window:${window}`;
    if (ready) {
      arrived();
      if (windowOf(agent) === window || (failures.get(resize) ?? 0) >= TRIES) return;
    } else if (settled.has(session)) return;
    // Where nothing tells this chat from the one before, "set" may be about that one.
    if (!distinct && chat.told === `${session}:set`) delete chat.told;

    const unseen = choice ? `${who} is not on ${choice.label} yet` : `Capsule does not see what ${who} does`;
    const why = choice ? `You picked its provider's ${choice.label} mode for it.` : entry.pending ? "Capsule is putting its rules back on its Claude chat."
      : "Its Claude chat runs without Capsule's rules, as after a move to Claude in Paseo.";
    // The message that a picked mode has ended said already that the chat is unchecked until the rules are back.
    const ended = () => !!(chat.unsent?.key ?? chat.told)?.startsWith(`${session}:back-`);
    // Said once until the chat is set or moves again: its session id may only come later.
    const wait = async (when = "when its turn is over and nothing waits for it") => {
      // Until a picked mode is in effect the rules hold, which needs no warning.
      if (!choice && !stale() && !ended() && !/:waits$/.test(chat.unsent?.key ?? chat.told ?? "")) await tell("waits", unseen, `${why} Capsule sets them ${when}. Until then a push or deploy may run without asking you.`);
    };
    // The agent is read last: Paseo offers no reload that refuses a working chat, so nothing else is awaited between this answer and the reload.
    const resting = async (conversation?: string) => {
      const queue = await answered(paseo.agents.ref(agentId).queue.list());
      // A held queue goes nowhere by itself, and a reload keeps it.
      if (!queue.held && queue.items.length) return false;
      const now = await agentOf(paseo, agentId);
      // For a reload: still the session whose history was read.
      if (conversation && now?.persistence?.sessionId !== conversation) return false;
      return !!now && !now.archivedAt && now.provider === "claude" && !stale() && ["idle", "closed", "error"].includes(now.status) && !now.pendingPermissions.length && (holding || !compactor.active(agentId));
    };
    let unproven = false;
    // A reload ends what the chat left running in the background, and a session without a conversation for good.
    const mayReload = async () => {
      const conversation = (await agentOf(paseo, agentId))?.persistence?.sessionId;
      if ((unproven = !reopenable(board, agentId, conversation))) return false;
      // Paseo says "unavailable" where the provider never reported any background work for the chat, as for most that were just moved.
      const work = await answered(paseo.agents.ref(agentId).backgroundWork.list()).catch((e: Error) => { if (/inventory is unavailable/i.test(e.message)) return []; throw e; });
      return !work.some((i) => i.kind !== "heartbeat") && resting(conversation);
    };
    // Paseo 0.23.0 shows a chat moved with a message as idle before that turn starts. Once it was seen working, nothing is on its way.
    const onItsWay = async () => {
      const moved = await lastMove(paseo, agent).then((m) => m?.at, () => undefined);
      const since = Math.max(Date.parse(moved ?? "") || 0, Date.parse((await agentOf(paseo, agentId))?.lastUserMessageAt ?? "") || 0);
      return (seenRunning.get(agentId) ?? 0) < since && Date.now() - since < OPENING;
    };
    const unrun = async () => {
      await wait("once a turn of the chat has completed and nothing waits for it");
      return holding && !(await onItsWay()) && resting();
    };

    const { settings: _, ...rest } = (agent.options?.extraArgs as { settings?: unknown } | undefined) ?? {};
    const settings = claudeSettings(!choice, window);
    const extraArgs = settings ? { ...rest, settings } : Object.keys(rest).length ? rest : null;
    if (ready) {
      try {
        if (!(await resting())) return;
        try {
          await answered(paseo.agents.ref(agentId).setOptions({ extraArgs }));
        } catch (e) {
          if (MOVING.test((e as Error).message) || !(await mayReload())) return;
          await answered(paseo.agents.ref(agentId).reload());
          roleReopened(agentId);
          await answered(paseo.agents.ref(agentId).setOptions({ extraArgs }));
        }
      } catch (e) {
        failures.set(resize, (failures.get(resize) ?? 0) + 1);
        console.error(`[capsule] the chat of ${name} could not be given its size:`, e);
      }
      return;
    }
    let failed: unknown;
    try {
      if (!(await resting())) return wait();
      if (mode && agent.currentModeId !== mode) await switchMode(mode).catch((e) => { failed = e; });
      // Paseo takes these only before Claude Code is started for the chat: else it is reloaded first. The app can start it again in between.
      for (let reloads = 0; !failed && !optioned(agent); reloads++) {
        if (stale()) return;
        try {
          await answered(paseo.agents.ref(agentId).setOptions({ extraArgs }));
          failed = undefined;
          break;
        } catch (e) {
          failed = e;
          if (MOVING.test((e as Error).message)) return wait();
          if (reloads === 2) break;
          if (!(await mayReload())) return unproven ? unrun() : wait();
          failed = undefined;
          try { await answered(paseo.agents.ref(agentId).reload()); }
          catch (broken) { failed = broken; break; }
          roleReopened(agentId);
        }
      }
    } catch (e) {
      console.error(`[capsule] it could not be seen whether the chat of ${name} may be reloaded:`, e);
      return tell("unknown", unseen, `${why} Capsule could not tell whether it is safe to set them (${(e as Error).message.slice(0, 120)}) and looks again. To be safe now, move it back to Copilot in Paseo's picker.`);
    }
    const now = await agentOf(paseo, agentId);
    if (stale()) return;
    if (!failed && now && optioned(now) && inMode(now)) {
      // A chat that nothing tells from the next one, which two moves between looks bring, is looked at anew.
      if (distinct && !choice && !entry.pending) settled.add(session);
      arrived();
      if (!choice && !entry.pending && !ended()) await tell("set", `Capsule set its rules for ${who}`, `${why} Capsule has set them. What it did before this was not checked.`);
      return;
    }
    const tries = (failures.get(session) ?? 0) + 1;
    failures.set(session, tries);
    if (tries >= TRIES) settled.add(session);
    console.error(`[capsule] the Claude chat of ${name} could not be set up:`, failed);
    const error = failed ? ` (${(failed as Error).message.slice(0, 120)})` : "";
    if (!choice) fail(true);
    await tell("failed", unseen, choice ? `${why} Capsule could not switch its chat${error}${now && hasClaudeRules(now) ? "" : ", and it may be unchecked"}. Pick the mode again to retry.`
      : `${why} Capsule could not set them${error}. Move it back to Copilot in Paseo's picker: that chat Capsule can check.`);
  });
}

/** The user's choice on Capsule's screens, for the chat there is and those that come. `mode` null: Capsule's rules. No agent tool calls this. */
export async function choosePermissions(keeper: Keeper, board: Board, member: string, mode: string | null): Promise<void> {
  const root = dirname(board.team), mine = picking(root, member);
  const seat = board.members().find((m) => m.name === member);
  if (member !== "supervisor" && !seat && !board.copies()[member]) throw new Error(`There is no member named ${member}.`);
  const chat = await agentOf(keeper.paseo, member === "supervisor" ? board.local().supervisor : board.local().seats?.[member]);
  const live = chat?.archivedAt ? undefined : chat;
  const planned = member === "supervisor" ? (board.config().models?.supervisor as string | undefined) : seat?.model;
  const provider = live?.provider ?? planned?.split("/")[0];
  let picked: Mode | null = null;
  if (mode !== null) {
    const modes = live?.availableModes?.length ? live.availableModes : (await keeper.paseo.providers.snapshot()).entries.find((e) => e.provider === provider)?.modes;
    picked = pickedMode(provider, mode, modes);
  }
  // Only Capsule's own connection sets a mode: without it, a pick that needs a switch would be recorded and never take effect.
  // That holds for an archived chat too, if the member's work will go on in it: a clone's, and one of another provider than the member has now, make way for a new chat.
  const goesOn = live ?? (chat && (member === "supervisor" || (!board.copies()[member] && planned?.startsWith(`${chat.provider}/`))) ? chat : undefined);
  const held = entryOf(root, member);
  const target = goesOn?.provider === "copilot" ? picked?.mode ?? agentModeOf(goesOn) : goesOn?.provider === "claude" ? picked?.mode ?? (held.choice || held.was || held.pending ? "default" : undefined) : undefined;
  const unreachable = target && target !== goesOn!.currentModeId ? await keeper.unreachable?.() : undefined;
  if (unreachable) throw new Error(unreachable);
  // A later pick of the user overtook this one while Paseo was asked.
  if (pickOf(root, member) !== mine) return;
  // An archived chat is still in its old mode when it goes on: that is not the user's switch.
  setChoice(root, member, picked, !!chat);
  keeper.approvals.notePermissions(root, member, picked ? `picked the ${picked.label} mode of its provider` : "picked Capsule's rules");
  if (chat) again(chat.id);
  if (!live) return;
  await keepSafe(keeper, board, member, live.id);
}

/** The user's answer to "Was that you?". */
export async function answerPermission(keeper: Keeper, board: Board, member: string, mode: string, use: boolean): Promise<void> {
  const root = dirname(board.team), ask = entryOf(root, member).ask;
  if (ask?.mode !== mode) throw new Error("That question is no longer open.");
  if (use) return choosePermissions(keeper, board, member, mode);
  picking(root, member);
  changeEntry(root, member, (e) => {
    e.kept = [...new Set([...(e.kept ?? []), `${ask.provider}:${ask.mode}`])];
    delete e.ask;
  });
}

/** After a new choice: what was given up on for this chat is tried afresh. */
export function again(agentId: string) {
  for (const key of [...settled, ...failures.keys()]) if (key.startsWith(`${agentId}:`)) { settled.delete(key); failures.delete(key); }
}

/** For messages that wait for a chat: sets it up now if it is a current chat of its team and can be. The gate in `compaction.ts` says whether they may go. */
export async function repair(keeper: Keeper, agentId: string): Promise<boolean | void> {
  const me = identityOf((await agentOf(keeper.paseo, agentId))?.metadata), board = me && openTeam(me.root);
  if (me && board && chatsOf(board).some(([, id]) => id === agentId)) return keepSafe(keeper, board, me.seat, agentId, true);
}

/** Every chat of the team that is current. */
export const chatsOf = (board: Board): [string, string][] => {
  const local = board.local();
  return [...(local.supervisor ? [["supervisor", local.supervisor]] : []), ...Object.entries(local.seats ?? {})] as [string, string][];
};
