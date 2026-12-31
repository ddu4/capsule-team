// What the Tracking line and page show, apart from how they are drawn.
import { summaryOf, trackedKind, type Knows, type Tracked } from "../shared/team.ts";

export type Kind = "backlog" | "yours" | "risks" | "notes";
export type Entry = { text: string; source?: string };
export type Group = { title: string; kind: Kind; entries: Entry[] };

export const TITLE = "Tracking";
export const ABOUT = "The supervisor's backlog, your decisions, accepted risks and notes.";
export const FILTERS: [Kind | "all", string][] = [["all", "All"], ["backlog", "Backlog"], ["yours", "Yours"], ["risks", "Risks"], ["notes", "Notes"]];

export const groupsOf = (knows: Knows): Group[] => knows.groups.map((g) => ({ title: g.title, kind: trackedKind(g.title), entries: g.lines.map((text, i) => ({ text, source: g.sources?.[i] })) }));
const size = (groups: readonly Group[]) => groups.reduce((n, g) => n + g.entries.length, 0);
export const countOf = (knows: Knows, kind: Kind | "all") => size(groupsOf(knows).filter((g) => kind === "all" || g.kind === kind));

/** The line has only the counts; a server part from before them sends everything. */
const counted = (of: Knows | Tracked) => {
  const { counts, problem } = "groups" in of ? summaryOf(of) : of;
  return { counts, problem, all: counts.backlog + counts.yours + counts.risks + counts.notes };
};
/** No count when the knowledge could not be read: it would be of the rest only. */
export const trackingTitle = (of: Knows | Tracked) => { const { problem, all } = counted(of); return problem ? TITLE : `${TITLE} · ${all}`; };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** The line under the title on the Team view. */
export function trackingCounts(of: Knows | Tracked) {
  const { counts, problem, all } = counted(of);
  if (problem) return problem;
  if (!all) return "Nothing is tracked yet.";
  return [`${counts.backlog} in the backlog`, `${counts.yours} decided by you`, plural(counts.risks, "accepted risk"), plural(counts.notes, "note")].join(" · ");
}

/** The entries of one filter that have every word of the search, in their text or source. `of`: how many the filter has at all. */
export function found(knows: Knows, filter: Kind | "all", search: string) {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const own = groupsOf(knows).filter((g) => filter === "all" || g.kind === filter);
  const groups = own.map((g) => ({ ...g, entries: g.entries.filter((e) => { const all = `${e.text}\n${e.source ?? ""}`.toLowerCase(); return words.every((w) => all.includes(w)); }) })).filter((g) => g.entries.length);
  return { groups, count: size(groups), of: size(own) };
}

/** Said when the list is empty, or null. */
export function emptyText(knows: Knows, filter: Kind | "all", search: string) {
  const { count, of } = found(knows, filter, search);
  if (count) return null;
  const name = FILTERS.find(([k]) => k === filter)![1];
  if (of) return `Nothing${filter === "all" ? "" : ` in ${name}`} matches “${search.trim()}”.`;
  if (knows.problem) return null;
  return filter === "all" ? "Nothing is tracked yet." : `Nothing in ${name} yet.`;
}

/** How many of a group show before "n more". */
export const FEW = (kind: Kind) => (kind === "backlog" ? 4 : 3);
/** Stays with its entry when a new one comes in above it. */
export const keyOf = (group: Group, e: Entry) => `${group.title}\n${e.text}\n${e.source ?? ""}`;
