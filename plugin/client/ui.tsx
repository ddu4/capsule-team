// The few controls both screens share, drawn from theme colors only.
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { createContext, Fragment, useContext, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, type TextInputProps } from "react-native";

import { infoBlue, toneOf, type Tone } from "./states.ts";
import type { pressGate } from "./status.ts";

export function ago(at: string) {
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} d ago`;
}

type Ui = { theme: PluginTheme; compact: boolean };
export const UiContext = createContext<Ui | null>(null);
export const useUi = () => useContext(UiContext)!;
/** Set around the cards: buttons there do not take two presses in quick succession. */
export const Presses = createContext<ReturnType<typeof pressGate> | null>(null);

export const useColor = () => {
  const c = useUi().theme.colors;
  /** `on`: the background, if it is not that of the screen. */
  return (tone: Tone, on: string = c.surface0) => ({ default: c.foreground, muted: c.foregroundMuted, warning: c.statusWarning, danger: c.statusDanger, success: c.statusSuccess, info: infoBlue(on, c.foreground) })[tone];
};

type Size = "sm" | "base" | "content" | "lg" | "xl";
export function T({ children, tone = "default", size = "base", bold, lines, mono, selectable, on }: { children: ReactNode; tone?: Tone; on?: string; size?: Size; bold?: boolean; lines?: number; mono?: boolean; selectable?: boolean }) {
  const { theme } = useUi();
  const fontSize = theme.fontSize?.[size] ?? { sm: 12, base: 14, content: 15, lg: 16, xl: 20 }[size];
  return <Text selectable={selectable} numberOfLines={lines} style={{ color: useColor()(tone, on), fontSize, lineHeight: Math.round(fontSize * 1.45), fontWeight: bold ? "600" : "400", ...(mono ? { fontFamily: "monospace" } : {}) }}>{children}</Text>;
}

/** A text with its `code` in a code face. Nothing else is interpreted, so nothing in it can disappear. */
export function Rich({ text }: { text: string }) {
  const { theme } = useUi();
  return text.split(/`([^`\n]+)`/).map((piece, i) => (i % 2 ? <Text key={i} style={{ fontFamily: "monospace", fontSize: theme.fontSize?.code ?? 12, backgroundColor: theme.colors.surface2 }}>{piece}</Text> : piece));
}

/** A small text button: a fold, or a link. */
export function Link({ label, icon, open, onPress }: { label: string; icon: string; open?: boolean; onPress(): void }) {
  const { theme } = useUi();
  const { colors } = theme;
  return (
    <Pressable accessibilityRole={open === undefined ? "link" : "button"} accessibilityLabel={label} aria-expanded={open} hitSlop={10} onPress={onPress} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 22, opacity: pressed ? 0.6 : 1 })}>
      <View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}><Icon name={icon} size={14} color={colors.foregroundMuted} /></View>
      <Text style={{ flexShrink: 1, color: open === undefined ? colors.foreground : colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, textDecorationLine: open === undefined ? "underline" : "none" }}>{label}</Text>
    </Pressable>
  );
}

/** A heading that opens and closes what is under it. */
export function Fold({ title, open, onPress }: { title: string; open: boolean; onPress(): void }) {
  const { theme: { colors } } = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} aria-expanded={open} hitSlop={8} onPress={onPress} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}><Icon name="ChevronRight" size={16} color={colors.foregroundMuted} /></View>
      <T bold>{title}</T>
    </Pressable>
  );
}

export function Button({ label, onPress, kind = "secondary", icon, disabled, busy }: { label: string; onPress(): void; kind?: "primary" | "secondary" | "plain"; icon?: string; disabled?: boolean; busy?: boolean }) {
  const { theme: { colors, fontSize } } = useUi();
  const color = kind === "primary" ? colors.accentForeground : colors.foreground;
  const gate = useContext(Presses);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !!disabled || !!busy }} disabled={disabled || busy} onPress={gate ? () => gate.press(onPress) : onPress}
      style={({ pressed }) => ({ minHeight: 36, paddingVertical: 7, paddingHorizontal: kind === "plain" ? 8 : 14, borderRadius: 8, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
        backgroundColor: kind === "primary" ? colors.accent : kind === "secondary" ? colors.surface2 : "transparent", opacity: disabled ? 0.45 : pressed ? 0.75 : 1 })}>
      {busy ? <ActivityIndicator size="small" color={color} /> : icon ? <Icon name={icon} size={16} color={color} /> : null}
      <Text style={{ flexShrink: 1, color, fontSize: fontSize?.base ?? 14, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

export function IconButton({ icon, label, onPress }: { icon: string; label: string; onPress(): void }) {
  const { theme: { colors } } = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => ({ width: 36, height: 36, borderRadius: 8, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}>
      <Icon name={icon} size={16} color={colors.foregroundMuted} />
    </Pressable>
  );
}

export function Section({ title, icon, note, trailing, children }: { title: string; /** Marks what needs the user. */ icon?: string; note?: string; trailing?: ReactNode; children: ReactNode }) {
  const needs = useColor()(toneOf("needs"));
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        {icon ? <Icon name={icon} size={18} color={needs} /> : null}
        <View style={{ flex: 1, gap: 2 }}>
          <T size="lg" bold tone={icon ? toneOf("needs") : "default"}>{title}</T>
          {note ? <T size="sm" tone="muted">{note}</T> : null}
        </View>
        {trailing}
      </View>
      {children}
    </View>
  );
}

export function Card({ children, tone, selected }: { children: ReactNode; tone?: Tone; selected?: boolean }) {
  const { theme: { colors } } = useUi();
  const color = useColor();
  return <View style={{ backgroundColor: colors.surface1, borderColor: selected ? colors.accent : tone ? color(tone) : colors.border, borderWidth: 1, borderRadius: 10, padding: 14, gap: 10 }}>{children}</View>;
}

export function Badge({ label, tone = "muted" }: { label: string; tone?: Tone }) {
  const color = useColor()(tone);
  return <View style={{ borderColor: color, borderWidth: 1, borderRadius: 6, paddingHorizontal: 6 }}><T size="sm" tone={tone}>{label}</T></View>;
}

/** `code`: a whole file, in a code face and as tall as its text within limits. */
export function Input({ label, hint, code, ...props }: TextInputProps & { label?: string; hint?: string; code?: boolean }) {
  const { theme: { colors, fontSize } } = useUi();
  const size = code ? fontSize?.code ?? 12 : fontSize?.base ?? 14;
  return (
    <View style={{ gap: 4 }}>
      {label ? <T size="sm" tone="muted">{label}</T> : null}
      <TextInput accessibilityLabel={label} placeholderTextColor={colors.foregroundMuted} autoCapitalize="none" autoCorrect={false} {...props}
        style={{ color: colors.foreground, backgroundColor: colors.surface2, borderColor: colors.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: size, lineHeight: Math.round(size * 1.4),
          ...(props.multiline ? { minHeight: 88, textAlignVertical: "top" } : {}),
          ...(code ? { fontFamily: "monospace", height: Math.round(size * 1.4) * Math.min(24, Math.max(10, (props.value ?? "").split("\n").length + 2)) } : {}) }} />
      {hint ? <T size="sm" tone="muted">{hint}</T> : null}
    </View>
  );
}

export type Option = { id: string; label: string; detail?: string; /** The detail is never cut. */ wrap?: boolean; mark?: string; /** A heading over options that share it. */ group?: string };
/** Sentences under a control or a card; `warn` marks one the user should not miss. */
export function Lines({ lines }: { lines: readonly { text: string; warn?: boolean }[] }) {
  return <>{lines.map((l) => <T key={l.text} size="sm" tone={l.warn ? "warning" : "muted"}>{l.text}</T>)}</>;
}
/** `more`: offered too, folded under the others. */
export function Picker({ label, title, value, options, more, onChange, placeholder = "Choose" }: { label?: string; placeholder?: string; title: string; value: string | null; options: readonly Option[]; more?: readonly Option[]; onChange(id: string): void }) {
  const ui = useUi();
  const { colors } = ui.theme;
  const [open, setOpen] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const current = [...options, ...(more ?? [])].find((o) => o.id === value);
  return (
    <View style={{ gap: 4 }}>
      {label ? <T size="sm" tone="muted">{label}</T> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={`${title}: ${current?.label ?? "not set"}`} onPress={() => setOpen(true)}
        style={({ pressed }) => ({ minHeight: 38, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: colors.surface2, borderColor: colors.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, opacity: pressed ? 0.75 : 1 })}>
        <View style={{ flex: 1 }}><T lines={1} tone={current ? "default" : "muted"}>{current?.label ?? value ?? placeholder}</T></View>
        {current?.group || current?.mark ? <T size="sm" tone="muted">{[current.group?.split(" · ")[0], current.mark].filter(Boolean).join(" · ")}</T> : null}
        <Icon name="ChevronsUpDown" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Modal title={title} open={open} onOpenChange={setOpen}>
        <Modal.Content contentContainerStyle={{ padding: 8, gap: 0 }}>
          {/* A compact sheet renders outside this tree, so the context has to be given again. */}
          <UiContext.Provider value={ui}>
            {[...options, ...(unfolded ? more ?? [] : [])].map((o, i, all) => (
              <Fragment key={o.id}>
              {o.group && o.group !== all[i - 1]?.group ? <View style={{ paddingHorizontal: 10, paddingTop: 10, paddingBottom: 2 }}><T size="sm" bold tone="muted">{o.group}</T></View> : null}
              <Pressable accessibilityRole="button" accessibilityLabel={o.group ? `${o.label}, ${o.group}` : o.label} accessibilityState={{ selected: o.id === value }} onPress={() => { onChange(o.id); setOpen(false); }}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 8, backgroundColor: o.id === value || pressed ? colors.surface2 : "transparent" })}>
                <View style={{ flex: 1 }}>
                  <T lines={1}>{o.label}</T>
                  {o.detail ? <T size="sm" tone="muted" lines={o.wrap ? undefined : 1}>{o.detail}</T> : null}
                </View>
                {o.mark ? <T size="sm" tone="muted">{o.mark}</T> : null}
              </Pressable>
              </Fragment>
            ))}
            {more?.length ? <View style={{ padding: 10 }}><Link icon="ChevronRight" open={unfolded} label={`${more.length} more`} onPress={() => setUnfolded(!unfolded)} /></View> : null}
          </UiContext.Provider>
        </Modal.Content>
      </Modal>
    </View>
  );
}

export { errorText } from "./errors.ts";
