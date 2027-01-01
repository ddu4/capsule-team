import { useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { listTeams, readRoster, SCREEN } from "../shared/team";
import { useAsked } from "./asked";
import { readAgain, rosterEvery } from "./status.ts";
import { toneOf } from "./states";
import { CreateTeam } from "./create";
import { hasSideBySide, RosterView } from "./roster";
import { TrackingPage } from "./tracking-page";
import { EventsScreen } from "./events-page";
import { MetricsScreen } from "./metrics-page";
import { TeamSettings } from "./settings";
import { SkillsView } from "./skills-view";
import { Button, Card, errorText, Picker, T, UiContext } from "./ui";

const NEW = "new";
const useTeams = (hostId: string, every: number) => {
  const list = useRpc(listTeams);
  return useAsked({ queryKey: ["capsule-teams", hostId], queryFn: () => list({}), every });
};

/** Create and roster are one screen: a workspace with a team shows the roster, one without shows the form. */
export function TeamScreen({ theme, layout, host, params, navigation }: PluginScreenProps) {
  const teams = useTeams(host.id, 5_000);
  const queries = useQueryClient();
  const all = teams.data?.teams ?? [];
  // Switching teams stays inside the screen: opening it again with other params would stack a second copy.
  const [choice, setChoice] = useState<string | null>(null);
  useEffect(() => setChoice(params.workspaceId ?? null), [params.workspaceId]);
  const workspaceId = choice === NEW ? null : choice ?? all[0]?.workspaceId ?? null;
  const read = useRpc(readRoster);
  const needsUser = all.find((t) => t.workspaceId === workspaceId)?.needsUser;
  const roster = useAsked({ queryKey: ["capsule-roster", host.id, workspaceId], enabled: !!workspaceId, queryFn: () => read({ workspaceId: workspaceId! }), every: (data) => rosterEvery(data?.roster, needsUser) });
  // The list of teams is small and counts what waits for the user: when that changes, the roster is read at once, also while the team rests.
  const counted = useRef(needsUser);
  const { refetch: readNow } = roster;
  useEffect(() => {
    if (counted.current !== undefined && needsUser !== counted.current) void readNow();
    counted.current = needsUser;
  }, [needsUser, readNow]);
  const team = workspaceId ? roster.data?.roster : null, problem = workspaceId ? roster.data?.problem : null;
  const padding = layout.compact ? 16 : 24;
  const loading = workspaceId ? roster.isPending : teams.isPending;
  const failed = roster.error ?? teams.error;
  // A later call that fails leaves what is there, with the error above it: the page is not mounted anew.
  const stale = workspaceId ? roster.data : teams.data;
  // The skills, the settings, the Tracking or the Metrics page of one team, in place of its page. Another team starts on its page.
  const [sub, setSub] = useState<{ view: "skills" | "settings" | "tracking" | "metrics" | "events"; of: string; budgetFirst?: boolean } | null>(null);
  useEffect(() => setSub(null), [workspaceId]);
  const chosen = team && sub?.of === team.workspaceId ? sub.view : null;
  // With room for it, Tracking, Metrics and Events stand beside the list instead.
  const beside = (chosen === "tracking" || chosen === "metrics" || chosen === "events") && hasSideBySide(layout.compact) ? chosen : null;
  const view = beside ? null : chosen;
  // Back from a page that stood in place of the team's: what was changed there shows at once.
  const was = useRef(view);
  useEffect(() => {
    if (was.current && !view) void readNow();
    was.current = view;
  }, [view, readNow]);
  const split = !!team && !layout.compact && !view;
  const notice = <>
    {teams.data?.blocked ? <T size="sm" tone="danger">{teams.data.blocked}</T> : null}
    {failed && stale && !teams.data?.waiting ? <T size="sm" tone="danger">{`Not renewed: ${errorText(failed)}`}</T> : null}
  </>;
  const noticed = !!teams.data?.blocked || !!(failed && stale);
  const waiting = teams.data?.waiting;
  const body = waiting ? <Card tone="danger"><T bold>Capsule Team is waiting</T><T selectable>{waiting}</T></Card>
    : failed && !stale ? <T tone="danger">{errorText(failed)}</T> : loading ? <View style={{ height: 240 }}><Loading /></View>
    : team && view === "skills" ? <SkillsView key={team.workspaceId} workspaceId={team.workspaceId} needsUser={team.requests.length + (team.skips?.length ?? 0) + (team.asks?.length ?? 0) + (team.staffCard ? 1 : 0) + (team.interrupted ? 1 : 0) + (team.question ? 1 : 0) + (team.deciding === "ask" ? 1 : 0) + (team.budget?.card ? 1 : 0) + team.members.filter((m) => m.permissions?.ask && m.status !== "inactive").length} onBack={() => setSub(null)} />
    : team && view === "settings" ? <TeamSettings key={team.workspaceId} workspaceId={team.workspaceId} deciding={team.deciding} budgetFirst={sub?.budgetFirst} />
    : team && view === "tracking" && (team.tracking || team.knows) ? <TrackingPage key={team.workspaceId} roster={team} onBack={() => setSub(null)} />
    : team && view === "events" ? <EventsScreen key={team.workspaceId} roster={team} onBack={() => setSub(null)} />
    : team && view === "metrics" && team.metrics ? <MetricsScreen key={team.workspaceId} roster={team} onBack={() => setSub(null)} />
    : team ? <RosterView key={team.workspaceId} roster={team} onSkills={() => setSub({ view: "skills", of: team.workspaceId })} beside={beside} onPage={(page) => setSub(page ? { view: page, of: team.workspaceId } : null)} onSettings={() => setSub({ view: "settings", of: team.workspaceId, budgetFirst: true })} openAgent={navigation && ((agentId) => navigation.openAgent({ agentId }))} />
      : problem ? <Card tone="danger"><T bold>{`${problem.name} is not available`}</T><T selectable>{problem.text}</T></Card>
      : <CreateTeam workspaceId={workspaceId} onWorkspace={setChoice} onCreated={(id) => { void readAgain(queries); setChoice(id); }} />;
  return (
    <UiContext.Provider value={{ theme, compact: layout.compact }}>
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        {all.length ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, paddingHorizontal: padding, paddingVertical: 12, borderBottomWidth: 1, borderColor: theme.colors.border }}>
            {view === "settings" ? <Button kind="plain" label={`Back to ${team!.name}`} icon="ArrowLeft" onPress={() => setSub(null)} />
            : workspaceId && all.some((t) => t.workspaceId === workspaceId) ? (
              <>
                <View style={{ flexGrow: 1, flexBasis: 160, maxWidth: 320 }}>
                  <Picker title="Choose a team" value={workspaceId} options={all.map((t) => ({ id: t.workspaceId, label: t.name, detail: t.problem ? "Not available" : `${t.seats} member${t.seats === 1 ? "" : "s"}`, mark: t.needsUser ? `${t.needsUser} need${t.needsUser === 1 ? "s" : ""} you` : undefined }))} onChange={setChoice} />
                </View>
                {team ? <Button label="Team settings" icon="Settings" onPress={() => setSub({ view: "settings", of: team.workspaceId })} /> : null}
                <Button label="New team" icon="Plus" onPress={() => setChoice(NEW)} />
              </>
            ) : <Button kind="plain" label={`Back to ${all[0].name}`} icon="ArrowLeft" onPress={() => setChoice(all[0].workspaceId)} />}
          </View>
        ) : null}
        {split && !waiting ? <View style={{ flex: 1, minHeight: 0 }}>{noticed ? <View style={{ paddingHorizontal: padding, paddingTop: 8 }}>{notice}</View> : null}{body}</View> : <ScrollView key={view ?? "page"} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding, width: "100%", maxWidth: 820, alignSelf: "center" }}>{notice}{body}</ScrollView>}
      </View>
    </UiContext.Provider>
  );
}

export function TeamSidebarItem({ theme, layout, host, currentScreen, openScreen }: PluginSidebarItemProps) {
  const waiting = (useTeams(host.id, 5_000).data?.teams ?? []).reduce((n, t) => n + t.needsUser, 0);
  return (
    <SidebarRow icon="UsersRound" active={currentScreen?.screenId === SCREEN} onPress={() => openScreen({ screenId: SCREEN })}
      trailing={waiting ? <UiContext.Provider value={{ theme, compact: layout.compact }}><T size="sm" tone={toneOf("needs")}>{waiting}</T></UiContext.Provider> : undefined} />
  );
}
