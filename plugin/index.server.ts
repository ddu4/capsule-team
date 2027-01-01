import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { join } from "node:path";
import { Alone, fenced, waitingLine } from "./server/alone.ts";
import { holdWrites } from "./server/write-gate.ts";
import { Approvals } from "./server/approvals.ts";
import { Compactor, sessionOf } from "./server/compaction.ts";
import { answerSkip, flushAll, gateView } from "./server/gates.ts";
import { needsUser } from "./server/asks.ts";
import { fullIds, reflogEnv } from "./server/git.ts";
import { catchUp, countTurn, startCounting, stopCounting } from "./server/metrics.ts";
import { askLong } from "./server/finish.ts";
import { metricsOf, sumsOf } from "./server/numbers.ts";
import { setSeatAbout } from "./server/seat-about.ts";
import { chooseShorten, ownModel } from "./server/shorten.ts";
import { changeLines, checkGiven, chooseJob, editSkill, listSkills, openSkill, planGive, restoreSkill } from "./server/skill-edit.ts";
import { installSkills, listCopilotSkills, skillBudget, skillsEnv } from "./server/skills.ts";
import { blockedLine, connectPaseo } from "./server/connect.ts";
import { providerEnv } from "./server/paseo-config.ts";
import type { Board } from "./server/core/board.ts";
import { agentOf, chooseAfterClose, createTeam, findTeam, identityOf, inWorkspace, messageFacts, openTeam, problemIn, readRoster, rememberContext, standingOf, startByUser, suggestTeam, teamIn, waitsAfterClose, type Identity } from "./server/team.ts";
import { answerPermission, chatsOf, choosePermissions, keepSafe, noteRan, repair } from "./server/switched.ts";
import { decidesState } from "./server/decide-setting.ts";
import { news, promptRole, roleAfterTurn, roleDue } from "./server/told.ts";
import { pageAfter, pageView, teamPage } from "./server/page.ts";
import { sentLines } from "./server/signals.ts";
import { trackedOf, trackingOf } from "./server/supervisor.ts";
import { answerStaff, changeByUser, followModels, isInactive, modelRefused, settleStaff, staffCard, staffLog, syncModel } from "./server/staff.ts";
import { archiveOrphan, copyArchived, recoverCopies, sweepCopies } from "./server/copies.ts";
import { readSettings, saveSettings, tellNow } from "./server/settings.ts";
import { oldApprove, teamTools } from "./server/tools.ts";
import { opening, openingDecide } from "./server/requests.ts";
import { actOnEvents, eventsPage, eventsRow } from "./server/event-page.ts";
import { memberColors } from "./server/colors.ts";
import { answerAsk, asksView } from "./server/event-tools.ts";
import { mayGoOn, startupFlush, Watch } from "./server/watch.ts";
import { another, budgetStops, countFromNow, counting, goOnDollars, leaveStopped, readBudget, setBudget, stopTeam } from "./server/budget.ts";
import { lookAtBudget } from "./server/budget-run.ts";
import { addBudget, rosterBudget, settingsBudget } from "./server/budget-view.ts";
import { receives } from "./server/receivers.ts";
import { answered } from "./server/queue.ts";
import * as api from "./shared/team.ts";

type Tools = ReturnType<typeof teamTools>;

/** `test`: shorter waits and a stand-in for Capsule's own connection. */
export default function contribute(server: PluginServerContext, test?: { settle?: number; every?: number; host?: ReturnType<typeof connectPaseo> }) {
  // Paseo gives a plugin its SDK only inside hooks and handlers, and that SDK cannot change a model. So the plugin opens its own connection.
  const host = test?.host ?? connectPaseo();
  const blocked = blockedLine(host);
  // What acts. Made anew after every time another copy was on, see server/alone.ts.
  let compactor: Compactor, approvals: Approvals, watch: Watch, mine: typeof host;
  /** Supervisors that were still on older instructions when this version started, perhaps in the middle of a turn. */
  let outdated = new Set<string>();

  const alone = new Alone((stretch) => {
    const fence = <T>(target: T) => fenced(target, stretch.open);
    const connection = (mine = host.then((h) => ({ ...h, client: fence(h.client), paseo: fence(h.paseo) })));
    connection.catch(() => undefined);
    const notifications = fence(server.notifications);
    const compacting = (compactor = new Compactor(notifications, connection));
    startCounting();
    const approving = (approvals = new Approvals(notifications));
    const watching = (watch = new Watch(notifications, connection, approving, compacting));
    const tools = teamTools(approving, compacting, watching);
    compacting.page = (paseo, board, root) => pageAfter(sources(paseo), board, root);
    watching.lookBudget = (paseo, board, root) => lookAtBudget(around(paseo), board, root);
    compacting.repair = (paseo, agentId) => repair(keeper(paseo), agentId);
    compacting.whose = (agentId) => watching.whose(agentId);
    watching.keepChat = async (paseo, board, name, agentId) => {
      const agent = await agentOf(paseo, agentId);
      if (!agent) return;
      await keepModel(paseo, board, name, agent);
      await safeguard(paseo, board, name, agentId);
    };
    const older = (outdated = new Set<string>());
    let unfollow = () => {};
    void stretch.ready.then(async (ready) => {
      if (!ready) return;
      const { paseo } = await connection;
      await recover(paseo, approving, compacting, watching, older);
      // An idle member starts no turn, so a model picked for it is heard from Paseo's updates.
      unfollow = followModels(paseo, compacting, changedModel, (board, name, agentId) => safeguard(paseo, board, name, agentId));
      await paseo.agents.list({ subscribe: {} });
    }).catch((e) => console.error("[capsule] could not pick up where it stopped:", e));
    const stop = async () => {
      unfollow();
      stopCounting();
      compacting.stop();
      watching.stop();
      await approving.end(async () => (await connection.catch(() => undefined))?.paseo);
    };
    return { stretch, tools, fence, stop };
  }, async () => (await host).client.listPlugins(), test);
  holdWrites(() => (alone.now(), !!alone.other));

  const sources = (paseo: PaseoApi) => ({ paseo, approvals, watch, compactor });
  const around = (paseo: PaseoApi) => ({ paseo, reported: approvals.reported, compactor, approvals, watch });
  const refusal = () => (alone.other ? waitingLine(alone.other) : "Capsule Team was waiting for another copy. Try again.");
  /** The Paseo of Capsule's own connection; nothing while there is none or Paseo refuses its password. */
  const ownPaseo = async () => {
    const own = await answered(mine, 5_000).catch(() => undefined);
    return own && !own.blocked?.() ? own.paseo : undefined;
  };
  /** The Paseo for a call of the Team view. Much that a call starts goes on after it is answered, and since Paseo 0.23.0 the call's own `context.paseo` is closed then. So:
   *  Capsule's own connection; else `server.paseo` (from Paseo 0.23.0), which lasts and needs no password; else the call's own, which stays open on Paseo 0.22. */
  const lasting = async (run: NonNullable<ReturnType<typeof alone.now>>, call: PaseoApi) => (await ownPaseo()) ?? run.fence((server as { paseo?: PaseoApi }).paseo ?? call);
  /** A call of the Team view is refused while another copy is on. One that sends or changes something also waits until sends may begin. */
  const calls = (acts: boolean) => ((rpc: Parameters<PluginServerContext["handle"]>[0], handler: (input: never, context: { paseo: PaseoApi }) => unknown) =>
    server.handle(rpc, (async (input: never, context: { paseo: PaseoApi }) => {
      const run = alone.now();
      if (!run || (acts && !(await run.stretch.ready))) throw new Error(refusal());
      return handler(input, { ...context, paseo: await lasting(run, context.paseo) });
    }) as never)) as unknown as PluginServerContext["handle"];
  const read = calls(false), act = calls(true);
  /** A member's tool runs what acts now, also in a chat that was opened before another copy came and went. */
  const current = (tool: AgentToolDefinition, find: (tools: Tools) => AgentToolDefinition | undefined): AgentToolDefinition => ({ ...tool, async execute(input, context) {
    const run = alone.now(), ready = !!run && (await run.stretch.ready);
    const now = ready ? find(run.tools) : undefined;
    if (!run || !now) return { text: `${refusal()} Nothing was done: end your turn.`, isError: true };
    return now.execute(input, { ...context, paseo: run.fence(context.paseo) });
  } });

  read(api.suggestTeam, ({ workspaceId }, { paseo }) => suggestTeam(paseo, workspaceId));
  act(api.createTeam, async (input, { paseo }) => {
    const supervisorId = await createTeam(paseo, input);
    const root = paseo.workspaces.ref(input.workspaceId).directory;
    for (const member of Object.keys(input.permissions ?? {})) if (root) approvals.notePermissions(root, member, "picked a mode of its provider for it");
    return { supervisorId };
  });
  read(api.readRoster, async ({ workspaceId }, { paseo }) => {
    const roster = await readRoster(paseo, workspaceId, approvals, compactor, watch, (board) => { const v = gateView(board); return { gates: v.lines, skips: v.skips }; });
    const team = roster ? await teamIn(paseo, workspaceId) : undefined;
    if (team?.board) {
      try {
        // The newest staffing line stands under the goal while it is news; the rest is here.
        const older = staffLog(team.board).slice(roster!.staffed ? 1 : 0, roster!.staffed ? 6 : 5).map((c) => `${c.at.slice(0, 10)}: ${c.line}`);
        roster!.page = pageView(await teamPage(sources(paseo), team.board, team.root), sentLines(team.root), changeLines(team.board), older);
      } catch (e) { console.error("[capsule] the team page could not be made:", e); }
      roster!.tracking = trackedOf(trackingOf(team.board));
      try { roster!.asks = asksView(team.root); } catch (e) { console.error("[capsule] the triggers could not be read:", e); }
      try { roster!.staffCard = staffCard(team.board); } catch (e) { console.error("[capsule] the asked changes of members could not be read:", e); }
      roster!.events = eventsRow(team.root);
      try {
        const b = readBudget(team.root), parked = b && b !== "unreadable" ? b.parked ?? [] : [];
        addBudget(roster!, team.board, team.root, [...compactor.budgetKept(team.root).flatMap((k) => k.waiting.map((text) => ({ seat: k.seat, text }))), ...parked]);
      } catch (e) { console.error("[capsule] the budget could not be shown:", e); }
      roster!.colors = memberColors(team.root, roster!.members.filter((m) => m.role === "seat" && !m.copy && m.status !== "inactive").map((m) => m.name));
      try {
        const { sums, spent } = sumsOf(team.root, team.board);
        roster!.metrics = sums;
        roster!.finished = roster!.finished.map((r) => ({ ...r, spent: spent.get(r.id) }));
      } catch (e) { console.error("[capsule] the metrics could not be summed:", e); }
    }
    return { problem: await problemIn(paseo, workspaceId), roster };
  });
  read(api.readMetrics, async ({ workspaceId }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    return { metrics: team?.board ? metricsOf(team.root, team.board) : null };
  });
  read(api.readEvents, async ({ workspaceId, all, shown }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) return { events: null };
    const supervisor = team.board.local().supervisor;
    const seats = new Map(team.board.rows().map((r) => [r.id, r.seat]));
    const halted = (name: string) => { const id = team.board!.local().seats?.[name]; return !!id && watch.events.halted(team.root, id); };
    return { events: eventsPage(team.root, { all, shown, stopped: !!supervisor && watch.events.halted(team.root, supervisor), held: watch.holds(team.root) && waitsAfterClose(team.board), halted, seatOf: (id) => seats.get(id), board: team.board }) };
  });
  act(api.changeEvents, async ({ workspaceId, action }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    watch.add(team.root);
    if (action.do === "check") await watch.events.checkNow(team.board, team.root, action.name);
    else actOnEvents(team.root, action);
    return {};
  });
  read(api.readTracking, async ({ workspaceId }, { paseo }) => {
    const board = (await teamIn(paseo, workspaceId))?.board;
    return { knows: board ? trackingOf(board) : null };
  });
  act(api.chooseDecides, async ({ workspaceId, on }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    watch.add(team.root);
    await approvals.chooseDecides(team.root, on);
    return {};
  });
  act(api.setPermission, async ({ workspaceId, member, mode }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    watch.add(team.root);
    await choosePermissions(keeper(paseo), team.board, member, mode);
    return {};
  });
  act(api.answerPermission, async ({ workspaceId, member, mode, use }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    watch.add(team.root);
    await answerPermission(keeper(paseo), team.board, member, mode, use);
    return {};
  });
  act(api.setStanding, async ({ workspaceId, allow, takeBack }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    if (allow) await approvals.always(paseo, team.root, allow);
    if (takeBack) approvals.takeBack(team.root, takeBack);
    return {};
  });
  act(api.setAbout, async ({ workspaceId, seat, about }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    return { about: setSeatAbout(team.board, seat, about) };
  });
  act(api.changeMember, async ({ workspaceId, ...change }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    watch.add(team.root);
    const done = await changeByUser({ paseo, compactor, reported: approvals.reported }, team.board, change);
    return { line: done.line ?? done.text };
  });
  read(api.readSettings, async ({ workspaceId }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    return { ...readSettings(team.board), budget: settingsBudget(team.board, team.root) };
  });
  act(api.changeBudget, async ({ workspaceId, action, unit }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    if (action === "another" && unit) await another(team.root, unit);
    else if (action === "leave") leaveStopped(team.root);
    else if (action === "goOn") goOnDollars(team.root);
    else if (action === "stop") stopTeam(team.root);
    else if (action === "countFromNow") await countFromNow(team.root);
    await lookAtBudget(around(paseo), team.board, team.root);
    return {};
  });
  act(api.saveSettings, async ({ workspaceId, budget, ...settings }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    saveSettings(team.board, settings);
    if (budget) {
      const { weekly, ...limits } = budget;
      await setBudget(team.root, limits, weekly);
      await lookAtBudget(around(paseo), team.board, team.root);
    }
    // Saved either way: a note that does not go out now goes with what the supervisor gets next.
    if (settings.purpose !== undefined || settings.worktrees !== undefined) await tellNow({ paseo, compactor, watch }, team.board).catch((e) => console.error("[capsule] the supervisor was not told:", e));
    return {};
  });
  act(api.answerSkip, async ({ workspaceId, assignment, request, allow }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    await answerSkip({ paseo, reported: approvals.reported, compactor }, team.board, assignment, allow, request);
    return {};
  });
  act(api.answerStaffCard, async ({ workspaceId, request, allow }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    const { told, problem } = await answerStaff({ paseo, compactor, reported: approvals.reported }, team.board, request, allow);
    watch.add(team.root);
    const supervisor = team.board.local().supervisor;
    if (supervisor) await compactor.wake(paseo, supervisor, `[notice: staff] [capsule → supervisor] ${told}`).catch((e) => console.error("[capsule] the supervisor was not told:", e));
    if (problem) throw new Error(problem);
    return {};
  });
  act(api.answerTrigger, async ({ workspaceId, request, allow }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    const told = await answerAsk(team.board, team.root, request, allow, { paseo, compactor, reported: approvals.reported });
    watch.add(team.root);
    const supervisor = team.board.local().supervisor;
    // Kept even if the note does not go out: lookup and the team page show the triggers.
    if (supervisor) await compactor.wake(paseo, supervisor, `[notice: trigger] [capsule → supervisor] ${told}`).catch((e) => console.error("[capsule] the supervisor was not told:", e));
    return {};
  });
  act(api.setAfterClose, async ({ workspaceId, mode }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    chooseAfterClose(team.board, mode);
    return {};
  });
  act(api.continueTeam, async ({ workspaceId }, { paseo }) => {
    const team = await teamIn(paseo, workspaceId);
    if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
    await continueTeam(paseo, approvals, compactor, watch, team.root, team.board);
    return {};
  });
  read(api.messageFacts, ({ agentId }, { paseo }) => messageFacts(paseo, agentId));
  read(api.findCommits, async ({ agentId, hashes }, { paseo }) => {
    const root = identityOf((await agentOf(paseo, agentId))?.metadata)?.root;
    return { commits: root ? fullIds(root, hashes) : [] };
  });
  read(api.listSkills, async ({ workspaceId }, { paseo }) => {
    const board = await teamBoard(paseo, workspaceId);
    await listCopilotSkills(board);
    return listSkills(board);
  });
  read(api.openSkill, async ({ workspaceId, name }, { paseo }) => openSkill(await teamBoard(paseo, workspaceId), name));
  act(api.saveSkill, async ({ workspaceId, name, text, version }, { paseo }) => {
    const board = await teamBoard(paseo, workspaceId);
    const saved = editSkill(board, name, text, "user", version);
    return { name: saved.name, version: openSkill(board, saved.name).version };
  });
  act(api.restoreSkill, async ({ workspaceId, name, to, version }, { paseo }) => {
    const board = await teamBoard(paseo, workspaceId);
    restoreSkill(board, name, "user", to, version);
    return { version: openSkill(board, name).version };
  });
  act(api.giveSkill, async ({ workspaceId, name, member, has }, { paseo }) => {
    const board = await teamBoard(paseo, workspaceId);
    if (has) checkGiven(board, name);
    planGive(board, name, [member], has).save();
    return {};
  });
  act(api.chooseSkill, async ({ workspaceId, job, skill }, { paseo }) => (chooseJob(await teamBoard(paseo, workspaceId), job, skill), {}));
  act(api.setShorten, async ({ workspaceId, member, at }, { paseo }) => {
    const board = await teamBoard(paseo, workspaceId), local = board.local();
    const seat = board.seats().find((s) => s.name === member);
    if (member !== "supervisor" && !seat) throw new Error(`There is no member ${member}.`);
    if (member !== "supervisor" && board.copies()[member]) throw new Error(`${member} is a clone and takes what is chosen for its member.`);
    const agent = await agentOf(paseo, member === "supervisor" ? local.supervisor : local.seats?.[member]);
    const model = agent ? ownModel(compactor, join(board.team, ".."), agent) : (seat?.model ?? board.config().models?.supervisor)?.replace(/^[^/]*\//, "");
    const provider = agent?.provider ?? (seat?.model ?? board.config().models?.supervisor)?.split("/")[0];
    chooseShorten(board, member, at, model, agent && sessionOf(agent), provider);
    // An idle Claude chat takes its window now; a busy one at a later look.
    if (provider === "claude") for (const [name, id] of chatsOf(board)) if (name === member || board.copies()[name]?.of === member) void safeguard(paseo, board, name, id);
    return {};
  });
  act(api.writeFirst, async ({ workspaceId, member, words }, { paseo }) => {
    const board = await teamBoard(paseo, workspaceId);
    watch.add(join(board.team, ".."));
    await startByUser(paseo, board, member, words, (agentId, sent) => {
      approvals.origins.openings.set(agentId, sent.trim());
      return () => approvals.origins.openings.delete(agentId);
    });
    return {};
  });
  act(api.compactMember, async ({ agentId }, { paseo }) => (await compactor.compactNow(paseo, agentId), {}));
  server.handle(api.listTeams, async (_input, context) => {
    const run = alone.now();
    if (!run) return { waiting: refusal(), teams: [] };
    const paseo = await lasting(run, context.paseo);
    return { blocked: blocked(), teams: (await Promise.all((await paseo.workspaces.list()).entries.map(async (w) => {
      const root = paseo.workspaces.ref(w).directory;
      const team = root ? findTeam(root) : undefined;
      if (!root || !team || !inWorkspace(team, w.id)) return [];
      let waiting = approvals.pending(root).length;
      if (!team.board) return [{ workspaceId: w.id, name: team.name, seats: 0, needsUser: waiting, problem: true }];
      try { waiting = await needsUser(paseo, root, team.board, { approvals: waiting, skips: gateView(team.board).skips.length, asks: asksView(root).length, watch, compactor }) + (decidesState(root) === "ask" ? 1 : 0) + (rosterBudget(team.board, root, 0, [])?.card ? 1 : 0); }
      catch (e) { console.error("[capsule] what waits for the user could not be counted:", e); }
      return [{ workspaceId: w.id, name: team.board.config().team.name, seats: team.board.members().filter((s) => !isInactive(s)).length, needsUser: waiting, problem: false }];
    }))).flat() };
  });

  server.addHook("agent.open.before", async ({ request }) => {
    const me = identityOf(request.metadata);
    if (!me) return;
    // Capsule checks a command from the team's folder. Without this a `cd` in one call of Claude's Bash carries over to the next.
    const home: Record<string, string> = request.provider === "claude" ? { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" } : {};
    const env = { ...request.env, ...reflogEnv(me.seat), ...home, ...skillBudget(request) };
    const run = alone.now();
    // Another copy gives the tools. These settings are the same from both and have to hold, whoever judges the commands.
    if (!run) return { ...request, env };
    if (request.reason === "refresh") compactor.reopened(request.agentId);
    const brings = me.role === "seat" && opening(me.root, me.seat, request.agentId);
    const decides = me.role === "supervisor" && openingDecide(me.root, request.agentId);
    // A provider that takes a system prompt keeps the role there, whatever it shortens later. Copilot takes none.
    const board = request.capabilities?.appendSystemPrompt ? openTeam(me.root) : undefined;
    const role = board && promptRole(board, me, request.agentId);
    const own = [...run.tools[me.role].map((t) => current(t, (all) => all[me.role].find((x) => x.name === t.name))),
      ...(brings ? [current(run.tools.bringer, (all) => all.bringer)] : []), ...(decides ? [current(run.tools.decider, (all) => all.decider)] : []), ...(outdated.has(request.agentId) ? [oldApprove] : [])];
    return { ...request, ...(role ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), role] } : {}), env: { ...env, ...teamSkillsEnv(me, request) }, tools: [...request.tools, ...own] };
  });
  // Never awaited: Paseo 0.23.0 holds the request back until the hook returns, so nothing could answer it, and no person or agent may be waited for here.
  // Judged as soon as no other copy is on, also while sends still wait.
  server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    const run = alone.now();
    if (run && identityOf(agent.metadata)) void approvals.arrived(run.fence(context.paseo), agent.id, { agent, request }).catch((e) => console.error("[capsule] a request was not judged:", e));
  });
  server.addHook("agent.permission.after", async ({ requestId, resolution }, context) => {
    const run = alone.now();
    if (run) await approvals.resolved(run.fence(context.paseo), requestId, resolution);
  });
  server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
    const run = alone.now();
    if (!run) return;
    const paseo = run.fence(context.paseo), me = identityOf(agent.metadata);
    approvals.turnStarted(agent.id);
    if (!me) return;
    if (turnId) {
      // A member that events reach now stays held to that until the turn ends. Unreadable counts as one.
      let guarded = false;
      try { const b = me.role === "seat" ? openTeam(me.root) : undefined; guarded = !!b && receives(me.root, b, me.seat); } catch { guarded = true; }
      approvals.origins.begin(agent.id, turnId, guarded);
    }
    void countTurn(paseo, me, agent.id, false);
    // A compaction's own turn is no work: its end is not watched either, so it must not leave the member recorded as working.
    const work = compactor.turnBegins(agent.id);
    if (!(await run.stretch.ready)) return;
    const held = me.role === "supervisor" && watch.holds(me.root);
    if (work) watch.turnStarted(agent.id, me);
    compactor.release(me.root);
    // A real turn resumes a team that was left alone: what its gates held goes out now.
    const board = openTeam(me.root);
    // A model the user picked in Paseo goes to team.toml.
    if (board) void agentOf(paseo, agent.id).then((a) => a && keepModel(paseo, board, me.seat, a)).catch((e) => console.error("[capsule] could not keep the model in step:", e)).then(() => safeguard(paseo, board, me.seat, agent.id));
    // Writing to the supervisor continues the whole team.
    if (board && held) void continueTeam(paseo, approvals, compactor, watch, me.root, board).catch((e) => console.error("[capsule] could not continue the team:", e));
    else if (board) void flushAll({ paseo, reported: approvals.reported, compactor }, board).catch((e) => console.error("[capsule] held messages not sent:", e));
  });
  server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, context) => {
    const run = alone.now(), me = identityOf(agent.metadata);
    if (!run || !me) return;
    const paseo = run.fence(context.paseo);
    const compaction = compactor.turnOver(agent.id, outcome.kind === "canceled");
    approvals.origins.end(agent.id, outcome.kind === "canceled", compaction);
    // Before the return below: a compaction's own turn costs too.
    const counted = countTurn(paseo, me, agent.id, true);
    // Registered at once: what is sent now waits for this count before it judges the budget.
    counting(me.root, counted);
    if (!(await run.stretch.ready)) return;
    // Not while the team waits to be continued or is out of budget: it is asked at a later turn.
    void counted.then(() => (watch.holds(me.root) || budgetStops(me.root) ? undefined : askLong(paseo, compactor, me.root, me.seat))).catch((e) => console.error("[capsule] long work was not asked about:", e));
    void counted.catch(() => {}).then(() => { const b = openTeam(me.root); return b && watch.lookBudget?.(paseo, b, me.root); });
    // Claude's own count after /compact, so the card does not keep the old size.
    if (compaction) return void (agent.provider === "claude" && await rememberContext(paseo, agent.id, me));
    watch.turnEnded(agent.id, me, outcome.kind === "canceled", turnId, outcome.kind === "completed", { provider: agent.provider, ...(outcome.kind === "failed" ? { failed: outcome.error } : {}) });
    const board = openTeam(me.root);
    // Before the looks below, which may reload the chat. Of a Copilot chat it only says that a turn has completed.
    if (board && (agent.provider === "claude" || agent.provider === "copilot") && outcome.kind === "completed") await agentOf(paseo, agent.id).then((a) => a?.provider === agent.provider && noteRan(board, agent.id, a.persistence?.sessionId ?? (a.provider === "copilot" ? agent.id : undefined))).catch((e) => console.error("[capsule] the completed turn was not noted:", e));
    if (board) {
      // Not awaited: both may wait for the team's queue, and its holder may be sending to this very agent.
      void agentOf(paseo, agent.id).then((a) => a && keepModel(paseo, board, me.seat, { ...a, status: "idle" })).catch((e) => console.error("[capsule] could not keep the model in step:", e)).then(() => safeguard(paseo, board, me.seat, agent.id));
      void settleStaff({ paseo, compactor }, board).then(async (lines) => { for (const line of lines) await approvals.tell(board.local().supervisor!, `staff-${line.split(" ")[0]}-inactive`, "Team changed", line); }).catch((e) => console.error("[capsule] could not settle who is on the team:", e));
      void sweepCopies(paseo, board).then(() => archiveOrphan(paseo, board, me.seat, agent.id)).catch((e) => console.error("[capsule] could not end a clone:", e));
    }
    await rememberContext(paseo, agent.id, me);
    if (board) await roleAfterTurn(paseo, board, me, agent.id, agent.provider === "claude").catch((e) => console.error("[capsule] could not see whether the chat was shortened:", e));
    // Not awaited, as above: its system prompt is brought up to date before somebody writes to it.
    if (roleDue(agent.id) && !watch.holds(me.root)) void watch.reopen(paseo, me.root);
    await compactor.turnEnded(agent.id, me);
  });
  server.addHook("agent.close.after", async ({ agent }) => { if (alone.now()) approvals.forget(agent.id); });
  server.addHook("agent.archive.after", async ({ agent }, context) => {
    const run = alone.now();
    if (!run) return;
    approvals.forget(agent.id);
    if (!(await run.stretch.ready)) return;
    const paseo = run.fence(context.paseo), me = identityOf(agent.metadata), board = me && openTeam(me.root);
    // Not awaited: the supervisor may be busy, and this hook also runs for Capsule's own archiving.
    if (board) void copyArchived({ paseo, compactor, reported: approvals.reported }, board, me.seat, agent.id, watch.holds(me.root)).catch((e) => console.error("[capsule] a clone without a chat was not reported:", e));
  });

  // Requests raised while the plugin was stopped fire no hook, and a compaction may have been cut short.
  const changedModel = (board: Board, line: string) => approvals.tell(board.local().supervisor!, `staff-model-${Date.now()}`, "Team changed", line);
  const keepModel = async (paseo: PaseoApi, board: Board, name: string, agent: PaseoAgent) => {
    const line = await syncModel(compactor, board, name, agent, modelRefused({ paseo, compactor }, board, changedModel));
    if (line) await changedModel(board, line);
  };
  const setMode = async (agentId: string, provider: string, mode: string) => (await mine).client.setAgentMode(agentId, mode, { expectedProvider: provider });
  const unreachable = async () => (await ownPaseo()) ? undefined : `${blocked() ?? "Capsule has no connection of its own to Paseo."} A mode is changed only over that connection, so nothing was changed.`;
  const keeper = (paseo: PaseoApi) => ({ paseo, compactor, approvals, changed: changedModel, setMode, unreachable });
  /** After a move to another provider in Paseo's picker. Call after `keepModel`: a Claude chat is given its role again from team.toml. */
  const safeguard = async (paseo: PaseoApi, board: Board, name: string, agentId: string) => {
    if (!chatsOf(board).some(([, id]) => id === agentId)) return;
    await keepSafe(keeper(paseo), board, name, agentId).catch((e) => console.error(`[capsule] the chat of ${name} could not be looked at:`, e));
  };
  alone.now();
  return async () => {
    await alone.close()?.stop();
    await (await host.catch(() => undefined))?.client.close();
  };
}

/** The member's team skills, added to the folders Copilot already had: from Paseo's provider settings, else from Paseo's own environment. */
function teamSkillsEnv(me: Identity, request: { provider: string; purpose?: string; env: Record<string, string> }): Record<string, string> {
  try {
    const board = openTeam(me.root);
    if (!board) return {};
    return skillsEnv(board, me, request, providerEnv(request.provider, "COPILOT_SKILLS_DIRS"));
  } catch (e) {
    console.error(`[capsule] could not give ${me.seat} its team skills:`, e);
    return {};
  }
}

/** The board of the workspace's team, for a call of the Team view. */
async function teamBoard(paseo: PaseoApi, workspaceId: string): Promise<Board> {
  const team = await teamIn(paseo, workspaceId);
  if (!team?.board) throw new Error(team?.problem ?? "There is no team in this workspace.");
  return team.board;
}

/** What the automatic start does, without its checks: each member that was cut off is told once, and what the gates held goes out. */
export async function continueTeam(paseo: PaseoApi, approvals: Approvals, compactor: Compactor, watch: Watch, root: string, board: Board) {
  watch.release(root);
  compactor.release(root);
  for (const { agent } of (await paseo.agents.list()).entries) {
    const me = identityOf(agent.metadata);
    if (me?.root === root) await watch.resume(paseo, agent, me, true).catch((e) => console.error(`[capsule] could not continue ${me.seat}:`, e));
  }
  await flushAll({ paseo, reported: approvals.reported, compactor }, board);
  await watch.startWaiting?.(paseo, board, root).catch((e) => console.error("[capsule] waiting assignments could not be looked at:", e));
  await watch.lookBudget?.(paseo, board, root);
}

/** What the start of the plugin does for the teams it finds. */
export async function recover(paseo: PaseoApi, approvals: Approvals, compactor: Compactor, watch: Watch, outdated: Set<string>) {
  const members = (await paseo.agents.list()).entries.flatMap(({ agent }) => { const me = identityOf(agent.metadata); return me ? [{ agent, me }] : []; });
  // One team with a problem does not keep the others from going on.
  const each = async (run: (m: (typeof members)[number]) => unknown) => {
    for (const m of members) try { await run(m); } catch (e) { console.error(`[capsule] could not pick up ${m.me.seat} in ${m.me.root}:`, e); }
  };
  void catchUp(paseo, members);
  // First: an old built-in that is still there would count as a job's skill in the instructions.
  await each(({ me }) => { const board = openTeam(me.root); if (board) installSkills(board); });
  // Before anything is answered: a seat that goes on can report, and its report brings the supervisor the new instructions while the old turn still runs.
  await each(({ agent, me }) => { const board = me.role === "supervisor" ? openTeam(me.root) : undefined; if (board && news(board, me, agent.id)?.onlyWork === false) outdated.add(agent.id); });
  // A team that is left alone gets no reminder either: the hold comes first.
  await each(({ me }) => { const board = openTeam(me.root); if (board && !mayGoOn(board, me.root)) watch.hold(me.root); });
  await each(({ agent, me }) => {
    compactor.recover(me.root);
    watch.pickUp(agent, me);
  });
  // Paseo closes every member when it stops: the ones that were cut off go on.
  const flushed = new Set<string>();
  await each(async ({ me }) => { const board = openTeam(me.root); if (board && !flushed.has(me.root)) { flushed.add(me.root); await startupFlush({ paseo, reported: approvals.reported, compactor }, board, me.root); } });
  // A copy whose assignment ended or that nothing records is archived; one without a chat is told to the supervisor.
  await each(async ({ agent, me }) => { const board = openTeam(me.root); if (board && me.role === "seat" && !agent.archivedAt) await archiveOrphan(paseo, board, me.seat, agent.id); });
  const copied = new Set<string>();
  await each(async ({ me }) => { const board = openTeam(me.root); if (board && !copied.has(me.root)) { copied.add(me.root); await recoverCopies({ paseo, reported: approvals.reported, compactor }, board, !mayGoOn(board, me.root)); } });
  await each(({ agent, me }) => watch.resume(paseo, agent, me));
  await each(async ({ agent }) => { for (const r of agent.pendingPermissions) await approvals.consider(paseo, agent.id, r.id, undefined, { agent, request: r }, true); });
}
