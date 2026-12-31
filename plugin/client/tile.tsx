// How a member shows: the small tile beside its name, and its part of a bar.
import { createContext, useContext, useState } from "react";
import { Text, View } from "react-native";
import { paletteFor, whoOf, type Team } from "./colors.ts";
import { useUi } from "./ui";

export const TeamColors = createContext<Team>({ members: [] });

export function useWho() {
  const team = useContext(TeamColors), { theme } = useUi(), palette = paletteFor(theme.colors.surface0);
  return (name: string) => {
    const who = whoOf(name, team), [color, on] = palette[who.color];
    return { ...who, fill: color, on };
  };
}

// Inside a line of text a box must be "inline-flex" on the web; native lays a box in text out inline by itself.
const inline = "document" in globalThis ? ({ display: "inline-flex", verticalAlign: "middle" } as object) : undefined;

/** Filled for a member, an outline for a clone. `clone`: for one that is told by its member's name. `inText`: inside a line of text. */
export function Tile({ name, clone, small, inText }: { name: string; clone?: boolean; small?: boolean; inText?: boolean }) {
  const { theme: { colors } } = useUi(), found = useWho()(name), size = small ? 14 : 18, two = found.letters.length > 1;
  const who = { ...found, clone: found.clone || !!clone };
  return (
    <View accessibilityElementsHidden importantForAccessibility="no" style={[{ width: size, height: size, borderRadius: small ? 3 : 4, alignItems: "center", justifyContent: "center", marginRight: inText ? 5 : 0, borderWidth: who.clone ? 1.5 : 0, borderColor: who.fill, backgroundColor: who.clone ? "transparent" : who.fill }, inText ? inline : null]}>
      <Text style={{ fontSize: (small ? 9 : 11) - (two ? 1.5 : 0), lineHeight: small ? 11 : 13, fontWeight: "700", color: who.clone ? colors.foreground : who.on }}>{who.letters}</Text>
    </View>
  );
}

/** Stripes in the background's color, for what went to corrections. */
function Hatch() {
  const { theme: { colors } } = useUi();
  const [box, setBox] = useState({ width: 0, height: 0 });
  const stripes = Math.ceil((box.width + box.height) / 6);
  return (
    <View pointerEvents="none" onLayout={(e) => setBox(e.nativeEvent.layout)} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" }}>
      {Array.from({ length: stripes }, (_, i) => <View key={i} style={{ position: "absolute", left: i * 6 - box.height / 2, top: -box.height / 2, width: 2, height: box.height * 2, backgroundColor: colors.surface0, transform: [{ rotate: "45deg" }] }} />)}
    </View>
  );
}

export type Segment = { name: string; /** Of the whole length, 0 to 1. */ size: number; hatched?: boolean };
const GAP = 1.5;

/** What the stripes stand for, for a heading. */
export function HatchKey() {
  const { theme: { colors } } = useUi();
  return <View style={{ width: 18, height: 10, borderRadius: 2, overflow: "hidden", backgroundColor: colors.foregroundMuted }}><Hatch /></View>;
}

/** One member's part of a bar: its color, its letters where there is room, hatched for corrections. */
function Piece({ part, length, letters, style }: { part: Segment; length: number; letters: boolean; style: object }) {
  const who = useWho()(part.name);
  return (
    <View style={[{ backgroundColor: who.fill, overflow: "hidden", alignItems: "center", justifyContent: "center" }, style]}>
      {part.hatched ? <Hatch /> : letters && length >= (who.letters.length > 1 ? 18 : 14) ? <Text numberOfLines={1} style={{ fontSize: 11, lineHeight: 13, fontWeight: "700", color: who.on }}>{who.letters}</Text> : null}
    </View>
  );
}

/** A bar that runs to the right; `end`: it starts at the right. */
export function Across({ parts, height = 10, letters, end }: { parts: readonly Segment[]; height?: number; letters?: boolean; end?: boolean }) {
  const [width, setWidth] = useState(0);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ flexDirection: "row", justifyContent: end ? "flex-end" : "flex-start", gap: GAP, height, borderRadius: 3, overflow: "hidden" }}>
      {parts.map((p, i) => <Piece key={i} part={p} length={p.size * width} letters={!!letters} style={{ width: `${p.size * 100}%`, flexShrink: 1 }} />)}
    </View>
  );
}

/** A column of `height`, the first part at the bottom. */
export function Stack({ parts, height }: { parts: readonly Segment[]; height: number }) {
  const [width, setWidth] = useState(0);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ flexDirection: "column-reverse", gap: GAP, borderTopLeftRadius: 3, borderTopRightRadius: 3, overflow: "hidden" }}>
      {parts.map((p, i) => <Piece key={i} part={p} length={p.size * height} letters={width >= 16} style={{ height: Math.max(1, p.size * height - GAP) }} />)}
    </View>
  );
}
