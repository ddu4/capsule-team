// A stand-in for Paseo: real files, real tools, recorded messages.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { DaemonRpcError, type PaseoApi } from "@getpaseo/client";
import type { AgentToolContext, PluginNotifications } from "@getpaseo/plugin/server";
import { fenced } from "../server/alone.ts";
import { Approvals } from "../server/approvals.ts";
import { Compactor } from "../server/compaction.ts";
import { Board } from "../server/core/board.ts";
import { emptyBills } from "../server/core/ledger.ts";
import { logPath } from "../server/core/log.ts";
import { cover, emptyUsed, tally } from "../server/core/used.ts";
import { eventsDir } from "../server/event-store.ts";
import { readLedger } from "../server/metrics.ts";
import { told } from "../server/told.ts";
import { createTeam, claudeSettings } from "../server/team.ts";
import { teamTools } from "../server/tools.ts";
import { Watch } from "../server/watch.ts";
import { EARLIER_ID, IDENTITY } from "../shared/team.ts";

/** What Paseo's client throws when Paseo itself answers with an error. */
const refused = (error: string) => new DaemonRpcError({ requestId: "r", requestType: "refresh_agent_request", error, code: "handler_error" });
import { tmpdir, write } from "./core/helpers/teamkit.ts";

/** The start options of a Claude member as it starts on a model whose window is not known: Capsule's rules and the usual size. */
export const CLAUDE_STARTED = { extraArgs: { settings: claudeSettings(true, 193_000)! } };
/** Sets what the team has used just now, for tests of its budget. */
export function spender(t: TestContext, root: string) {
  const home = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = join(root, "copilot");
  t.after(() => {
    if (home === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = home;
  });
  return ({ aiu = 0, usd = 0, hours = 0 }) => {
    const ledger = readLedger(root)!;
    const sums = ((ledger.bills ??= emptyBills(0)).used ??= emptyUsed(0));
    // The sums are shown for a team that has a log of that kind: an empty one.
    const chat = join(root, "chat.jsonl");
    writeFileSync(chat, "");
    mkdirSync(dirname(logPath("s1")), { recursive: true });
    writeFileSync(logPath("s1"), "");
    ledger.sessions.s1 ??= { seat: "api", offset: 0 };
    if (usd) ledger.bills.sessions.p1 ??= { seat: "api", offset: 0, provider: "pi", file: chat };
    const at = Date.now();
    if (aiu) tally(sums, "api", at, "aiu", { nano: aiu * 1e9 });
    if (usd) tally(sums, "api", at, "usd", { usd: usd * 1e9 });
    if (hours) cover(sums.spans, at - hours * 3_600_000, at);
    const file = join(root, ".team/run/metrics.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger));
  };
}

export type Agent = { id: string; status: string; metadata: any; cwd: string; provider: string; model: string; pendingPermissions: any[]; features: any[]; options?: any; archivedAt?: string; config?: any; queue: any[]; /** Paseo holds its queue. */ held?: boolean; updatedAt?: string; backgroundWork?: any; /** Background work, as listed. */ running?: { kind: string }[]; /** The tool calls and messages in its timeline. */ calls?: { id: string; at: string; text?: string; turnId?: string }[]; lastUserMessageAt?: string; /** Claude Code runs for the chat. */ started?: boolean; /** Moves and answers in its timeline. */ history?: { timestamp: string; item: { type: string; [key: string]: unknown } }[]; reloads?: number; persistence?: { sessionId: string }; currentModeId?: string; availableModes?: { id: string; label: string }[] };

/** Copilot asking for a command. */
export const request = (command: string, toolCallId = command): any => ({ provider: "copilot", kind: "tool", name: "execute", title: command, detail: { type: "shell", command },
  actions: [{ id: "allow_once", behavior: "allow" }], metadata: { toolCallId, rawRequest: { toolCall: { kind: "execute", rawInput: { command, commands: [command] } } } } });

/** A Claude Code session file as the stand-in's Claude Code would write it: one line each, the last one as given. */
export function sessionFile(root: string, session: string, ...lines: (object | string)[]) {
  write(join(root, "claude/projects/p", `${session}.jsonl`), lines.map((l) => (typeof l === "string" ? l : `${JSON.stringify(l)}\n`)).join(""));
}

export function setUp(t: TestContext) {
  const root = tmpdir(t, "team-");
  // GIT_DIR and the like from the environment would make git write outside the temporary root.
  spawnSync("git", ["init", "-q", root], { env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) });
  write(join(root, "api/a.ts"), "x");
  process.env.PASEO_HOME = join(root, "paseo"); // never the real Paseo's settings
  write(join(root, "paseo/config.json"), "{}"); // without one the plugin cannot tell that no other copy is on, and does nothing
  process.env.PASEO_LISTEN = "no-daemon"; // nor its daemon: what a test that starts the plugin dials is refused at once, not tried again and again
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude"); // nor the real Claude Code's sessions
  delete process.env.COPILOT_SKILLS_DIRS; // a team member's own shell carries its skill folder
  const agents = new Map<string, Agent>();
  const sent: { to: string; text: string; how?: string; id?: string }[] = [];
  const answers: { id: string; response: any }[] = [], answeredAt: number[] = [];
  const notes: any[] = [];
  const notifications = { send: async (n: any) => { notes.push(n); return { status: "sent" }; } } as unknown as PluginNotifications;
  const host = Promise.reject(new Error("no second connection"));
  host.catch(() => undefined);
  const compactor = new Compactor(notifications, host);
  const approvals = new Approvals(notifications);
  approvals.settleMs = 30;
  const model = (id: string, label: string) => ({ id, label });
  /** What Paseo lists. */
  const providers = [
    { provider: "copilot", label: "Copilot", status: "ready", enabled: true, models: [model("m", "M"), model("big", "Big"), model("claude-sonnet-5.6", "Claude Sonnet 5.6")] },
    { provider: "claude", label: "Claude Code", status: "ready", enabled: true, models: [model("claude-sonnet-5-6", "Sonnet 5.6")] },
  ];
  const paseo = {
    providers: { snapshot: async () => ({ entries: providers }) },
    workspaces: { ref: () => ({ refresh: async () => null, directory: root, name: "repo", agents: { create: async (o: any) => {
      await fail.hold?.(o.prompt);
      const [provider, model] = o.config.provider.split("/");
      agents.set(o.agentId, { id: o.agentId, status: "idle", metadata: o.metadata, cwd: root, provider, model, pendingPermissions: [], features: [], options: o.config.options, config: o, queue: [] });
      sent.push({ to: (o.metadata[IDENTITY] ?? o.metadata[EARLIER_ID]).seat, text: o.prompt }); // an agent made under the earlier id has only that key
    } } }) },
    agents: { ref: (id: string) => ({
      refresh: async () => { if (fail.look) throw new Error(fail.look); return agents.has(id) ? { agent: agents.get(id) } : null; },
      archive: async () => { if (fail.archive) throw new Error("no connection"); agents.get(id)!.archivedAt = new Date().toISOString(); },
      backgroundWork: { list: async () => {
        const a = agents.get(id)!;
        // As Paseo does for a provider whose background work it cannot list.
        if (fail.inventory) throw new Error(fail.inventory);
        if (a.provider === "copilot") throw new Error("Background work inventory is unavailable");
        return a.running ?? [];
      } },
      queue: { list: async () => { if (fail.list) throw new Error("no connection"); return { held: !!agents.get(id)!.held, items: agents.get(id)!.queue }; }, withdraw: async (messageId: string) => { if (fail.withdraw) throw new Error("no connection"); const a = agents.get(id)!; a.queue = a.queue.filter((i) => i.id !== messageId); return { withdrawn: true }; } },
      timeline: { refetch: async (o?: any) => {
        if (fail.timeline) throw new Error("no connection");
        const entries = written.map((w, i) => (typeof w === "string" ? { timestamp: `2026-12-2${i}T00:00:00Z`, item: { type: "user_message", text: w } }
          : { timestamp: w.at, turnId: w.turnId, item: { type: w.turnId ? "assistant_message" : "user_message", text: w.text } }));
        entries.push(...(agents.get(id)?.calls ?? []).map((c) => ({ timestamp: c.at, turnId: c.turnId, item: c.text === undefined ? { type: "tool_call", callId: c.id } : { type: "user_message", text: c.text, ...(c.id ? { clientMessageId: c.id } : {}) } }) as any));
        entries.push(...(agents.get(id)?.history ?? []) as any[]);
        return fail.page ? fail.page(o, entries) : { entries };
      } },
      send: async (text: string, o: any) => { await fail.hold?.(text); if (fail.send) throw new Error("no connection"); const a = agents.get(id)!; sent.push({ to: (a.metadata[IDENTITY] ?? a.metadata[EARLIER_ID]).seat, text, how: o.activeTurnBehavior, id: o.messageId }); if (a.status === "running" && o.activeTurnBehavior === "queue") a.queue.push({ id: o.messageId ?? `q${a.queue.length}-${sent.length}`, text, state: "queued", enqueuedAt: new Date().toISOString() }); },
      setOptions: async (patch: any) => {
        if (fail.options) throw new Error(fail.options);
        const a = agents.get(id)!;
        // As Paseo does once Claude Code was started for the chat.
        if ("extraArgs" in patch && a.started) throw new Error("providerOptions.extraArgs: cannot change on a running session; it applies when the agent is opened");
        a.options = { ...a.options, ...patch };
        if ("auto_accept" in patch) a.features = [{ id: "auto_accept", value: patch.auto_accept }];
      },
      // As Paseo does: a refresh unarchives, and then opens the session.
      reload: async () => { await fail.reloading?.(id); const a = agents.get(id); if (!a) throw refused("Agent not found"); delete a.archivedAt; if (fail.unarchive) throw refused(fail.unarchive); a.started = false; a.reloads = (a.reloads ?? 0) + 1; },
      respondToPermission: async ({ requestId, response }: any) => {
        answers.push({ id: requestId, response });
        answeredAt.push(Date.now());
        // As the real client: it only sends. Whether and when Paseo resolves it is the test's to say.
        if (fail.confirm) return fail.confirm(requestId, response);
        const a = agents.get(id)!;
        a.pendingPermissions = a.pendingPermissions.filter((r) => r.id !== requestId);
        await approvals.resolved(paseo, requestId, response);
      },
    }) },
  } as unknown as PaseoApi;
  const written: (string | { text: string; at: string; turnId?: string })[] = [];
  /** A message of the user sent now, for what is weighed against when a file was written. */
  const say = async (text: string) => {
    await new Promise((done) => setTimeout(done, 20));
    written.push({ text, at: new Date().toISOString() });
  };
  const fail: { send: boolean; unarchive?: string; look?: string; reloading?: (id: string) => Promise<void> | void; options?: string; inventory?: string; reload?: (agentId: string) => Promise<void>; archive?: boolean; list?: boolean; withdraw?: boolean; hold?: (text: string) => Promise<void> | undefined; timeline?: boolean; page?: (options: any, entries: any[]) => object; confirm?: (requestId: string, response: any) => void | Promise<void> } = { send: false };
  const watch = new Watch(notifications, Promise.resolve({ paseo, get client() { return (fail.reload && { refreshAgent: fail.reload }) as never; } }), approvals, compactor, { settle: 0, look: 1e8, queue: 120_000, permission: 300_000, gate: 30 * 60_000 });
  t.after(() => watch.stop());
  const tools = teamTools(approvals, compactor, watch);
  const seat = (name: string) => [...agents.values()].find((a) => (a.metadata?.[IDENTITY] ?? a.metadata?.[EARLIER_ID])?.seat === name)!;
  const call = async (who: Agent, tool: string, input: any, signal?: AbortSignal) => {
    const def = [...tools.supervisor, ...tools.seat, tools.bringer, tools.decider].find((x) => x.name === tool)!;
    return (await def.execute(def.input.parse(tool === "report" ? { already_there: "none", ...input } : tool === "close" ? { learned: "nothing new", user_decided: [], ...input } : input), { agent: who, paseo, signal } as unknown as AgentToolContext)).text!;
  };
  /** A tool call as the member's timeline shows it. */
  const current = new Map<string, string>();
  const ran = (who: Agent, id: string) => (who.calls ??= []).push({ id, at: new Date().toISOString(), turnId: current.get(who.id) });
  /** A message that reached a member's chat; `messageId` as its sender chose it. */
  const wrote = (who: Agent, text: string, messageId = "") => {
    const at = new Date(Math.max(Date.now(), Date.parse(who.lastUserMessageAt ?? "1970-01-01") + 1)).toISOString();
    who.lastUserMessageAt = at;
    (who.calls ??= []).push({ id: messageId, text, at });
  };
  let turns = 0;
  /** A turn begins with these messages, each sent by Capsule or by the user. */
  const turn = (who: Agent, ...messages: { text: string; by?: "user" }[]) => {
    const turnId = `turn-${++turns}`;
    who.status = "running";
    current.set(who.id, turnId);
    approvals.origins?.begin(who.id, turnId);
    for (const m of messages) (who.calls ??= []).push({ id: m.by === "user" ? `u-${turns}` : `capsule-${turns}-${who.calls?.length ?? 0}`, text: m.text, at: new Date().toISOString(), turnId });
    return turnId;
  };
  const turnOver = (who: Agent, canceled = false) => { who.status = "idle"; current.delete(who.id); approvals.origins?.end(who.id, canceled); };
  const ask = async (who: Agent, id: string, command: string, toolCallId = id) => {
    who.pendingPermissions.push({ ...request(command, toolCallId), id });
    ran(who, toolCallId);
    await approvals.consider(paseo, who.id, id);
  };
  /** A team with no "Who decides" choice, which most tests are about: the user was never asked, and is asked for everything. */
  const create = async (member?: string) => {
    const id = await createNew(member);
    rmSync(dirname(eventsDir(root)), { recursive: true });
    // Such a team's supervisor has the instructions of a team where the user decides.
    told(new Board(root), { root, role: "supervisor", seat: "supervisor" }, id)();
    return id;
  };
  const createNew = (member = "api") => createTeam(paseo, { workspaceId: "w1", name: "shop", goal: "Ship it", supervisorModel: "copilot/s",
    seats: [{ name: member, owns: ["api/**"], model: "copilot/m" }, { name: "web", owns: ["web/**"], model: "copilot/m" }] });
  /** As after a reload: the same Paseo and files, and a plugin that remembers nothing. */
  const restart = () => {
    watch.stop();
    const compactor = new Compactor(notifications, host);
    const fresh = new Watch(notifications, Promise.resolve({ paseo }), approvals, compactor, { settle: 0, look: 1e8, queue: 120_000, permission: 300_000, gate: 30 * 60_000 });
    teamTools(approvals, compactor, fresh);
    fresh.add(root);
    t.after(() => fresh.stop());
  return { watch: fresh, compactor, look: async () => { await fresh.look(); await settle(); } };
  };
  return { providers, root, notifications, written, say, fail, agents, sent, answers, answeredAt, notes, approvals, compactor, watch, paseo, seat, call, ask, ran, wrote, turn, turnOver, create, createNew, restart };
}
export const settle = () => new Promise((r) => setTimeout(r, 60));

/** How often a `context.paseo` was used after its call was answered. */
export const late = { uses: 0 };

/** A call's `context.paseo` as Paseo 0.23 gives it to a screen call: it refuses once the call is answered. */
export function closing(paseo: unknown) {
  let open = true;
  return { paseo: fenced(paseo as PaseoApi, () => { if (open) return true; late.uses++; throw new Error("Caller-scoped context.paseo cannot be used after its handler returned"); }), close: () => { open = false; } };
}

/** Takes the plugin's screen calls into `handlers`, each run with such a `context.paseo`. */
export const screenCalls = (handlers: Map<string, (input: any, context: any) => Promise<any>>) => (rpc: { name: string }, fn: (input: any, context: any) => Promise<any>) =>
  void handlers.set(rpc.name, async (input, context) => {
    const call = closing(context.paseo);
    try { return await fn(input, { ...context, paseo: call.paseo }); } finally { call.close(); }
  });

export const TEAMS = join(import.meta.dirname, "fixtures/teams");
export const FILES = (dir: string): Record<string, string> => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile()).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
/** Puts a saved team in the workspace, with its agents as they were in Paseo. */
export function adopt(x: ReturnType<typeof setUp>, version: string) {
  cpSync(join(TEAMS, version), join(x.root, ".team"), { recursive: true });
  const { supervisor, seats } = JSON.parse(readFileSync(join(x.root, ".team/team.local.json"), "utf8"));
  for (const [seat, id] of Object.entries<string>({ supervisor, ...seats })) x.agents.set(id, { id, status: "idle", metadata: { [IDENTITY]: { root: x.root, role: seat === "supervisor" ? "supervisor" : "seat", seat } }, cwd: x.root,
    provider: "copilot", model: "claude-sonnet-5.6", pendingPermissions: [], features: [], queue: [] });
}
