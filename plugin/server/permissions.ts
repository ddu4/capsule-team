// What each member's permissions are: Capsule's rules, or one mode of its provider that the user picked in Capsule's screens.
// It is kept outside the workspace, so that no file of a repository switches rules off.
import type { PaseoAgent } from "@getpaseo/client";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Board } from "./core/board.ts";
import { writeTextAtomic } from "./core/kn.ts";
import { eventsDir } from "./paseo-config.ts";

/** `at`: when the user picked it, so that a later move of the chat ends it. */
export type Mode = { provider: string; mode: string; label: string; at?: string };
/** `choice`: none is Capsule's rules. `pending`: the chat is not switched yet. `was`: the mode it is still in on its way back to the rules.
 *  `ask`: a mode seen in Paseo that the user has not said was his. */
export type Entry = { choice?: Mode; pending?: boolean; was?: Mode; /** Putting the rules back failed; gone once the live chat shows them. */ failed?: boolean; ask?: Mode & { at: string }; /** Seen modes he answered "keep" to, as provider:mode. */ kept?: string[] };
/** How often the user chose or answered, since the plugin was loaded: a look that began before the last time writes and switches nothing. */
const picks = new Map<string, number>();
export const pickOf = (root: string, seat: string) => picks.get(`${root}\n${seat}`) ?? 0;
export const picking = (root: string, seat: string) => { picks.set(`${root}\n${seat}`, pickOf(root, seat) + 1); return pickOf(root, seat); };
/** `team`: the supervisor's chat, so that a later team in the same folder starts with the rules. */
type File = { v: 1; team?: string; members: Record<string, Entry> };

/** Providers whose modes the user can pick. */
export const MODAL = ["claude", "copilot"];
const COPILOT_AGENT = "https://agentclientprotocol.com/protocol/session-modes#agent";

const file = (root: string) => join(eventsDir(root), "permissions.json");
const team = (root: string) => { try { return new Board(root).local().supervisor as string | undefined; } catch { return undefined; } };
const isMode = (x: any) => !!x && typeof x.provider === "string" && typeof x.mode === "string" && typeof x.label === "string";

/** A file that is not wholly understood switches nothing off. */
function read(root: string): Record<string, Entry> {
  try {
    if (!existsSync(file(root))) return {};
    const f = JSON.parse(readFileSync(file(root), "utf8")) as File;
    if (f?.v !== 1 || !f.members || f.team !== team(root)) return {};
    return Object.fromEntries(Object.entries(f.members).filter(([, e]) => e && (!e.choice || isMode(e.choice)) && (!e.was || isMode(e.was)) && (!e.ask || isMode(e.ask)) && (!e.kept || Array.isArray(e.kept))));
  } catch (e) {
    console.error("[capsule] the permissions could not be read, so Capsule's rules hold:", e);
    return {};
  }
}

export const entryOf = (root: string, seat: string): Entry => read(root)[seat] ?? {};

export function changeEntry(root: string, seat: string, change: (e: Entry) => void) {
  const members = read(root), e = structuredClone(members[seat] ?? {});
  change(e);
  if (!e.pending) { delete e.pending; delete e.was; }
  if (Object.keys(e).some((k) => e[k as keyof Entry] !== undefined)) members[seat] = e;
  else delete members[seat];
  if (JSON.stringify(members) === JSON.stringify(read(root))) return;
  mkdirSync(dirname(file(root)), { recursive: true, mode: 0o700 });
  writeTextAtomic(file(root), `${JSON.stringify({ v: 1, team: team(root), members } satisfies File, null, 1)}\n`);
}

/** For a new member or clone, which starts with Capsule's rules whatever an earlier one of the name had. */
export const forgetMember = (root: string, seat: string) => { if (read(root)[seat]) changeEntry(root, seat, (e) => { for (const k of Object.keys(e)) delete e[k as keyof Entry]; }); };

/** The mode the user picked for this member, if it is one of the provider it is on. */
export function chosen(root: string, seat: string, provider: string): Mode | undefined {
  const c = read(root)[seat]?.choice;
  return c?.provider === provider ? c : undefined;
}

export const agentModeOf = (a: PaseoAgent) => a.availableModes?.find((m) => m.id.endsWith("#agent"))?.id ?? COPILOT_AGENT;
/** Claude modes that never ask. Claude enters the others by itself, and Capsule's rules hold in them. */
export const neverAsks = (mode: string) => mode === "auto" || mode === "bypassPermissions";

/** Whether this chat runs in the mode the user picked, so that its requests are his. `rules`: whether a Claude chat has Capsule's start options. */
export function free(root: string, seat: string, a: PaseoAgent, rules: boolean): Mode | undefined {
  const e = entryOf(root, seat), c = e.choice ?? e.was;
  if (c?.provider !== a.provider) return;
  return (a.provider === "claude" ? !rules : a.currentModeId === c.mode) ? c : undefined;
}

/** The mode as the provider lists it, or why it cannot be picked. */
export function pickedMode(provider: string | undefined, mode: string, modes: readonly { id: string; label: string }[] | undefined): Mode {
  if (!provider || !MODAL.includes(provider)) throw new Error("Only Claude and Copilot members have modes to pick.");
  // Just after a start of Paseo, a provider's modes are not listed yet.
  if (!modes?.length) throw new Error(`Paseo has not listed ${provider}'s modes yet. Try again in a moment.`);
  const found = modes.find((m) => m.id === mode);
  if (!found) throw new Error(`${provider} has no such mode.`);
  return { provider, mode, label: found.label };
}

/** The user's own action. `mode` null: Capsule's rules. `chat`: there is one to switch. */
export function setChoice(root: string, seat: string, mode: Mode | null, chat: boolean) {
  picking(root, seat);
  changeEntry(root, seat, (e) => {
    const was = e.choice;
    if (mode) { e.choice = { ...mode, at: new Date().toISOString() }; delete e.was; e.kept = e.kept?.filter((k) => k !== `${mode.provider}:${mode.mode}`); }
    else { delete e.choice; e.was = was ?? e.was; }
    delete e.ask;
    delete e.failed;
    e.pending = chat && (!!mode || !!was || !!e.pending);
  });
}
