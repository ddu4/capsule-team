import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, View } from "react-native";
import { brightness, shared } from "./dots.ts";

const SIZE = 14, DOT = 4, GAP = 1;

/** Six dots with a light running round them. Not drawn through the DOM, so it works on the web and on phones. */
export function Dots({ color }: { color: string }) {
  const values = useRef(brightness(0).map((v) => new Animated.Value(v))).current;
  const [still, setStill] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled?.().then((v) => alive && setStill(!!v), () => {});
    const sub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", (v: boolean) => setStill(!!v));
    return () => { alive = false; sub?.remove?.(); };
  }, []);
  useEffect(() => {
    if (still) { brightness(0).forEach((v, i) => values[i].setValue(v)); return; }
    return shared.subscribe((step) => brightness(step).forEach((v, i) => values[i].setValue(v)));
  }, [still, values]);
  return (
    <View style={{ width: DOT * 2 + GAP * 3, height: SIZE, flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignContent: "space-between" }}>
      {values.map((v, i) => <Animated.View key={i} style={{ width: DOT, height: DOT, borderRadius: DOT / 2, backgroundColor: color, opacity: v }} />)}
    </View>
  );
}
