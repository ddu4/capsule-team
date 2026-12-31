// The members' colors and letters, in the form of version "X" of the drafts. A color says who did something, never how it went, so none of
// them is one of the status colors of states.ts. 0 is grey, for the supervisor and for a member without a color.
import { COPY_NAME, type Member } from "../shared/team.ts";
import { contrast } from "./states.ts";

/** [the color, the letters on it], by number. */
export const PALETTE = {
  light: [["#5f5f68", "#ffffff"], ["#a173cf", "#181b1a"], ["#3b8e96", "#181b1a"], ["#690f51", "#ffffff"], ["#475408", "#ffffff"], ["#cc712b", "#181b1a"], ["#482111", "#ffffff"], ["#a38b19", "#181b1a"], ["#212d47", "#ffffff"]],
  dark: ["#b4b8b6", "#9279d8", "#2b9895", "#fdaedf", "#b6d97d", "#d6743d", "#fedec4", "#b99d14", "#b7d3fc"].map((color) => [color, "#181b1a"]),
} as const;
export const paletteFor = (background: string) => ((contrast(background, "#ffffff") ?? 0) > (contrast(background, "#000000") ?? 0) ? PALETTE.dark : PALETTE.light);

/** The team as far as colors need it (the roster). */
export type Team = { members: readonly Pick<Member, "name" | "copy">[]; colors?: Readonly<Record<string, number>> };
export type Who = { color: number; letters: string; clone: boolean };

/**
 * The first letter. Where members share it, a second one of the name that none before it in the team has taken, so no two read the
 * same; one that all the others lack at its place comes first, and a digit if the name has none left.
 */
export function lettersOf(name: string, names: readonly string[]): string {
  const low = (s: string, i: number) => s.charAt(i).toLowerCase(), first = name.slice(0, 1).toUpperCase();
  const group = (names.includes(name) ? names : [...names, name]).filter((n) => low(n, 0) === low(name, 0));
  if (group.length < 2) return first;
  const taken = new Set<string>();
  let second = "";
  for (const n of group) {
    const at = [...n].map((_, i) => i).slice(1);
    at.sort((a, b) => Number(group.some((o) => o !== n && low(o, a) === low(n, a))) - Number(group.some((o) => o !== n && low(o, b) === low(n, b))));
    second = [...at.map((i) => low(n, i)).filter((c) => /[a-z0-9]/.test(c)), ..."23456789"].find((c) => !taken.has(c)) ?? "";
    taken.add(second);
    if (n === name) break;
  }
  return first + second;
}

/** A clone has its member's color and letters, also once it is gone. */
export function whoOf(name: string, { members, colors }: Team): Who {
  const names = members.filter((m) => !m.copy).map((m) => m.name), found = members.find((m) => m.name === name);
  const stem = found ? undefined : COPY_NAME.exec(name)?.[1];
  const of = found?.copy?.of ?? (stem ? names.find((n) => n === stem) ?? names.find((n) => n.startsWith(stem)) ?? stem : name);
  const color = of === "supervisor" || !colors || !Object.hasOwn(colors, of) ? 0 : colors[of];
  return { color: color >= 1 && color <= 8 ? color : 0, letters: lettersOf(of, names), clone: of !== name };
}
