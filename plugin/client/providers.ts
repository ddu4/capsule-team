// The models of every provider Paseo lists, and what the screens say about each provider.
import { CODEX_UNCHECKED, type Sight } from "../shared/team.ts";
import type { ProviderMode } from "./permissions.ts";
import type { Option } from "./ui";

// Copilot states each model's cost in its description ("Versatile · Medium cost"), so the picker follows the live catalog.
const COSTS = ["Low", "Medium", "High", "Very high"];
const costOf = (description = "") => COSTS.findIndex((c) => description.toLowerCase().includes(`· ${c.toLowerCase()} cost`));

// Cost relative to Sonnet, from measured AIU rates (Sonnet 5.5 and 5.6 are 10 read, 250 write,
// 1000 output per 1M tokens). The catalog's words are too coarse: it calls Haiku 4.5 and 5.5 both "low", ten times apart.
const MEASURED: Record<string, number> = {
  "claude-haiku-5.5": 0.05, "gpt-6-luna": 0.05, "gpt-5.6-luna": 0.1, "claude-haiku-4.5": 0.5, "claude-sonnet-5.6": 1, "claude-sonnet-5.5": 1, "gpt-6.1-sol": 1, "gpt-6.2-sol": 1,
  "claude-opus-5.5": 2, "claude-opus-5.6": 2, "gpt-6.3-astra": 4,
};
const NOTES: Record<string, string> = { "claude-haiku-5.5": "0.25× above 100k context", "gpt-6.3-astra": "8× above 270k context" };

const TESTED = ["copilot", "claude"];
/** The Claude Code version the start options of a Claude member were tried with. */
export const CLAUDE_TESTED = "2.1.358";

export type ProviderEntry = {
  provider: string; status: string; enabled?: boolean; label?: string; error?: string;
  models?: readonly { id: string; label: string; description?: string; isSelectable?: boolean; isDefault?: boolean }[];
  modes?: readonly { id: string; label: string; isUnattended?: boolean }[];
};
export type Models = {
  options: Option[]; byId: ReadonlyMap<string, Option>; preferred: string;
  /** A second model to allow from the start, where a very cheap one is known. */ cheap: string | null;
  /** What the price marks mean; null where no model has one. */ prices: string | null;
  /** Providers whose models could not be read. */ notes: string[];
  /** Of each provider with models, by id. */ providerNames: ReadonlyMap<string, string>;
  /** The modes Paseo lists, by provider. */ modes: ReadonlyMap<string, readonly ProviderMode[]>;
};

export const providerOf = (model: string) => model.split("/")[0];
const providerName = (id: string, label?: string) => label || id.charAt(0).toUpperCase() + id.slice(1);
const rank = (id: string) => (TESTED.includes(id) ? TESTED.indexOf(id) : TESTED.length);

export function catalogOf(entries: readonly ProviderEntry[]): Models {
  const enabled = entries.filter((e) => e.enabled !== false);
  const ready = enabled.map((e) => ({ e, models: e.status === "ready" ? (e.models ?? []).filter((m) => m.isSelectable !== false) : [] }))
    .filter((x) => x.models.length).sort((a, b) => rank(a.e.provider) - rank(b.e.provider) || a.e.provider.localeCompare(b.e.provider));
  const notes = enabled.filter((e) => e.status === "error").map((e) => `${providerName(e.provider, e.label)} is not ready, so its models are not listed${e.error ? `: ${e.error}` : "."}`);
  if (!ready.length) throw new Error(["No provider is ready on this host. Sign in to Copilot or Claude Code, then try again.", ...notes].join(" "));

  const all = ready.flatMap(({ e, models }) => {
    const copilot = e.provider === "copilot";
    const group = ready.length > 1 || !TESTED.includes(e.provider)
      ? `${providerName(e.provider, e.label)}${TESTED.includes(e.provider) ? "" : " · not tested with Capsule"}` : undefined;
    const found = models.map((m) => {
      const cost = copilot ? costOf(m.description) : -1, rate = copilot ? MEASURED[m.id] : undefined;
      const option: Option = {
        id: `${e.provider}/${m.id}`, label: m.label, ...(group ? { group } : {}),
        detail: [m.description, copilot ? NOTES[m.id] : undefined].filter(Boolean).join(" · "),
        mark: rate ? `${rate}×` : undefined,
      };
      return { provider: e.provider, m, cost, rate, option };
    });
    return copilot ? found.sort((a, b) => (a.cost < 0 ? 9 : a.cost) - (b.cost < 0 ? 9 : b.cost) || (a.rate ?? 9) - (b.rate ?? 9)) : found;
  });

  // Sonnet-class: the newest Sonnet, which a catalog lists first, else any medium-cost model; Copilot before Claude before the rest.
  const first = all.filter((x) => x.provider === all[0].provider);
  const preferred = all.find((x) => x.m.id.includes("sonnet")) ?? first.find((x) => x.cost === 1) ?? first.find((x) => x.m.isDefault) ?? first[0];
  const cheap = all.find((x) => x.rate === 0.05) ?? all.find((x) => x.provider === "claude" && x.m.id.includes("haiku"));
  const marked = all.some((x) => x.option.mark);
  return {
    providerNames: new Map(ready.map(({ e }) => [e.provider, providerName(e.provider, e.label)])),
    modes: new Map(ready.map(({ e }) => [e.provider, (e.modes ?? []).map((m) => ({ id: m.id, label: m.label, never: !!m.isUnattended }))])),
    options: all.map((x) => x.option), byId: new Map(all.map((x) => [x.option.id, x.option])), preferred: preferred.option.id, cheap: cheap?.option.id ?? null, notes,
    prices: marked ? `Relative cost, Sonnet = 1×. Models without a number were not measured.${ready.length > 1 ? " Only Copilot's models have numbers." : ""}` : null,
  };
}

/** The version in Paseo's diagnostic of Claude Code, or null. */
export const claudeVersion = (diagnostic: string) => diagnostic.match(/^\s*Version:\s*(\d+\.\d+\.\d+)/m)?.[1] ?? null;
/** Whether that diagnostic says that nobody is signed in: it holds the output of `claude auth status`. */
export const claudeSignedOut = (diagnostic: string) => /"loggedIn"\s*:\s*false|^\s*Auth:\s*Not logged in/im.test(diagnostic);
export const SIGN_IN = "Claude Code is not signed in on this computer. Run `claude auth login` in a terminal there";
const older = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true }) < 0;

export type Line = { text: string; warn?: boolean };
export const HOOKS = "Your own Claude hooks do not run in this member, so that Capsule can check it.";
const oldClaude = (version?: string | null) => !!version && older(version, CLAUDE_TESTED);
const versionLine = (version?: string | null): Line[] => (oldClaude(version)
  ? [{ text: `Capsule is tested with Claude Code ${CLAUDE_TESTED}, not with your older ${version}: a member may act without Capsule seeing it.`, warn: true }] : []);
const untested = (model: string): Line => ({ text: providerOf(model) === "codex" ? CODEX_UNCHECKED : `Capsule is not tested with ${providerName(providerOf(model))}: this member may act without Capsule seeing it, and pushes may not wait for you.`, warn: true });
const skillsLine = (model: string, skills: number): Line[] => (skills && providerOf(model) !== "copilot" ? [{ text: "This member does not load its team skills by itself. Only Copilot members do." }] : []);

/** On the card of a Codex member, which gets no size. Codex shortens at 90% of the model's window, and Paseo reports 95% of that window as `max`. */
export const codexShortens = (max: number | null) => `Codex shortens this chat by itself${max ? ` near ${Math.round((max / 0.95) * 0.9 / 1000)}k` : ", near 245k for most models"}. Capsule offers no size for it.`;

/** The one line under a Claude member's size, if any: what keeps the choice from being what applies. */
export function claudeNote(name: string, c: { own?: boolean; yours?: number; larger?: boolean; env?: boolean; off?: boolean; waits?: boolean }): string {
  if (c.off) return `Automatic shortening is off in your Claude Code settings, so ${c.own ? "this chat is not shortened by itself" : "this size has no effect"}.`;
  if (c.env) return "CLAUDE_CODE_AUTO_COMPACT_WINDOW is set on this computer. It decides, not this choice.";
  if (c.waits) return `Applies once ${name} is idle.`;
  if (c.yours !== undefined) return `Your own Claude Code setting shortens chats at about ${Math.round(c.yours / 1000)}k, so that applies here. Pick a size to use another one for this member.`;
  return c.larger ? "Your own Claude Code setting is larger. It still applies outside this team." : "";
}

/** On a Claude clone's card, which only shows what its member's choice gives: the row, and the line under it if any. */
export function cloneShorten(name: string, of: { name: string; model: string }, at: number, c: Parameters<typeof claudeNote>[1]): { row: string; note: string } {
  const what = c.own ? "Left to Claude Code" : c.yours !== undefined ? `About ${Math.round(c.yours / 1000)}k, your own Claude Code setting` : `${at / 1000}k`;
  return { row: `${what}.${providerOf(of.model) === "claude" ? ` It follows ${of.name}'s choice.` : ""}`, note: claudeNote(name, { ...c, yours: undefined }) };
}

/** Under a picked model: what differs from Copilot. The hooks stand under Permissions. */
export function modelLines(model: string, { version, skills = 0 }: { version?: string | null; skills?: number } = {}): Line[] {
  if (!model || providerOf(model) === "copilot") return [];
  const sight = providerOf(model) === "claude" ? versionLine(version) : [untested(model)];
  return [...sight, ...skillsLine(model, skills)];
}

/** On the card of a member whose chat failed: where to do what. */
export function errorLines(m: { model: string; status: string; role: string }, signedOut?: boolean): Line[] {
  if (m.status !== "error") return [];
  const who = m.role === "supervisor" ? "the supervisor" : "this member";
  return [{ text: providerOf(m.model) === "claude" && signedOut ? `${SIGN_IN}, then send ${who} a message in its chat.`
    : `Its chat says why. Once that is fixed, send ${who} a message there.`, warn: true }];
}

/** On a member's card, under its Permissions row: what else Capsule does not see of it. */
export function sightLines(m: { model: string; sight?: Sight; permissions?: { chosen?: unknown; pending?: boolean; failed?: boolean }; skills?: readonly string[]; brings_work?: boolean; copy?: unknown }, version?: string | null): Line[] {
  const skills = skillsLine(m.model, m.skills?.length ?? 0);
  // The row says these: a mode the user picked, the way back to the rules, and a chat that reports no mode. A clone's card has no row.
  if (!m.copy && (m.permissions?.chosen || m.sight === "mode" || m.sight === "unknown" || (m.sight && (m.permissions?.pending || m.permissions?.failed)))) return skills;
  if (m.sight) return [...sightOnly(m.model, m.sight, skills), ...(m.brings_work ? [{ text: "It gets no events while this lasts: they go to the supervisor." }] : [])];
  return providerOf(m.model) === "claude" ? [{ text: HOOKS }, ...versionLine(version), ...skills] : skills;
}

function sightOnly(model: string, sight: Sight, skills: Line[]): Line[] {
  if (sight === "unknown") return [{ text: "Capsule cannot tell whether its rules hold: its chat reports no mode.", warn: true }, ...skills];
  if (sight === "switched") return [{ text: "Its chat is in a Copilot mode in which it acts without asking, so Capsule does not see what it does. Capsule sets it back; if this stays, choose Agent in its chat.", warn: true }, ...skills];
  if (sight === "auto") return [{ text: "Auto Accept is on: what it does runs before Capsule sees it, pushes too. Turn Auto Accept off in its chat to have Capsule check.", warn: true }, ...skills];
  if (sight === "no-rules") return [{ text: "This chat runs without Capsule's rules (moved to Claude in Paseo, or started by an older Capsule): its Claude mode decides what runs, and pushes and deploys may run unseen. Capsule sets the rules once the chat is idle; if this stays, move it to Copilot in Paseo's picker.", warn: true }, ...skills];
  return [{ ...untested(model), text: `${untested(model).text} Move its chat to Copilot or Claude in Paseo's picker.` }, ...skills];
}

export function approvalsText(members: readonly { name: string; model: string; status: string; sight?: Sight }[], version?: string | null, supervisor?: boolean) {
  const here = members.filter((m) => m.status !== "inactive" && m.status !== "archived");
  const unseen = here.filter((m) => m.sight || (providerOf(m.model) === "claude" && oldClaude(version))).map((m) => m.name);
  // Examples only: a list that means to be complete goes stale. The full one is in docs/guide.md.
  const stopped = "risky requests, such as pushes, deploys, administrator commands, secrets and changes outside this workspace";
  const except = unseen.length ? `, except where a member may act without Capsule seeing it: ${unseen.join(", ")}` : "";
  const own = here.some((m) => m.sight === "mode") ? " What a member in a mode of its provider asks comes to you." : "";
  if (supervisor) return `Capsule approves requests at once and keeps a record. It stops ${stopped}${except}. Who answers then is set in the team's settings.${own}`;
  return `Capsule approves requests at once and keeps a record. ${stopped.charAt(0).toUpperCase() + stopped.slice(1)}, wait for you${except}.${own}`;
}
