// The text of the card "Change the team?". `name` gives a model as the pickers show it.
import type { StaffCard } from "../shared/team.ts";

const list = (all: readonly string[]) => (all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const PROVIDERS: Record<string, string> = { claude: "Claude Code", copilot: "Copilot" };

/** Why it needs the user, for all changes together. */
export function staffWhy(card: StaffCard, name: (model: string) => string) {
  const parts: string[] = [];
  // The same model through another provider is new, so the provider is what has to be said.
  const via = (m: string) => (card.otherProvider?.includes(m) ? `${name(m)} on ${PROVIDERS[m.split("/")[0]] ?? m.split("/")[0]}` : name(m));
  if (card.unallowed.length) parts.push(`${list(card.unallowed.map(via))} ${card.unallowed.length > 1 ? "are" : "is"} new for this team`);
  if (card.members > card.allowed && card.items.some((i) => i.action !== "change")) parts.push(`${parts.length ? "it" : "The team"} would have ${card.members} members (your limit is ${card.allowed})`);
  if (!parts.length) {
    const brings = card.items.filter((i) => i.brings !== undefined);
    parts.push(brings.length ? `Only you can say whether ${list(brings.map((i) => i.member))} may bring in work` : "This goes beyond your limits");
  }
  return `${parts.join(", and ")}.`;
}

/** A change in one line; a right that Allow grants or takes is part of it. */
export function staffLine(item: StaffCard["items"][number], name: (model: string) => string) {
  const right = item.brings ? " · may bring in work" : item.brings === false && item.action !== "add" ? " · may no longer bring in work" : "";
  return `${sentence(item.action)} ${item.member}${item.model ? ` · ${name(item.model)}` : ""}${right}`;
}
