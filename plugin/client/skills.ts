// What the Team view decides about skills and about its folds, apart from how it draws them.
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { BUILT_INS, renamed, type SkillInfo, type TeamPage } from "../shared/team.ts";

/** Kept on the device by Paseo, so each fold stays as the user left it. `knows` is also read, for a device that stored it. */
export const viewSettings = defineSettings({ id: "team-view", scope: "device", version: 1, schema: z.object({ worthKnowing: z.boolean().default(false), knows: z.boolean().default(false) }) });

export type FoldName = keyof z.infer<typeof viewSettings.schema>;
type Stored = { status: string; values?: z.infer<typeof viewSettings.schema>; revision?: string; saving?: boolean };
/** Closed at first, then as it was left. `pressed`: the choice made since, which shows before it is stored. */
export const foldOpen = (stored: Stored, pressed?: boolean, fold: FoldName = "worthKnowing") => pressed ?? stored.values?.[fold] ?? false;
/** What still has to be stored, or null. */
export const foldToSave = (stored: Stored, pressed?: boolean, fold: FoldName = "worthKnowing") => (pressed === undefined || stored.status !== "ready" || stored.saving || stored.values![fold] === pressed ? null : { values: { ...stored.values!, [fold]: pressed }, revision: stored.revision! });
export const worthKnowing = (page: TeamPage) => `Worth knowing · ${page.groups.reduce((n, g) => n + g.lines.length, 0)}`;

type User = "Supervisor" | "Reviewer" | "Any member";
/** The moments a team can give a skill for, each with who uses it and when it comes. The last two are kinds of review that a team can set on their own. */
const JOBS: Record<string, [name: string, user: User, when: string]> = {
  review: ["Review", "Reviewer", "when a review starts"],
  "decide-after-review": ["Decide after two reviews", "Supervisor", "after two reviews with something still to fix"],
  "split-work": ["Split work", "Supervisor", "when the goal or a new request arrives"],
  unblock: ["Act on a signal", "Supervisor", "when a member is blocked, silent or stuck"],
  "report-to-user": ["Report to the user", "Supervisor", "before the supervisor tells you about a result"],
  research: ["Research", "Any member", "when something has to be found out"],
  explore: ["Explore", "Any member", "when it is not clear yet what will work"],
  "safe-change": ["Make a risky change", "Any member", "before a change that is hard to undo or that others see at once"],
  "staff-team": ["Change the team", "Supervisor", "when a goal arrives or work fits no member"],
  "clone-member": ["Clone a member", "Supervisor", "before work goes to a clone or gets a second review"],
  "agree-on-goal": ["Agree on a big goal", "Supervisor", "before a big goal from the user is built"],
  "check-finished": ["Check a finished goal", "Supervisor", "when the last open assignment is closed"],
  "review-code": ["Review code", "Reviewer", "when code is reviewed, instead of Review"],
  "review-document": ["Review a document", "Reviewer", "when a text is reviewed, instead of Review"],
};
export const jobName = (job: string) => JOBS[job]?.[0] ?? job;
export const jobWhen = (job: string) => JOBS[job]?.[2] ?? "";
/** The jobs under who uses them. */
export const jobGroups = <T extends { job: string }>(jobs: readonly T[]) => (["Supervisor", "Reviewer", "Any member"] as const)
  .map((user) => ({ user, jobs: jobs.filter((j) => (JOBS[j.job]?.[1] ?? "Any member") === user) })).filter((g) => g.jobs.length);
/** Whether the job has a built-in that another choice has replaced. */
export const canUseBuiltIn = (job: string, chosen: string) => !!BUILT_INS[job] && chosen !== BUILT_INS[job];

export const kindName = (kind: SkillInfo["kind"]) => ({ "built-in": "Built-in", changed: "Built-in, changed", own: "Own", installed: "Installed by you", missing: "Not found" })[kind];

/** What the members are told while the skill chosen for `job` does not work. */
export function instead(job: string, skill: string, kind: SkillInfo["kind"]) {
  const builtIn = BUILT_INS[job];
  if (builtIn && skill !== builtIn) return `The members are told to use ${builtIn} instead${kind === "missing" ? " if they do not have it" : ""}.`;
  return kind === "missing" ? "The members are told to use it if they have it." : "Until it is fixed, no skill is named for this job.";
}

/** What the user should know about a skill: that it does not work, or that there is something newer. */
export function warnings(s: Pick<SkillInfo, "name" | "kind" | "problem" | "jobs" | "newer">): string[] {
  const out: string[] = [];
  if (s.problem) {
    out.push(`Does not work: ${s.problem}.`);
    for (const job of s.jobs) if (job !== s.name || (BUILT_INS[job] ?? s.name) !== s.name) out.push(`For "${jobName(job)}": ${instead(job, s.name, s.kind)}`);
  }
  if (s.newer) out.push("Capsule has a newer built-in version. Yours was kept.");
  return out;
}

export function skillsSummary(skills: readonly Pick<SkillInfo, "problem" | "newer">[]) {
  const broken = skills.filter((s) => s.problem).length, newer = skills.filter((s) => s.newer).length;
  return {
    title: `Skills · ${skills.length}`,
    note: [broken ? `${broken} ${broken === 1 ? "does" : "do"} not work` : "", newer ? `${newer} ${newer === 1 ? "has" : "have"} a newer version` : ""].filter(Boolean).join(", "),
  };
}

export type Listed = { skills: readonly Pick<SkillInfo, "name" | "kind" | "problem" | "description">[]; installed: readonly string[]; about?: Readonly<Record<string, string>> };
/** What a job can be given to: nothing, its built-in, a team skill, or one the user installed. */
export function jobOptions({ skills, installed, about }: Listed, chosen: string, job = "") {
  const team = skills.filter((s) => s.kind !== "missing" || s.name === chosen);
  const first = (id: string) => (id === BUILT_INS[job] ? 0 : 1);
  const rest = [
    ...team.map((s) => ({ id: s.name, label: s.name === BUILT_INS[job] ? kindName(s.kind) : s.name, detail: s.problem ? `Does not work: ${s.problem}` : s.description })),
    ...installed.filter((n) => !team.some((s) => s.name === n)).map((n) => ({ id: n, label: n, detail: about?.[n] ? `Installed by you · ${about[n]}` : "Installed by you" })),
  ].sort((a, b) => first(a.id) - first(b.id) || a.id.localeCompare(b.id));
  return [{ id: "", label: "No skill", detail: "The messages name none" }, ...rest];
}

/** Said before saving a skill whose name the user has installed. */
export const copyNote = (name: string, copy: { name: string; there: boolean }) =>
  copy.there ? `You installed a skill called ${name}, and Copilot loads yours. The team's copy is ${copy.name}: change that one.`
    : `You installed a skill called ${name}, and Copilot loads yours. Saving makes the team's copy under the name ${copy.name}: who has ${name} in the team, or does its job, gets the copy. Your file stays as it is.`;

/** What is still being written, for the skill saved under another name than it was sent with. */
export const renamedEdit = (e: Edit, name: string): Edit => ({ ...e, from: renamed(e.from, name), text: renamed(e.text, name) });

/** The team page's lines about team files: skill problems are one line, since the skills say which. */
export const teamProblems = ({ problems, skillProblems: n = 0 }: { problems: readonly string[]; skillProblems?: number }) => ({
  files: problems.length ? `Team files need attention: ${problems.join("; ")}` : "",
  skills: n ? `${n} ${n === 1 ? "problem" : "problems"} with the team's skills` : "",
});

/** A text being written. `base`: the version of the file it started from; `from`: the text it started with. */
export type Edit = { base: string; from: string; text: string; name?: string };
type Opened = { text: string; version: string };
export const startEdit = (opened: Opened): Edit => ({ base: opened.version, from: opened.text, text: opened.text });
export const edited = (e: Edit | undefined) => !!e && e.text !== e.from;
const same = (a: string, b: string) => a === b || a === `${b}\n`;
/** The file was changed while the user was writing, so saving would replace something they have not seen. */
export const changedMeanwhile = (e: Edit | undefined, opened: Opened) => edited(e) && opened.version !== e!.base && !same(opened.text, e!.text);
/** After a save: what was typed while it ran is still there, on top of the saved version. */
export const afterSave = (e: Edit | undefined, sent: string, version: string): Edit | undefined => (!e || e.text === sent ? undefined : { ...e, base: version, from: sent });
/** A restore starts with nothing typed, so anything typed since is kept. */
export const afterRestore = (e: Edit | undefined) => (edited(e) ? e : undefined);
/** After a new skill was added. `draft`: it was renamed meanwhile, so it is another new skill. `rest`: typed for the added one since. */
export const afterAdd = (e: Edit | undefined, sent: { name: string; text: string }, version: string): { draft?: Edit; rest?: Edit } => (e && e.name !== sent.name ? { draft: e } : { rest: afterSave(e, sent.text, version) });

export const newText = (name: string) => `---\nname: ${name}\ndescription: "Say in one line when to use it."\n---\n\n1. The first step.\n`;
export const newEdit = (): Edit => ({ base: "", from: newText(""), text: newText(""), name: "" });
/** The header follows the name field until the user writes in the text. */
export const named = (e: Edit, name: string): Edit => (e.text === e.from ? { ...e, name, from: newText(name), text: newText(name) } : { ...e, name });
export function nameFault(name: string, taken: readonly string[]): string | null {
  if (!name) return "Give it a name.";
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) return "A name is small letters, digits and hyphens.";
  return taken.includes(name) ? `There is already a skill called ${name}. Open it to change it, or use another name.` : null;
}

/** Texts that are not saved yet. They outlive the view, so leaving it loses nothing. */
export const kept = new Map<string, Edit>();
