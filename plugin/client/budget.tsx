// The budget on the screens. The words come from server/budget-view.ts.
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pressable, View } from "react-native";

import { changeBudget, type RosterBudget, type SettingsBudget } from "../shared/team";
import type { BudgetFields as Fields } from "./members.ts";
import { toneOf } from "./states.ts";
import { Button, Card, errorText, Input, T, useUi } from "./ui";

export function BudgetBar({ bar, onPress }: { bar: NonNullable<RosterBudget["bar"]>; onPress(): void }) {
  const { theme: { colors } } = useUi();
  const color = bar.share >= 1 ? colors.statusDanger : bar.share >= 0.8 ? colors.statusWarning : colors.accent;
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={`Budget: ${bar.text}`} hitSlop={8} onPress={onPress} style={{ gap: 4 }}>
      <T size="sm" tone="muted">{bar.text}</T>
      <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.surface2, overflow: "hidden" }}>
        <View style={{ height: 4, width: `${Math.min(1, bar.share) * 100}%`, backgroundColor: color }} />
      </View>
    </Pressable>
  );
}

function useBudget(workspaceId: string) {
  const toast = useToast();
  const queries = useQueryClient();
  const run = useRpc(changeBudget);
  return useMutation({
    mutationFn: (what: { action: "another" | "leave" | "goOn" | "stop" | "countFromNow"; unit?: "hours" | "aiu" | "usd" }) => run({ workspaceId, ...what }),
    onError: (e) => toast.error(errorText(e)),
    onSettled: () => Promise.all([queries.invalidateQueries({ queryKey: ["capsule-roster"] }), queries.invalidateQueries({ queryKey: ["capsule-settings"] })]),
  });
}

/** `quiet`: a stop the user chose, which asks nothing of him. */
export function BudgetCard({ workspaceId, card, quiet, onChange }: { workspaceId: string; card: NonNullable<RosterBudget["card"]>; quiet?: boolean; onChange(): void }) {
  const act = useBudget(workspaceId);
  return (
    <Card tone={quiet ? undefined : toneOf("needs")}>
      <View style={{ gap: 4 }}>
        <T bold>{card.title}</T>
        {card.lines.map((l) => <T key={l} size="sm" tone="muted">{l}</T>)}
      </View>
      {[["Waiting", card.waiting], ["Reports not read yet", card.reports ?? []]].map(([heading, lines]) => (lines!.length ? (
        <View key={heading as string} style={{ gap: 2 }}>
          <T size="sm" bold>{heading as string}</T>
          {(lines as string[]).map((w) => <T key={w} size="sm" lines={1}>{w}</T>)}
        </View>
      ) : null))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {card.buttons.map(({ label, action, unit }, i) => (
          <Button key={label} kind={i ? (i === 1 ? "secondary" : "plain") : quiet ? "secondary" : "primary"} label={label} disabled={act.isPending}
            busy={act.isPending && act.variables?.action === action} onPress={() => (action === "change" ? onChange() : act.mutate({ action, unit }))} />
        ))}
      </View>
    </Card>
  );
}

export function BudgetSettings({ workspaceId, saved, fields, onFields }: { workspaceId: string; saved: SettingsBudget; fields: Fields; onFields(fields: Fields): void }) {
  const act = useBudget(workspaceId);
  const set = !!(fields.hours.trim() || fields.aiu.trim() || fields.usd.trim());
  // A limit that is set stays visible, so that it can be removed.
  const units = ([["Hours", "hours"], ["AIU", "aiu"], ["Dollars (estimate)", "usd"]] as const).filter(([, u]) => u === "hours" || !saved.unused?.includes(u) || !!fields[u].trim() || saved[u] !== undefined);
  const aiu = units.some(([, u]) => u === "aiu"), usd = units.some(([, u]) => u === "usd");
  return (
    <View style={{ gap: 8 }}>
      <View style={{ gap: 2 }}>
        <T size="lg" bold>Budget</T>
        <T size="sm" tone="muted">{`${aiu ? "Hours and AIU stop the team." : "Hours stop the team."}${usd ? " Dollars only warn and ask." : ""}${aiu ? " AIU are Copilot's units of use." : ""}`}</T>
      </View>
      {saved.unreadable ? <T size="sm" tone="warning">{saved.unreadable}</T> : null}
      <View style={{ flexDirection: "row", gap: 8 }}>
        {units.map(([label, unit]) => (
          <View key={unit} style={{ flex: 1, minWidth: 0 }}><Input label={label} value={fields[unit]} placeholder="none" keyboardType="numeric" onChangeText={(text) => onFields({ ...fields, [unit]: text })} /></View>
        ))}
      </View>
      {(["aiu", "usd"] as const).map((u) => (fields[u].trim() && saved.notes[u] ? <T key={u} size="sm" tone="warning">{saved.notes[u]}</T> : null))}
      {set && saved.since ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <T size="sm" tone="muted">{saved.since}</T>
          <Button label="Count from now" busy={act.isPending} onPress={() => act.mutate({ action: "countFromNow" })} />
        </View>
      ) : null}
      {set ? <View style={{ marginHorizontal: -16 }}><SettingsSwitch label="Start again every week" hint={fields.weekly ? saved.next : undefined} testID="capsule-budget-weekly" value={fields.weekly} onValueChange={(weekly) => onFields({ ...fields, weekly })} /></View> : null}
    </View>
  );
}
