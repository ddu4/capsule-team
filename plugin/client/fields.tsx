// The controls that creating a team, a member's card and the team settings share.
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { ABOUT_MAX } from "../shared/team";
import { split, splitFolders, type Fields } from "./members.ts";
import { useClaude } from "./models";
import { modelLines, providerOf } from "./providers.ts";
import { Card, IconButton, Input, Lines, Link, Picker, T, useUi, type Option } from "./ui";

/** Allowed models first, the rest folded. */
export function ModelPicker({ label = "Model", title, value, options, allowed, onChange, skills = 0 }: { label?: string; title: string; value: string; options: readonly Option[]; allowed: readonly string[]; onChange(id: string): void; /** How many team skills the member has. */ skills?: number }) {
  const { first, rest } = split(options, allowed);
  const { version } = useClaude(providerOf(value) === "claude");
  return (
    <View style={{ gap: 4 }}>
      <Picker label={label} title={title} value={value} options={first.length ? first : rest} more={first.length ? rest : undefined} onChange={onChange} />
      <Lines lines={modelLines(value, { version, skills })} />
    </View>
  );
}

export function MemberFields({ name, value: v, models, allowed, skills, subjectOnly, onChange, permissions }: { name: string; value: Fields; models: readonly Option[]; allowed: readonly string[]; skills: readonly string[]; /** For a member that owns no folders. */ subjectOnly?: boolean; onChange(patch: Partial<Fields>): void; /** The Permissions field, under the model. */ permissions?: ReactNode }) {
  const { theme: { colors } } = useUi();
  const [chosen, setTab] = useState<"folders" | "subject">(splitFolders(v.folders).length || !v.subject ? "folders" : "subject");
  const tab = subjectOnly ? "subject" : chosen;
  const add = skills.filter((s) => !v.skills.includes(s));
  return (
    <View style={{ gap: 10 }}>
      <Input label="What it is for" value={v.about} maxLength={ABOUT_MAX} autoCapitalize="sentences" onChangeText={(about) => onChange({ about })} hint="The other members read this line." />
      <View style={{ gap: 4 }}>
        <T size="sm" tone="muted">Answers for</T>
        {subjectOnly ? null : <View accessibilityRole="tablist" style={{ flexDirection: "row", alignSelf: "flex-start", padding: 2, gap: 2, borderRadius: 8, backgroundColor: colors.surface2 }}>
          {([["folders", "Folders"], ["subject", "System or subject"]] as const).map(([id, label]) => (
            <Pressable key={id} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected: tab === id }} aria-selected={tab === id} onPress={() => setTab(id)}
              style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: tab === id ? colors.border : "transparent", backgroundColor: tab === id ? colors.surface0 : "transparent" }}>
              <T size="sm" tone={tab === id ? "default" : "muted"}>{label}</T>
            </Pressable>
          ))}
        </View>}
        {tab === "folders"
          ? <Input accessibilityLabel="Folders" value={v.folders} onChangeText={(folders) => onChange({ folders })} placeholder="src/api, docs" />
          : <Input accessibilityLabel="System or subject" value={v.subject} maxLength={ABOUT_MAX} onChangeText={(subject) => onChange({ subject })} placeholder="For example: essay feedback" />}
      </View>
      <ModelPicker title={`Model for ${name || "this member"}`} value={v.model} options={models} allowed={allowed} skills={v.skills.length} onChange={(model) => onChange({ model })} />
      {permissions}
      <View style={{ gap: 4 }}>
        <T size="sm" tone="muted">Skills</T>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          {v.skills.map((s) => (
            <View key={s} style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingLeft: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
              <T size="sm">{s}</T>
              <IconButton icon="X" label={`Remove the skill ${s}`} onPress={() => onChange({ skills: v.skills.filter((x) => x !== s) })} />
            </View>
          ))}
          {add.length ? <View style={{ minWidth: 150 }}><Picker title="Add skill" placeholder="+ Add skill" value={null} options={add.map((s) => ({ id: s, label: s }))} onChange={(s) => onChange({ skills: [...v.skills, s] })} /></View>
            : v.skills.length ? null : <T size="sm" tone="muted">none</T>}
        </View>
      </View>
    </View>
  );
}

export function Limits({ members, models, options, onMembers, onModels, copies, onCopies, untitled }: { members: number; models: readonly string[]; options: readonly Option[]; onMembers(n: number): void; onModels(ids: string[]): void; /** Not asked when a team is created. */ copies?: number; onCopies?(n: number): void; /** Under a fold that already says "Limits". */ untitled?: boolean }) {
  const { theme: { colors } } = useUi();
  // What was offered at first stays in place when it is unchecked.
  const [shown] = useState(() => split(options, [...models, ...options.filter((o) => o.mark?.includes("×")).map((o) => o.id)]).first.map((o) => o.id));
  const [more, setMore] = useState(false);
  const { first, rest } = split(options, [...shown, ...models]);
  const gone = models.filter((m) => !options.some((o) => o.id === m)).map((m) => ({ id: m, label: m }));
  const step = (label: string, icon: string, to: number, off: boolean, change = onMembers) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: off }} disabled={off} onPress={() => change(to)}
      style={({ pressed }) => ({ width: 36, height: 36, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2, opacity: off ? 0.45 : pressed ? 0.7 : 1 })}>
      <Icon name={icon} size={16} color={colors.foreground} />
    </Pressable>
  );
  const row = (o: Option, i: number, all: readonly Option[]) => {
    const on = models.includes(o.id);
    return (
      <Fragment key={o.id}>
      {o.group && o.group !== all[i - 1]?.group ? <T size="sm" bold tone="muted">{o.group}</T> : null}
      <Pressable accessibilityRole="checkbox" accessibilityLabel={o.group ? `${o.label}, ${o.group}` : o.label} accessibilityState={{ checked: on }} aria-checked={on}
        onPress={() => onModels(on ? models.filter((m) => m !== o.id) : [...models, o.id])} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 28, opacity: pressed ? 0.6 : 1 })}>
        <View style={{ width: 16, height: 16, borderRadius: 4, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.accent : "transparent", alignItems: "center", justifyContent: "center" }}>
          {on ? <Icon name="Check" size={12} color={colors.accentForeground} /> : null}
        </View>
        <View style={{ flex: 1 }}><T lines={1}>{o.label}</T></View>
        {o.mark ? <T size="sm" tone="muted">{o.mark}</T> : null}
      </Pressable>
      </Fragment>
    );
  };
  return (
    <View style={{ gap: 14 }}>
      {untitled ? null : <T size="lg" bold>Limits</T>}
      <View style={{ gap: 4 }}>
        <T size="sm" tone="muted">Members, at most</T>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {step("Fewer members", "Minus", members - 1, members <= 0)}
          <View style={{ minWidth: 24, alignItems: "center" }}><T bold>{String(members)}</T></View>
          {step("More members", "Plus", members + 1, members >= 40)}
          <T size="sm" tone="muted">besides the supervisor</T>
        </View>
      </View>
      {copies !== undefined && onCopies ? (
        <View style={{ gap: 4 }}>
          <T size="sm" tone="muted">Clones at a time, at most</T>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            {step("Fewer clones", "Minus", copies - 1, copies <= 0, onCopies)}
            <View style={{ minWidth: 24, alignItems: "center" }}><T bold>{String(copies)}</T></View>
            {step("More clones", "Plus", copies + 1, copies >= 10, onCopies)}
            <T size="sm" tone="muted">each for one assignment</T>
          </View>
        </View>
      ) : null}
      <View style={{ gap: 4 }}>
        <T size="sm" tone="muted">Models the supervisor may give members</T>
        <Card>
          {[...first, ...gone, ...(more ? rest : [])].map(row)}
          {rest.length ? <Link icon="ChevronRight" open={more} label={`${rest.length} more models`} onPress={() => setMore(!more)} /> : null}
        </Card>
      </View>
    </View>
  );
}
