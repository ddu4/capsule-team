// The Tracking line of the Team view and the page it opens. To read only.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { readTracking, type Knows, type Roster, type Tracked } from "../shared/team";
import { toneOf } from "./states.ts";
import { ABOUT, countOf, emptyText, FEW, FILTERS, found, keyOf, TITLE, trackingCounts, trackingTitle, type Kind } from "./tracking.ts";
import { Button, errorText, Input, Link, T, useUi } from "./ui";

export function TrackingLine({ knows, open, onPress }: { knows: Knows | Tracked; open: boolean; onPress(): void }) {
  const { theme: { colors } } = useUi();
  return (
    <View style={{ gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={trackingTitle(knows)} aria-expanded={open} onPress={onPress}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: open ? colors.surface2 : "transparent", opacity: pressed ? 0.7 : 1 })}>
        <T bold>{trackingTitle(knows)}</T>
        <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
      </Pressable>
      <T size="sm" tone={knows.problem ? toneOf("waiting") : "muted"}>{trackingCounts(knows)}</T>
    </View>
  );
}

/** The page of a team. It is read when it is open, and again only when the Team view says that something changed. */
export function TrackingPage({ roster, onBack }: { roster: Roster; onBack(): void }) {
  const { workspaceId, tracking } = roster;
  const read = useRpc(readTracking);
  const all = useQuery({ queryKey: ["capsule-tracking", workspaceId, tracking?.version], enabled: !!tracking, queryFn: () => read({ workspaceId }), placeholderData: (last) => last, gcTime: 60_000 });
  const knows = tracking ? all.data?.knows : roster.knows;
  if (knows) return <List knows={knows} onBack={onBack} />;
  return (
    <View style={{ gap: 14 }}>
      <View style={{ flexDirection: "row", marginLeft: -8 }}><Button kind="plain" icon="ArrowLeft" label="Back" onPress={onBack} /></View>
      {all.error ? <T tone="danger">{errorText(all.error)}</T> : <View style={{ height: 240 }}><Loading /></View>}
    </View>
  );
}

function List({ knows, onBack }: { knows: Knows; onBack(): void }) {
  const { theme: { colors } } = useUi();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Kind | "all">("all");
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) => setUnfolded((all) => { const next = new Set(all); if (!next.delete(key)) next.add(key); return next; });
  // Chips count a part, which is unknown when the saved knowledge could not be read.
  const chips = !knows.problem;
  const shown = chips ? filter : "all";
  const { groups, count, of } = found(knows, shown, search);
  const empty = emptyText(knows, shown, search);
  return (
    <View style={{ gap: 14 }}>
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", marginLeft: -8 }}><Button kind="plain" icon="ArrowLeft" label="Back" onPress={onBack} /></View>
        <T size="lg" bold>{TITLE}</T>
        <T size="sm" tone="muted">{ABOUT}</T>
      </View>
      {knows.problem ? <T tone={toneOf("waiting")}>{knows.problem}</T> : null}
      <Input accessibilityLabel="Search" placeholder="Search" value={search} onChangeText={setSearch} />
      {chips ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {FILTERS.map(([kind, name]) => {
            const on = kind === filter, label = kind === "all" ? name : `${name} ${countOf(knows, kind)}`;
            return (
              <Pressable key={kind} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} onPress={() => setFilter(kind)}
                style={({ pressed }) => ({ borderWidth: 1, borderColor: on ? colors.foreground : colors.border, backgroundColor: on ? colors.surface2 : "transparent", borderRadius: 99, paddingHorizontal: 10, paddingVertical: 3, opacity: pressed ? 0.6 : 1 })}>
                <T size="sm" bold={on}>{label}</T>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {search.trim() && count ? <T size="sm" tone="muted">{`${count} of ${of} match “${search.trim()}”`}</T> : null}
      {empty ? <T tone="muted">{empty}</T> : null}
      {groups.map((group) => {
        const all = !!search.trim() || unfolded.has(group.title);
        const list = all ? group.entries : group.entries.slice(0, FEW(group.kind));
        const rest = group.entries.length - list.length;
        return (
          <View key={group.title} style={{ gap: 6 }}>
            <T size="sm" tone="muted">{`${group.title} · ${group.entries.length}`}</T>
            {list.map((e, i) => {
              const key = keyOf(group, e);
              return unfolded.has(key) ? (
                <View key={`${i}${key}`} style={{ backgroundColor: colors.surface2, borderRadius: 8, padding: 10, gap: 6 }}>
                  <T selectable>{e.text}</T>
                  {e.source ? <T size="sm" tone="muted" selectable>{e.source}</T> : null}
                  <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label="Close" open onPress={() => toggle(key)} /></View>
                </View>
              ) : (
                <Pressable key={`${i}${key}`} accessibilityRole="button" accessibilityLabel={e.text} aria-expanded={false} onPress={() => toggle(key)} style={({ pressed }) => ({ paddingVertical: 3, opacity: pressed ? 0.6 : 1 })}>
                  <T lines={1}>{e.text}</T>
                </Pressable>
              );
            })}
            {rest > 0 ? <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label={`${rest} more`} open={false} onPress={() => toggle(group.title)} /></View>
              : !search.trim() && unfolded.has(group.title) && group.entries.length > FEW(group.kind) ? <View style={{ flexDirection: "row" }}><Link icon="ChevronRight" label="Show fewer" open onPress={() => toggle(group.title)} /></View> : null}
          </View>
        );
      })}
    </View>
  );
}
