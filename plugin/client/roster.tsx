import { usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { AgentChat, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Pressable, View } from "react-native";
import { useSent } from "./asked";
import { Dots } from "./working";
import { COMPACTION_MAY_RUN, COMPACTION_NOT_KNOWN, denialFor, canCompact, memberLabel, shownName, compactMember, setStanding, answerSkip, answerStaffCard, answerTrigger, continueTeam, type Assignment, type Boundary, type GateLine, type SkipRequest, type Compaction, type Member, type PendingRequest, type Roster, type TriggerRequest, triggerCardWords, type StaffCard, writeFirst, FIRST_MAX } from "../shared/team";
import { updated, version } from "../shared/version";
import { runningLine } from "./about";
import { MemberCard, Row } from "./member-card";
import { spentText } from "./metrics.ts";
import { EventsEntry, EventsScreen } from "./events-page";
import { MetricsEntry, MetricsScreen } from "./metrics-page";
import { useClaude, useModels } from "./models";
import { PermissionBadge, AskedCard } from "./permission-field";
import { approvalsText, providerOf } from "./providers.ts";
import { staffLine, staffWhy } from "./staff-card.ts";
import { Questions } from "./questions";
import { BudgetBar, BudgetCard } from "./budget";
import { SkillsRow } from "./skills-view";
import { foldOpen, foldToSave, teamProblems, viewSettings, worthKnowing, type FoldName } from "./skills.ts";
import { staffedLine } from "../shared/team";
import { assignmentState, quiet, toneOf } from "./states.ts";
import { doing, DRAFT_LABEL, draftLine, finishedBy, pressGate, questionCard, readAgain } from "./status.ts";
import { TeamColors, Tile } from "./tile";
import { TrackingLine, TrackingPage } from "./tracking-page";
import { ago, Badge, Button, Card, errorText, Fold, Input, Link, Presses, Rich, Section, T, useColor, useUi } from "./ui";
import { DecidesCard, Judged } from "./decides";

const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** Claude says only how large the chat was: its own size right after is far too low to show as the saving. */
const compacted = (c: Compaction) => (!c.compacted ? `${c.error === COMPACTION_NOT_KNOWN || c.error === COMPACTION_MAY_RUN ? "Not known" : "Failed"} ${ago(c.at)}. ${c.error}`
  : c.after === null && !c.first ? `${ago(c.at)}${c.before ? `, from ${tokens(c.before)} tokens` : ""}`
  : `${ago(c.at)}, ${tokens(c.before)} to ${tokens(c.first?.input ?? c.after ?? 0)} tokens for ${c.aiu.toFixed(1)} AIU`);
const work = (a: Assignment) => `${a.id}${a.revision > 1 ? ` r${a.revision}` : ""}`;

/** Whether there is room for a chat or the Tracking page beside the list. */
export const hasSideBySide = (compact: boolean) => !compact && typeof AgentChat === "function";

export type BesidePage = "tracking" | "metrics" | "events";

export function RosterView({ roster, openAgent, onSkills, beside, onPage, onSettings }: { roster: Roster; openAgent?: (id: string) => void; onSkills(): void; /** The page beside the list, instead of a chat. */ beside: BesidePage | null; onPage(page: BesidePage | null): void; onSettings(): void }) {
  const { compact, theme } = useUi();
  // With a chat beside the list one member is always selected. On a phone a press only unfolds the details.
  const [selected, setSelected] = useState<string | null>(compact ? null : "supervisor");
  const split = hasSideBySide(compact);
  const chat = split ? roster.members.find((m) => m.name === selected)?.agentId : null;
  const mine = roster.requests, skips = roster.skips ?? [], asks = roster.asks ?? [], gates = roster.gates ?? [];
  const listed = roster.members.filter((m) => m.status !== "inactive" && !m.copy).map((m) => ({ m, now: doing(m, roster) })).sort((a, b) => a.now.rank - b.now.rank);
  // A copy stands under its member, wherever that one is.
  const members = listed.flatMap((x) => [x, ...roster.members.filter((c) => c.copy?.of === x.m.name).map((m) => ({ m, now: doing(m, roster) }))]);
  const inactive = roster.members.filter((m) => m.status === "inactive");
  const [showInactive, setShowInactive] = useState(false);
  const count = roster.tracking ?? roster.knows;
  const models = useModels().data;
  const supervisor = roster.members.find((m) => m.name === "supervisor")?.agentId;
  const toSupervisor = supervisor && (split || openAgent) ? () => { if (!split) return openAgent!(supervisor); setSelected("supervisor"); if (beside) onPage(null); } : undefined;
  const question = questionCard(roster);
  const cards = [
    ...(roster.interrupted ? [<InterruptedCard key="interrupted" roster={roster} />] : []),
    ...(roster.staffCard ? [<MembersCard key={roster.staffCard.request} card={roster.staffCard} workspaceId={roster.workspaceId} />] : []),
    ...skips.map((r) => <SkipCard key={r.request} request={r} workspaceId={roster.workspaceId} />),
    ...roster.members.filter((m) => m.permissions?.ask && m.status !== "inactive").map((m) => <AskedCard key={`mode-${m.name}-${m.permissions!.ask!.mode}`} member={m} roster={roster} openAgent={openAgent} />),
    ...asks.map((r) => <TriggerCard key={r.request} request={r} workspaceId={roster.workspaceId} />),
    ...mine.map((r) => <RequestCard key={r.id} request={r} members={roster.members} workspaceId={roster.workspaceId} openAgent={openAgent} />),
    ...(question ? [<QuestionCard key="question" lines={question.lines} onChat={toSupervisor} />] : []),
  ];
  const budget = roster.budget;
  if (budget?.card) cards.unshift(<BudgetCard key={`budget ${budget.card.buttons.map((b) => b.action + (b.unit ?? "")).join(" ")}`} workspaceId={roster.workspaceId} card={budget.card} onChange={onSettings} />);
  // One wait, one place: a card says more than the line.
  if (!cards.length && roster.still) cards.push(<StillLine key="still" text={roster.still.text} onChat={toSupervisor} />);
  // Not a wait of the team, so it takes the place of nothing.
  if (roster.deciding === "ask") cards.push(<DecidesCard key="decides" workspaceId={roster.workspaceId} />);
  const rows = (all: typeof members) => (
    <View style={{ marginHorizontal: -10 }}>
      {all.map(({ m, now }, i) => (
        <MemberRow key={m.name} member={m} now={now} roster={roster} selected={m.name === selected} layer={all.length - i}
          onPress={() => { setSelected(!split && m.name === selected ? null : m.name); if (beside) onPage(null); }} onOpen={m.agentId && openAgent ? () => openAgent(m.agentId!) : undefined} />
      ))}
    </View>
  );
  const trouble = teamProblems(roster);
  const list = (
    <View style={{ gap: 26 }}>
      <View style={{ gap: 2 }}>
        <T size="sm" tone="muted">{roster.asked.at ? `You asked, ${ago(roster.asked.at)}` : "Goal"}</T>
        <T lines={2}>{roster.asked.text.replace(/\s+/g, " ")}</T>
      </View>
      {roster.staffed ? (
        <View style={{ flexDirection: "row", gap: 10 }}>
          <View style={{ paddingTop: 2 }}><Icon name="UserPlus" size={16} color={theme.colors.foregroundMuted} /></View>
          <View style={{ flex: 1, minWidth: 0 }}><T>{`${staffedLine(roster.staffed.line, (id) => models?.byId.get(id)?.label).replace(/[.\s]*$/, "")}. `}<T size="sm" tone="muted">{ago(roster.staffed.at)}</T></T></View>
        </View>
      ) : null}
      {trouble.files ? <T tone={toneOf("waiting")}>{trouble.files}</T> : null}
      {trouble.skills ? <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label={trouble.skills} onPress={onSkills} /></View> : null}
      <NeedsYou cards={cards} />
      {/* The card says the same figures. */}
      {budget?.stopped ? <BudgetCard quiet workspaceId={roster.workspaceId} card={budget.stopped} onChange={onSettings} />
        : budget?.bar && !budget.card ? <View style={{ marginBottom: -14 }}><BudgetBar bar={budget.bar} onPress={() => onPage("metrics")} /></View> : null}
      {budget?.warning ? <T size="sm" tone="warning">{budget.warning}</T> : null}
      {/* Above what follows, so that a tooltip is not covered. */}
      <View style={{ zIndex: 1 }}>
        <Section title={members.some(({ now }) => now.rank < 2) ? "Now" : "Nothing in progress"}>{rows(members)}</Section>
      </View>
      {inactive.length ? (
        <View style={{ gap: 10, zIndex: 1 }}>
          <Fold title={`${inactive.length} inactive`} open={showInactive} onPress={() => setShowInactive(!showInactive)} />
          {showInactive ? rows(inactive.map((m) => ({ m, now: doing(m, roster) }))) : null}
        </View>
      ) : null}
      {gates.length ? <Section title="Reviews and checks">{gates.map((g) => <GateRow key={`${g.assignment}${g.kind}`} line={g} members={roster.members} />)}</Section> : null}
      {roster.page?.groups.length ? <TeamPageSection page={roster.page} /> : null}
      {count ? <TrackingLine knows={count} open={beside === "tracking"} onPress={() => onPage(beside === "tracking" ? null : "tracking")} /> : null}
      {roster.events ? <EventsEntry events={roster.events} open={beside === "events"} onPress={() => onPage(beside === "events" ? null : "events")} /> : null}
      {roster.metrics ? <MetricsEntry sums={roster.metrics} open={beside === "metrics"} onPress={() => onPage(beside === "metrics" ? null : "metrics")} /> : null}
      <Approvals roster={roster} />
      {roster.judged?.length ? <Judged rows={roster.judged} members={roster.members} /> : null}
      {roster.finishedCount ? <Finished roster={roster} openAgent={openAgent} /> : null}
      <SkillsRow workspaceId={roster.workspaceId} onPress={onSkills} />
      <T size="sm" tone="muted">{runningLine({ version, updated }, roster.server)}</T>
    </View>
  );
  if (!split) return <TeamColors.Provider value={roster}>{list}</TeamColors.Provider>;
  return (
    <TeamColors.Provider value={roster}>
    <View style={{ flexDirection: "row", flex: 1, minHeight: 0 }}>
      <ScrollView style={{ width: 424, flexGrow: 0 }} contentContainerStyle={{ padding: 20 }}>{list}</ScrollView>
      <View style={{ flex: 1, minWidth: 0, borderLeftWidth: 1, borderColor: theme.colors.border }}>
        {beside === "tracking" && count ? <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20 }}><TrackingPage roster={roster} onBack={() => onPage(null)} /></ScrollView>
          : beside === "events" ? <ScrollView key="events" keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, width: "100%", maxWidth: 820 }}><EventsScreen key={roster.workspaceId} roster={roster} onBack={() => onPage(null)} /></ScrollView>
          : beside === "metrics" && roster.metrics ? <ScrollView key="metrics" contentContainerStyle={{ padding: 20, width: "100%", maxWidth: 820 }}><MetricsScreen key={roster.workspaceId} roster={roster} onBack={() => onPage(null)} /></ScrollView>
          : chat ? <View style={{ flex: 1, minHeight: 0 }}><Unsent key={chat} member={roster.members.find((m) => m.name === selected)!} workspaceId={roster.workspaceId} /><AgentChat key={`chat-${chat}`} agentId={chat} /></View> : <NoChat member={roster.members.find((m) => m.name === selected)} workspaceId={roster.workspaceId} />}
      </View>
    </View>
    </TeamColors.Provider>
  );
}

/** Stays while there is no card, so that it knows when one comes. */
function NeedsYou({ cards }: { cards: ReactElement[] }) {
  const [gate] = useState(() => pressGate());
  const keys = cards.map((c) => String(c.key));
  useLayoutEffect(() => gate.show(keys));
  return cards.length ? <Presses.Provider value={gate}><Section title="Needs you" icon="Hand">{cards}</Section></Presses.Provider> : null;
}

/** A fold that stays on this device as the user left it: whether it is open, and the press. */
function useFold(fold: FoldName) {
  const stored = useSettings(viewSettings);
  const [pressed, setPressed] = useState<boolean>();
  const open = foldOpen(stored, pressed, fold);
  const write = foldToSave(stored, pressed, fold);
  // Once per choice and revision, so a save that fails is not tried forever.
  const tried = useRef("");
  useEffect(() => {
    const key = write && `${write.revision}:${write.values[fold]}`;
    if (!write || tried.current === key || stored.status !== "ready") return;
    tried.current = key!;
    void stored.save(write.values, write.revision);
  });
  return [open, () => setPressed(!open)] as const;
}

/** The team page: facts under short headings. What "Needs you", the member list and "Tracking" show is not repeated here. */
function TeamPageSection({ page }: { page: NonNullable<Roster["page"]> }) {
  const [open, press] = useFold("worthKnowing");
  return (
    <View style={{ gap: 10 }}>
      <Fold title={worthKnowing(page)} open={open} onPress={press} />
      {open ? <Groups groups={page.groups} /> : null}
      {open && page.left ? <View style={{ paddingLeft: 22 }}><T size="sm" tone="muted">{`${page.left} less important left out`}</T></View> : null}
    </View>
  );
}

function Groups({ groups }: { groups: NonNullable<Roster["page"]>["groups"] }) {
  return groups.map((group) => (
    <View key={group.title} style={{ gap: 4, paddingLeft: 22 }}>
      <T size="sm" tone="muted">{group.title}</T>
      {group.lines.map((line, i) => <T key={i} selectable>{line}</T>)}
    </View>
  ));
}

function RequestCard({ request, members, workspaceId, openAgent }: { request: PendingRequest; members: Roster["members"]; workspaceId: string; openAgent?: (id: string) => void }) {
  const { theme } = useUi();
  const paseo = usePaseo();
  const toast = useToast();
  const queries = useQueryClient();
  const answer = useMutation({
    mutationFn: async (allow: boolean) => {
      const agent = paseo.agents.ref(request.agentId);
      const pending = (await agent.refresh())?.agent.pendingPermissions.find((r) => request.requestId === r.id);
      if (!pending) throw new Error("This request was already answered.");
      await agent.respondToPermission({ requestId: pending.id, response: allow ? { behavior: "allow", selectedActionId: "allow_once" } : { behavior: "deny", message: pending.provider === "claude" ? denialFor(request.reason, request.neutral) : "Denied by the user." } });
    },
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const setFor = useRpc(setStanding);
  const always = useMutation({
    mutationFn: () => setFor({ workspaceId, allow: request.requestId }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const answered = useSent(answer), allowed = useSent(always);
  const busy = answered || allowed;
  return (
    <Card tone={toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold><Tile name={request.member} inText />{`${shownName(request.member, members)} ${request.title}`}</T>
        <T size="sm" tone="muted">{`Needs you because it ${request.reason}.`}</T>
        {request.passed ? <T size="sm" tone="muted">{request.passed}</T> : null}
      </View>
      {/* Never cut: a person has to see all of it before allowing it. */}
      <View style={{ backgroundColor: theme.colors.surface2, borderRadius: 8, padding: 10 }}>
        <T size="sm" mono>{request.what}</T>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {request.simple ? <Button kind="primary" label="Allow once" busy={busy} onPress={() => answer.mutate(true)} /> : null}
        {request.simple ? <Button label="Deny" disabled={busy} onPress={() => answer.mutate(false)} /> : null}
        <Button kind="plain" label="Open chat" onPress={() => openAgent?.(request.agentId)} />
      </View>
      {request.simple && request.always ? <Button label={`Always allow ${request.always}`} disabled={busy} onPress={() => always.mutate()} /> : null}
    </Card>
  );
}

const GATE_STATE = { waiting: "waiting", passed: "done", findings: "failed", decide: "failed", skipped: "idle", settled: "idle" } as const;
/** One line: which assignment, review or check, by whom, on which commit, and where it stands. */
function GateRow({ line: g, members }: { line: GateLine; members: Roster["members"] }) {
  const color = useColor(), tone = quiet(toneOf(GATE_STATE[g.state]));
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ paddingTop: 2 }}><Icon name={g.state === "passed" ? "Check" : g.state === "findings" || g.state === "decide" ? "X" : g.state === "skipped" ? "Ban" : g.state === "settled" ? "Gavel" : "LoaderCircle"} size={14} color={color(tone)} /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <T lines={2}><T tone="muted">{`${g.assignment} `}</T>{`${g.kind} by `}<Tile name={g.seat} small inText />{shownName(g.seat, members)}{g.commit ? <T tone="muted">{` · ${g.commit.slice(0, 7)}`}</T> : null}<T tone={tone}>{` · ${g.text ?? g.state}`}</T></T>
      </View>
    </View>
  );
}

/** The supervisor asked to close without the review or check. Only this answer lets it through; it names the request it answers. */
function SkipCard({ request: r, workspaceId }: { request: SkipRequest; workspaceId: string }) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(answerSkip);
  const answer = useMutation({
    mutationFn: (allow: boolean) => run({ workspaceId, assignment: r.assignment, request: r.request, allow }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const sent = useSent(answer);
  return (
    <Card tone={toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold>{`Skip the ${r.needs} of ${r.assignment}?`}</T>
        <T size="sm" tone="muted" lines={2}>{r.title}</T>
        <T size="sm" tone="muted">{`The supervisor asked ${ago(r.at)}. Its reason:`}</T>
        <T selectable>{r.why}</T>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button kind="primary" label="Allow" busy={sent} onPress={() => answer.mutate(true)} />
        <Button label="Deny" disabled={sent} onPress={() => answer.mutate(false)} />
      </View>
    </Card>
  );
}

/** The supervisor asks to change members beyond the user's limits. One answer for everything listed. */
function MembersCard({ card, workspaceId }: { card: StaffCard; workspaceId: string }) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(answerStaffCard);
  const models = useModels().data;
  const [open, setOpen] = useState(false);
  const short = (id: string) => models?.byId.get(id)?.label ?? id;
  const full = (id: string) => (models?.byId.has(id) ? `${short(id)} (${models.providerNames.get(providerOf(id))})` : id);
  const answer = useMutation({
    mutationFn: (allow: boolean) => run({ workspaceId, request: card.request, allow }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const sent = useSent(answer);
  return (
    <Card tone={toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold>Change the team?</T>
        <T size="sm" tone="muted">{staffWhy(card, short)}</T>
      </View>
      {card.items.map((item) => (
        <View key={item.member} style={{ gap: 2 }}>
          <T bold>{staffLine(item, full)}</T>
          <T size="sm" tone="muted" lines={open ? undefined : 1} selectable>{item.reason}</T>
          {open ? item.details.map((l, i) => <T key={i} size="sm" tone="muted" selectable>{l}</T>) : null}
        </View>
      ))}
      <Fold title="Details" open={open} onPress={() => setOpen(!open)} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button kind="primary" label={card.items.length > 1 ? `Allow all ${card.items.length}` : "Allow"} busy={sent} onPress={() => answer.mutate(true)} />
        <Button label="Deny" disabled={sent} onPress={() => answer.mutate(false)} />
      </View>
    </Card>
  );
}

/** The supervisor wants a trigger that needs the user's yes. The command is folded away, and whole when opened. */
function TriggerCard({ request: r, workspaceId }: { request: TriggerRequest; workspaceId: string }) {
  const { theme } = useUi();
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(answerTrigger);
  const [open, setOpen] = useState(!!r.switchOn);
  const answer = useMutation({
    mutationFn: (allow: boolean) => run({ workspaceId, request: r.request, allow }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const sent = useSent(answer);
  const words = triggerCardWords(r);
  return (
    <Card tone={toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold selectable>{words.title}</T>
        {words.what ? <T size="sm">{words.what}</T> : null}
        {words.does ? <T size="sm">{words.does}</T> : null}
        {words.also ? <T size="sm">{words.also}</T> : null}
        {words.rhythm ? <T size="sm" tone="muted">{words.rhythm}</T> : null}
        {words.receiver ? <T size="sm">{words.receiver}</T> : null}
        <T size="sm" tone="muted" lines={8}>{r.found}</T>
        {r.why ? <T size="sm" tone="muted">{`Needs you because ${r.why}.`}</T> : null}
      </View>
      <Fold title="Command" open={open} onPress={() => setOpen(!open)} />
      {open ? <View style={{ backgroundColor: theme.colors.surface2, borderRadius: 8, padding: 10 }}><T size="sm" mono selectable>{r.command}</T></View> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button kind="primary" label="Allow" busy={sent} onPress={() => answer.mutate(true)} />
        <Button label="Deny" disabled={sent} onPress={() => answer.mutate(false)} />
      </View>
    </Card>
  );
}

/** Paseo was closed while members worked, and the team was not told to go on by itself. */
function QuestionCard({ lines, onChat }: { lines: string[]; onChat?: () => void }) {
  return (
    <Card tone={toneOf("needs")}>
      <T>The supervisor asks you</T>
      {lines.map((l, i) => <T key={i} tone="muted" lines={2}>{`"${l}"`}</T>)}
      {onChat ? <View style={{ flexDirection: "row", gap: 8 }}><Button kind="primary" label="Answer in its chat" onPress={onChat} /></View> : null}
    </Card>
  );
}

function StillLine({ text, onChat }: { text: string; onChat?: () => void }) {
  return (
    <View style={{ gap: 4 }}>
      <T tone="muted">{text}</T>
      {onChat ? <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label="Open the supervisor's chat" onPress={onChat} /></View> : null}
    </View>
  );
}

function InterruptedCard({ roster: { workspaceId, interrupted: i } }: { roster: Roster }) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(continueTeam);
  const go = useMutation({
    mutationFn: () => run({ workspaceId }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const sent = useSent(go);
  return (
    <Card tone={toneOf("needs")}>
      <T>{`${i!.text}${i!.at ? ` Last at work ${ago(i!.at)}.` : ""}`}</T>
      <View style={{ flexDirection: "row", gap: 8 }}><Button kind="primary" label="Continue" busy={sent} onPress={() => go.mutate()} /></View>
    </Card>
  );
}

function MemberRow({ member: m, now, roster, selected, layer, onPress, onOpen }: { member: Member; now: ReturnType<typeof doing>; roster: Roster; selected: boolean; layer: number; onPress(): void; onOpen?: () => void }) {
  const { theme: { colors } } = useUi();
  const on = selected ? colors.surface2 : colors.surface0, tone = quiet(now.tone), color = useColor()(tone, on);
  const open = roster.open.filter((r) => r.seat === m.name);
  const models = useModels();
  const compactable = canCompact(m) && !roster.requests.some((r) => r.agentId === m.agentId);
  return (
    <View style={{ borderRadius: 8, marginLeft: m.copy ? 22 : 0, backgroundColor: selected ? colors.surface2 : "transparent", zIndex: layer }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${memberLabel(m)}, ${now.text}${m.autoAccept ? ", Auto Accept is on" : ""}${m.permissions?.chosen ? `, you chose ${m.permissions.chosen.label}` : ""}`} aria-expanded={selected} onPress={onPress} style={({ pressed }) => ({ flex: 1, minWidth: 0, flexDirection: "row", gap: 10, padding: 10, opacity: pressed ? 0.7 : 1 })}>
          <View style={{ width: 16, height: 20, alignItems: "center", justifyContent: "center" }}>
            {now.icon === "LoaderCircle" ? <Dots color={colors.foreground} /> : <Icon name={now.icon} size={16} color={color} />}
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8 }}>
              <Tile name={m.name} />
              <T bold>{memberLabel(m)}</T>
              <T size="sm" tone={tone} on={on}>{now.text}</T>
              {m.copy ? <T size="sm" tone="muted" on={on}>{models.data?.byId.get(m.model)?.label ?? m.model.split("/").pop()}</T> : null}
              {m.autoAccept ? <Badge label="Auto Accept" tone="warning" /> : null}
              {m.status === "inactive" || m.copy ? null : <PermissionBadge member={m} />}
            </View>
            {open.map((r) => <T key={r.id} lines={2}><T tone="muted">{`${work(r)} `}</T>{r.summary}</T>)}
            {now.note ? <T size="sm" tone="muted">{now.note}</T> : null}
          </View>
        </Pressable>
        {compactable ? <CompactNow member={m} workspaceId={roster.workspaceId} /> : null}
      </View>
      {/* Outside the row, which is one button: each of these lines opens by itself. */}
      {open.some((r) => r.questions) ? (
        <View style={{ gap: 6, paddingLeft: 36, paddingRight: 10, paddingBottom: 8 }}>
          {open.map((r) => <Questions key={r.id} assignment={r} members={roster.members} prefix={open.length > 1 ? `${r.id} ` : ""} />)}
        </View>
      ) : null}
      {selected ? <Details member={m} roster={roster} onOpen={onOpen} /> : null}
    </View>
  );
}

const writable = (m: Member) => m.kind === "product" && !m.copy && m.status !== "inactive" && !m.agentId;
/** Kept while the box is away, as it is while the chat is being started. */
const drafts = new Map<string, string>();

function NoChat({ member: m, workspaceId }: { member?: Member; workspaceId: string }) {
  if (!m) return null;
  return (
    <View style={{ padding: 24, maxWidth: 620 }}>
      {writable(m) ? <WriteFirst key={m.name} member={m} workspaceId={workspaceId} />
        : <T tone="muted">{`${m.name} has no chat yet.${m.role === "seat" && m.status !== "inactive" ? " It starts with its first assignment: ask the supervisor." : ""}`}</T>}
    </View>
  );
}

function WriteFirst({ member: m, workspaceId }: { member: Member; workspaceId: string }) {
  const key = `${workspaceId}\0${m.name}`;
  const [words, setWords] = useState(drafts.get(key) ?? "");
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(writeFirst);
  const send = useMutation({
    mutationKey: ["capsule-write", key],
    mutationFn: (text: string) => run({ workspaceId, member: m.name, words: text }),
    onSuccess: () => { drafts.delete(key); setWords(""); },
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const over = words.trim().length - FIRST_MAX;
  return (
    <View style={{ gap: 8 }}>
      <T tone="muted">{`${m.name} has no chat yet. Your message starts it.`}</T>
      <Input label={`Message to ${m.name}`} multiline autoCapitalize="sentences" autoCorrect value={words} editable={!send.isPending} onChangeText={(text) => { drafts.set(key, text); setWords(text); }} />
      {over > 0 ? <T size="sm" tone="warning">{`Too long by ${over.toLocaleString("en-US")} characters: a first message takes ${FIRST_MAX.toLocaleString("en-US")}. Send the rest in the chat.`}</T> : null}
      <View style={{ flexDirection: "row" }}><Button kind="primary" label="Send" busy={send.isPending} disabled={!words.trim() || over > 0} onPress={() => send.mutate(words.trim())} /></View>
    </View>
  );
}

/** A first message still typed here once the member has a chat: another start came first, or the send was not confirmed. */
function Unsent({ member: m, workspaceId }: { member: Member; workspaceId: string }) {
  const key = `${workspaceId}\0${m.name}`;
  const [, setTyped] = useState("");
  const sending = useIsMutating({ mutationKey: ["capsule-write", key] });
  const words = drafts.get(key);
  if (!words?.trim() || sending) return null;
  return (
    <View style={{ gap: 8, padding: 12 }}>
      <T size="sm" tone="warning">{draftLine(m.name)}</T>
      <Input label={DRAFT_LABEL} multiline value={words} onChangeText={(text) => { drafts.set(key, text); setTyped(text); }} />
      <View style={{ flexDirection: "row" }}><Button kind="plain" label="Discard" onPress={() => { drafts.delete(key); setTyped(words); }} /></View>
    </View>
  );
}

function Details({ member: m, roster, onOpen }: { member: Member; roster: Roster; onOpen?: () => void }) {
  const split = hasSideBySide(useUi().compact);
  const rows: [string, string | null | false][] = [
    ["Context", m.contextUsed && m.status !== "inactive" ? `${tokens(m.contextUsed)}${m.contextMax ? ` of ${tokens(m.contextMax)}` : ""} tokens` : null],
    ["Learned", m.role === "seat" && !m.copy && `${m.knowledge} saved`],
    ["Role", m.newInstructions && "Its instructions changed. It gets them with its next message."],
    // Capsule shortens Copilot chats only.
    ["Compacted", m.lastCompaction ? compacted(m.lastCompaction) : providerOf(m.model) === "copilot" && "not yet"],
    ["Backup", m.role === "supervisor" && roster.backup && `The team's files were converted. To go back, see ${roster.backup}`],
  ];
  const extra = (
    <>
      {!split && writable(m) ? <WriteFirst member={m} workspaceId={roster.workspaceId} /> : null}
      {!split && m.agentId ? <Unsent member={m} workspaceId={roster.workspaceId} /> : null}
      {rows.map(([label, value]) => (value ? <Row key={label} label={label}>{value}</Row> : null))}
      {roster.boundaries.filter((b) => b.seats.includes(m.name)).map((b) => <BoundaryLine key={b.seats.join()} boundary={b} other={b.seats.find((s) => s !== m.name)!} members={roster.members} />)}
    </>
  );
  return <MemberCard member={m} roster={roster} extra={extra} onOpen={onOpen} />;
}

/** A count and its cases, without a judgement: two busy seats have more of everything, so the assignments stand next to it. */
function BoundaryLine({ boundary: { problems, assignments, unrecorded }, other, members }: { boundary: Boundary; other: string; members: Roster["members"] }) {
  const [open, setOpen] = useState(false);
  const label = `${problems.length} problem${problems.length === 1 ? "" : "s"} at the boundary with ${shownName(other, members)}, in ${assignments} assignment${assignments === 1 ? "" : "s"}${unrecorded ? ` (${unrecorded} began before this was recorded)` : ""}`;
  return (
    <View style={{ gap: 6 }}>
      <Link label={label} icon="ChevronRight" open={open} onPress={() => setOpen(!open)} />
      {open ? problems.map((p, i) => (
        <View key={i} style={{ paddingLeft: 19 }}>
          <T size="sm"><T size="sm" tone="muted">{`${p.assignment} `}</T><Tile name={p.seat} small inText />{`${shownName(p.seat, members)} needed `}<Tile name={p.other} small inText />{`${shownName(p.other, members)}'s part`}<T size="sm" tone="muted">{` · ${ago(p.at)}`}</T></T>
          {p.said.map((s, j) => <T key={j} size="sm" tone="muted"><Tile name={s.by} small inText />{`${shownName(s.by, members)}: `}<Rich text={s.line} /></T>)}
        </View>
      )) : null}
    </View>
  );
}

/** Only where compacting is offered: what it does is in a tooltip, on hover or a long press. */
function CompactNow({ member: m, workspaceId }: { member: Member; workspaceId: string }) {
  const { theme: { colors } } = useUi();
  const [tip, setTip] = useState(false);
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(compactMember);
  const compact = useMutation({
    mutationFn: () => run({ workspaceId, agentId: m.agentId! }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const about = m.model.startsWith("claude/")
    ? "Shrinks what this member has to reread. Claude Code also does this by itself when the chat grows large."
    : "Shrinks what this member has to reread. Team messages do this by themselves when it pays. A message you type in its chat does not.";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingRight: 10, paddingTop: 5 }}>
      <T size="sm" tone="warning">{`${tokens(m.contextUsed ?? 0)} context`}</T>
      <Pressable accessibilityRole="button" accessibilityLabel={`Compact ${m.name}`} accessibilityHint={about} disabled={compact.isPending} hitSlop={6} onPress={() => compact.mutate()}
        onHoverIn={() => setTip(true)} onHoverOut={() => setTip(false)} onLongPress={() => setTip(true)} onPressOut={() => setTip(false)} onFocus={() => setTip(true)} onBlur={() => setTip(false)}
        style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, opacity: compact.isPending ? 0.5 : 1 }}>
        <T size="sm" bold>Compact</T>
      </Pressable>
      {tip ? (
        <View pointerEvents="none" style={{ position: "absolute", top: 40, right: 10, width: 236, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.foregroundMuted, backgroundColor: colors.surface0 }}><T size="sm">{about}</T></View>
      ) : null}
    </View>
  );
}

/** What waits for the user and what they always allow, and what was approved without anybody looking. */
function Approvals({ roster: { workspaceId, standing, audit, members, deciding } }: { roster: Roster }) {
  const [open, setOpen] = useState(false);
  const toast = useToast();
  const queries = useQueryClient();
  const setFor = useRpc(setStanding);
  const takeBack = useMutation({
    mutationFn: (key: string) => setFor({ workspaceId, takeBack: key }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => readAgain(queries),
  });
  const { version: claudeCode } = useClaude(members.some((m) => providerOf(m.model) === "claude"));
  return (
    <View style={{ gap: 8 }}>
      <T bold>Approvals</T>
      <T size="sm" tone="muted">{approvalsText(members, claudeCode, deciding === "on")}</T>
      {standing.length ? (
        <View style={{ gap: 4 }}>
          <T size="sm" bold>You always allow</T>
          {standing.map((s) => (
            <View key={s.key} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ flex: 1 }}><T size="sm">{s.text}</T></View>
              <Button kind="plain" label="Take back" disabled={takeBack.isPending} onPress={() => takeBack.mutate(s.key)} />
            </View>
          ))}
        </View>
      ) : null}
      {audit.approved ? <Link icon="ChevronRight" label={`${audit.approved} approved automatically${audit.worth ? `, ${audit.worth} worth a look` : ""}`} open={open} onPress={() => setOpen(!open)} /> : null}
      {open ? (
        <View style={{ gap: 12, paddingLeft: 19 }}>
          {audit.worth ? null : <T size="sm" tone="muted">Nothing that you would want to know about.</T>}
          {audit.rows.map((r, i) => (
            <View key={i} style={{ gap: 2 }}>
              <T size="sm"><Tile name={r.member} small inText /><T size="sm" bold>{`${shownName(r.member, members)} `}</T>{r.title}<T size="sm" tone="muted">{` · ${ago(r.at)}`}</T></T>
              <T size="sm" tone="muted">{`It ${r.reason}.`}</T>
              <T size="sm" mono lines={3}>{r.what}</T>
            </View>
          ))}
          <T size="sm" tone="muted">{`${audit.worth > audit.rows.length ? `These are the latest ${audit.rows.length}. ` : ""}The whole record is in .team/run/permissions.jsonl`}</T>
        </View>
      ) : null}
    </View>
  );
}

function Finished({ roster, openAgent }: { roster: Roster; openAgent?: (id: string) => void }) {
  const color = useColor();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  return (
    <View style={{ gap: 10 }}>
      <Fold title={`${roster.finishedCount} finished`} open={open} onPress={() => setOpen(!open)} />
      {open ? roster.finished.map((a) => {
        const [state, ...note] = a.status.split(": ");
        const done = !state.startsWith("cancel");
        const tone = quiet(toneOf(assignmentState(a.status)));
        const who = finishedBy(a, roster.members), chat = openAgent ? a.clone?.chat : undefined;
        const spent = spentText(a.spent);
        const line = (
          <>
            <T lines={2}><T tone="muted">{`${work(a)} `}</T>{a.summary}</T>
            <View style={{ flexDirection: "row", gap: 6 }}>
              <View style={{ paddingTop: 2 }}><Icon name={done ? "Check" : "X"} size={13} color={color(tone)} /></View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T size="sm" tone="muted" lines={shown === a.id ? undefined : 1}><T size="sm" tone={tone}>{state}</T>{" "}{who ? <Tile name={a.clone?.of ?? a.seat} clone={!!a.clone} small inText /> : null}{[who, note.join(": ")].filter(Boolean).join(" · ")}</T>
                {spent ? <T size="sm">{a.spent?.reviews ? `${spent} with its reviews` : spent}</T> : null}
              </View>
            </View>
          </>
        );
        return (
          <View key={a.id} style={{ gap: 2, paddingLeft: 22 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={`${a.id}, done by ${who}`} aria-expanded={shown === a.id} onPress={() => setShown(shown === a.id ? null : a.id)} style={({ pressed }) => ({ gap: 2, opacity: pressed ? 0.6 : 1 })}>{line}</Pressable>
            {chat && shown === a.id ? <View style={{ flexDirection: "row" }}><Button kind="plain" icon="ExternalLink" label="Open chat" onPress={() => openAgent!(chat)} /></View> : null}
            <Questions assignment={a} members={roster.members} />
          </View>
        );
      }) : null}
      {open && roster.finishedCount > roster.finished.length ? <View style={{ paddingLeft: 22 }}><T size="sm" tone="muted">{`Older ones are in .team/board.md`}</T></View> : null}
    </View>
  );
}
