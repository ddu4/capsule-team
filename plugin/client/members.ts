// What the staffing screens work out before they draw or send anything.
import { aboutText, KIND_SUBJECTS, KINDS, SEAT_NAME, type Kind, type Member, type SettingsPatch } from "../shared/team.ts";

export type Fields = { about: string; folders: string; subject: string; model: string; skills: string[] };

/** What "Start from" fills in: what the last kind filled in is replaced, what the user wrote stays. `taken`: the other members' names. */
export function startFrom(s: Fields & { name: string; kind: Kind | null }, kind: Kind | null, taken: readonly string[]) {
  let free: string = kind ?? "";
  for (let n = 2; kind && taken.includes(free); n++) free = `${kind}-${n}`;
  const was = s.kind && KIND_SUBJECTS[s.kind], given = kind && KIND_SUBJECTS[kind];
  return {
    kind,
    ...(!s.name || (s.kind && s.name.replace(/-\d+$/, "") === s.kind) ? { name: free } : {}),
    ...(!s.about || (s.kind && s.about === aboutText(KINDS[s.kind])) ? { about: kind ? aboutText(KINDS[kind]) : "" } : {}),
    // A member must answer for something.
    ...(!s.subject || (was && s.subject === was) ? { subject: given ?? "" } : {}),
  };
}

let openings = 0;
export const newOpening = () => ++openings;
/**
 * What New team asks about a folder. Each opening of the form asks anew, because a team can be made or removed
 * by ways the screen does not see; an open form keeps its answer, and with it what was typed.
 */
export const suggestionQuery = <T>(workspaceId: string | null, opening: number, ask: (input: { workspaceId: string }) => Promise<T>) =>
  ({ queryKey: ["capsule-suggest", workspaceId, opening], enabled: !!workspaceId, queryFn: () => ask({ workspaceId: workspaceId! }), staleTime: Infinity, gcTime: 0 });

export const splitFolders = (text: string) => text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
export const fieldsOf = (m: Member): Fields => ({ about: m.about ?? "", folders: m.owns.join(", "), subject: m.subject ?? "", model: m.model, skills: m.skills ?? [] });

/** Only what the user changed, so that a save does not undo what happened meanwhile. Null: nothing. */
export function patchOf(before: Fields, now: Fields) {
  const same = (a: readonly string[], b: readonly string[]) => a.join("\n") === b.join("\n");
  const patch = {
    ...(aboutText(now.about) !== aboutText(before.about) ? { about: aboutText(now.about) } : {}),
    ...(!same(splitFolders(now.folders), splitFolders(before.folders)) ? { folders: splitFolders(now.folders) } : {}),
    ...(aboutText(now.subject) !== aboutText(before.subject) ? { subject: aboutText(now.subject) } : {}),
    ...(now.model !== before.model ? { model: now.model } : {}),
    ...(!same([...now.skills].sort(), [...before.skills].sort()) ? { skills: now.skills } : {}),
  };
  return Object.keys(patch).length ? patch : null;
}

const answersNothing = (f: Pick<Fields, "folders" | "subject">) => !splitFolders(f.folders).some((x) => !x.startsWith("!")) && !aboutText(f.subject);
/** Whether a save would leave a member with nothing to answer for. One that already has nothing can still be edited. */
export const takesAllAway = (now: Fields, patch: ReturnType<typeof patchOf>) => !!(patch?.folders || patch?.subject !== undefined) && answersNothing(now);

export type BudgetFields = { hours: string; aiu: string; usd: string; weekly: boolean };
export type SettingsFields = { purpose: string; rules: string[]; members: number; models: string[]; copies?: number; worktrees?: boolean; afterClose: "continue" | "wait"; budget?: BudgetFields };

/** An empty field is no limit; anything else that is no number above 0 comes out as 0, which `settingsMissing` refuses. */
const limit = (text: string) => { const t = text.trim().replace(",", "."), n = Number(t); return !t ? undefined : Number.isFinite(n) && n > 0 ? n : 0; };
export const budgetPatch = (b: BudgetFields) => {
  const set = Object.fromEntries((["hours", "aiu", "usd"] as const).flatMap((u) => (limit(b[u]) === undefined ? [] : [[u, limit(b[u])!]])));
  return { ...set, weekly: b.weekly && Object.keys(set).length > 0 };
};

/** What the settings form changed since it was opened or last saved. */
export function settingsPatch(before: SettingsFields, now: SettingsFields): SettingsPatch {
  const same = (a: readonly string[], b: readonly string[]) => a.join("\n") === b.join("\n");
  const budget = now.budget && JSON.stringify(budgetPatch(now.budget)) !== JSON.stringify(before.budget && budgetPatch(before.budget)) ? budgetPatch(now.budget) : undefined;
  return {
    ...(budget ? { budget } : {}),
    ...(now.purpose !== before.purpose.trim() ? { purpose: now.purpose } : {}),
    ...(!same(now.rules, before.rules) ? { was: before.rules, rules: now.rules } : {}),
    ...(now.members !== before.members ? { members: now.members } : {}),
    ...(!same(now.models, before.models) ? { models: now.models } : {}),
    ...(now.copies !== before.copies ? { copies: now.copies } : {}),
    ...(now.worktrees !== before.worktrees ? { worktrees: now.worktrees } : {}),
    ...(now.afterClose !== before.afterClose ? { afterClose: now.afterClose } : {}),
  };
}

/** Why the change cannot be saved: only what the user changed is looked at, so a team may lack the rest. */
export const settingsMissing = (patch: SettingsPatch) => (patch.purpose === "" ? "Say what the team is for." : patch.models && !patch.models.length ? "Allow at least one model."
  : patch.budget && [patch.budget.hours, patch.budget.aiu, patch.budget.usd].includes(0) ? "A budget is a number above 0, or nothing." : null);

export const answersFor = (m: Pick<Member, "owns" | "subject">) => [...m.owns.map((o) => (o === "**" ? "everything" : o)), ...(m.subject ? [m.subject] : [])].join(", ");

/** The allowed ones, and the others, each in the order they came. */
export function split<T extends { id: string }>(options: readonly T[], first: readonly string[]): { first: T[]; rest: T[] } {
  return { first: options.filter((o) => first.includes(o.id)), rest: options.filter((o) => !first.includes(o.id)) };
}

/** Why the members picked by hand cannot be sent, or null. */
export function seatsMissing(seats: readonly (Fields & { name: string })[]): string | null {
  const names = seats.map((s) => s.name);
  const bad = names.find((n, i) => !SEAT_NAME.test(n) || n === "supervisor" || names.indexOf(n) !== i);
  if (bad !== undefined) return `"${bad || "Empty name"}" cannot be used: member names are unique, lowercase letters, numbers and dashes.`;
  const idle = seats.find(answersNothing);
  return idle ? `Say what ${idle.name} answers for: folders, a subject, or both.` : null;
}
