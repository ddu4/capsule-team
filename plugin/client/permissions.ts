// What the screens say about a member's permissions: Capsule's rules, or a mode of its provider that the user picked.
// Nothing here says that the rules hold unless the roster shows it of the live chat.
import type { Member } from "../shared/team.ts";

export type ProviderMode = { id: string; label: string; /** It never asks. */ never: boolean };
export type Line = { text: string; tone: "muted" | "warning" | "danger" };
const MODAL = ["claude", "copilot"];
export const hasModes = (provider: string) => MODAL.includes(provider);
const NEVER = ["auto", "bypassPermissions"];
export const neverAsks = (mode: string, modes: readonly ProviderMode[] = []) => NEVER.includes(mode) || !!modes.find((m) => m.id === mode)?.never;

export const RULES = "Capsule’s rules";
export const RULES_HINT = "Capsule checks what this member asks to do. It guards against mistakes, not against a hostile script.";
const RULES_DETAIL = "Checks requests. Pushes are held for an answer.";

/** Why there is nothing to pick. */
export function noModes(provider: string, name: string) {
  if (provider === "pi") return "Pi has no permission modes, and in our test it ran commands without asking. Capsule cannot check what it does: pushes and deletes may run unseen.";
  if (provider === "codex") return "Capsule offers no modes of Codex: its rules do not check what a Codex member does.";
  return `Capsule offers no modes of ${name}. It is not tested with ${name}: it may act without Capsule seeing it.`;
}

export function modeOptions(provider: string, name: string, modes: readonly ProviderMode[]) {
  const group = `${name}’s own modes`;
  return [
    { id: "rules", label: RULES, detail: RULES_DETAIL, mark: "default", wrap: true },
    ...modes.map((m) => ({
      id: `mode:${m.id}`, label: m.label, group, wrap: true,
      detail: neverAsks(m.id, modes) ? "Capsule’s rules off. Never asks." : provider === "copilot" && m.id.endsWith("#agent") ? "Capsule’s rules off here too. Copilot decides what asks." : `Capsule’s rules off. ${name} decides what asks.`,
    })),
  ];
}

/** Under the field for a member that exists: what its chat shows, where that is more than the usual hint under the choice. */
export function fieldNote(m: Seen, providerName: string, modes: readonly ProviderMode[]): Line[] | undefined {
  const row = permissionRow(m, providerName, modes);
  if (row.lines.length) return row.lines;
  return m.sight ? [{ text: "Capsule’s rules are not in force in its chat: see its card.", tone: "warning" }] : undefined;
}

/** Under "May bring in work". */
export function bringsHint(m: Seen) {
  const unheard = m.permissions?.chosen || m.sight === "mode";
  return `Work that people outside the team ask it for goes to the supervisor, and it hears what became of it. ${unheard ? "It still gets no trigger events while its permissions mode lasts: they go to the supervisor." : "Also needed to get a trigger's events."}`;
}

export type Picked = { mode: string; label: string };

/** What choosing an option of the field does. A mode is never saved by choosing it: it opens the warning. */
export function pickOption(id: string, value: Picked | null, modes: readonly ProviderMode[]): { ask?: Picked; save?: null } {
  if (id === "rules") return value ? { save: null } : {};
  const mode = id.slice("mode:".length);
  return mode === value?.mode ? {} : { ask: { mode, label: modes.find((m) => m.id === mode)?.label ?? mode } };
}

const HELD = "Pushes, deletes, secrets, your Paseo and the team’s settings run unchecked.";
const decides = (name: string, never: boolean) => (never ? "Nobody decides: it never asks." : `${name} decides what asks you, not Capsule.`);

/** The warning before a mode is saved. `member`: its name, "supervisor" for that one. */
export function warningOf(o: { member: string; provider: string; providerName: string; label: string; never: boolean }) {
  const who = o.member === "supervisor" ? "the supervisor" : o.member || "this member";
  const events = o.member === "supervisor" ? "It also reads events, which are text from outside, and can change the team." : `Events for ${who} go to the supervisor.`;
  return {
    title: `Turn Capsule’s rules off for ${who}?`,
    body: [HELD, decides(o.providerName, o.never), events, ...(o.provider === "copilot" ? ["Approvals you saved in Copilot apply."] : [])].join(" "),
    use: `Use ${o.label}`,
  };
}

type Seen = Pick<Member, "name" | "role" | "model" | "sight" | "mode" | "status" | "permissions" | "brings_work">;
const providerOf = (model: string) => model.split("/")[0];

/** "Was that you?", under Needs you. */
export function askedCard(m: Seen, providerName: string, modes: readonly ProviderMode[], shown: string) {
  const p = m.permissions!, ask = p.ask!, chosen = p.chosen;
  const holds = chosen ? `You picked ${chosen.label} for it.`
    : providerOf(m.model) === "claude" ? (m.sight === undefined ? "Until you answer, Capsule’s rules hold." : "Until Capsule’s rules are back in its chat, what it does is not checked.")
    : `${m.sight === undefined ? "Capsule switched it back to Agent, so its rules hold until you answer." : "Until Capsule has switched it back, what it does is not checked."} What ${shown} did before that was not checked.`;
  const events = m.role === "supervisor" ? "It still reads events, which are text from outside, and can change the team." : `Events for ${shown} go to the supervisor.`;
  return {
    title: `${shown}’s chat was switched to ${ask.label} in Paseo. Was that you?`,
    holds,
    body: `With ${ask.label}: ${HELD.charAt(0).toLowerCase()}${HELD.slice(1)} ${decides(providerName, neverAsks(ask.mode, modes))} ${events}${providerOf(m.model) === "copilot" ? " Approvals you saved in Copilot apply." : ""}`,
    keep: chosen ? `Keep ${chosen.label}` : `Keep ${RULES}`,
    use: `Use ${ask.label}`,
  };
}

export type PermissionRow = {
  value: string; lines: Line[]; badge?: string;
  /** `mode` null: Capsule's rules, saved at once. A mode is saved only after its warning. */
  buttons: { label: string; mode: string | null; modeLabel?: string }[];
};

/** The Permissions row of a member's card. */
export function permissionRow(m: Seen, providerName: string, modes: readonly ProviderMode[]): PermissionRow {
  const provider = providerOf(m.model), p = m.permissions, chosen = p?.chosen, ask = p?.ask;
  if (!hasModes(provider)) return { value: "Nothing to pick", lines: [], buttons: [] };
  const warn = (text: string): Line => ({ text, tone: "warning" }), bad = (text: string): Line => ({ text, tone: "danger" }), muted = (text: string): Line => ({ text, tone: "muted" });
  const back = { label: `Use ${RULES}`, mode: null };
  const asked = ask ? [warn(`Its chat was switched to ${ask.label} in Paseo. Answer under Needs you.`)] : [];
  const badge = ask ? "Question for you" : undefined;
  const events = m.role === "supervisor" ? warn("It also reads events, which are text from outside, and can change the team.")
    : m.brings_work ? warn("It gets no events while this lasts: they go to the supervisor.") : null;

  if (chosen) {
    if (m.sight === "mode" && !p?.pending) {
      // The chat can be in another mode than the chosen one, as in a plan of its own.
      const elsewhere = m.status !== "not started" && !!m.mode && m.mode !== chosen.label;
      // A live mode that Paseo lists no name for cannot be told, so nothing is said about what it asks.
      const unknown = m.status !== "not started" && !m.mode;
      const off = m.status === "not started" ? "Capsule’s rules will be off: its chat starts in this mode."
        : !elsewhere && !unknown && neverAsks(chosen.mode, modes) ? "Capsule’s rules are off. It never asks: pushes, deletes and edits in other members’ folders run unchecked."
        : `Capsule’s rules are off.${elsewhere ? ` The chat is in ${m.mode} now.` : unknown ? " Capsule cannot tell which mode the chat is in now." : ""} What ${providerName} does not ask you about runs unchecked, pushes too.`;
      return { value: elsewhere || unknown ? `You chose ${chosen.label}` : `${chosen.label}, ${providerName}’s own mode`, lines: [warn(off), ...(events ? [events] : []), ...asked], badge: badge ?? "Capsule’s rules off", buttons: [back] };
    }
    const now = m.sight === "mode" ? `This chat still runs in ${m.mode ?? "another mode"}: Capsule’s rules are off.`
      : m.sight === undefined ? "Capsule’s rules still hold in this chat."
      : m.sight === "unknown" ? "Capsule cannot tell what this chat runs in." : "This chat is unchecked.";
    const then = p?.failed ? bad("Switching failed. Pick the mode again to retry.")
      : muted(provider === "claude" ? "Capsule reloads the chat when it is idle; its history stays." : "Capsule switches the chat; its history stays.");
    return { value: `You chose ${chosen.label}`, lines: [bad(`Not in effect yet. ${now}`), then, ...asked], badge: badge ?? "Not in effect yet", buttons: [back] };
  }

  // On its way back to the rules, which the chat does not show yet.
  if ((p?.pending || p?.failed) && m.sight && m.sight !== "mode") {
    const claude = provider === "claude";
    const keep = m.sight !== "unknown" && modes.find((x) => x.label === m.mode);
    return {
      value: `You chose ${RULES}`,
      lines: [
        bad(`${p.failed ? "Putting them back failed." : "Not in effect yet."} This chat is unchecked${m.mode ? `: it runs in ${m.mode}` : ""}.`),
        muted(p.failed ? (claude ? "Choose Capsule’s rules again, or move its chat to Copilot in Paseo's picker." : "Capsule tries again; you can also choose Agent in its chat.")
          : claude ? "Capsule reloads the chat when it is idle; its history stays. To stop it now, open its chat." : "Capsule switches it back. You can also choose Agent in its chat."),
        ...asked,
      ],
      badge: badge ?? "Rules still off",
      buttons: [...(p.failed && claude ? [back] : []), ...(keep ? [{ label: `Keep ${keep.label}`, mode: keep.id, modeLabel: keep.label }] : [])],
    };
  }

  if (ask) {
    const claude = provider === "claude", there = `Its chat was switched to ${ask.label} in Paseo.`;
    const line = m.sight === undefined ? (claude ? `${there} The rules still hold.` : `${there} Capsule switched it back; what it did before that was not checked.`)
      : claude ? `${there} Until Capsule’s rules are back in it, it is unchecked.` : `${there} Until Capsule has switched it back, it is unchecked.`;
    return { value: RULES, lines: [warn(`${line} Answer under Needs you.`)], badge, buttons: [] };
  }

  if (m.sight === "unknown") return { value: RULES, lines: [warn("Capsule cannot tell whether its rules hold: its chat reports no mode.")], buttons: [] };
  // What is wrong is said under the row.
  if (m.sight) return { value: `${RULES}, not in force`, lines: [], buttons: [] };
  // Claude switches mode by itself, and the rules hold in each. Its "Always Ask" is not how often the user is asked.
  const own = provider !== "claude" || !m.mode || m.status === "not started" ? []
    : [muted(m.mode === "Always Ask" ? "Its chat shows Always Ask, a Claude mode. Capsule still answers most requests itself." : `Its chat shows ${m.mode}; the rules hold there too.`)];
  return { value: RULES, lines: own, buttons: [] };
}
