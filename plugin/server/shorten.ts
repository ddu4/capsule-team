// "Shorten chat at": the size the user chose for a member, as `paseo.shorten_at` in team.local.json. Missing means the usual one.
import { join } from "node:path";
import type { PaseoAgent } from "@getpaseo/client";
import { COMPACT, SHORTEN, shortenAt, usualSize } from "../shared/team.ts";
import type { Compactor } from "./compaction.ts";
import { Board } from "./core/board.ts";
import { readJson } from "./files.ts";
import { chatOf, type Chat } from "./windows.ts";

type Saved = { copies?: Record<string, { of?: string }>; paseo?: { shorten_at?: Record<string, unknown> } };
/** What `run/context.json` keeps for a member: its window and whose, under which context setting, and what its log said then. */
type Size = { max?: number | null; model?: string; tier?: string | null; logged?: number };

/**
 * The window of `model` in a member's chat: what was seen under the chat's own context setting. First what Paseo reported for the member,
 * unless the calls in its log have said something else since; then those calls, then another member's chat on the same model with the
 * same setting. Null if none says.
 */
function windowFor(sizes: Record<string, Size>, member: string, model: string, chat: Chat | undefined): number | null {
  const own = sizes[member]?.model === model ? sizes[member] : undefined;
  const same = (s: Size) => s.tier !== undefined && s.tier === chat?.tier;
  const logged = chat?.windows.get(model);
  return (own && same(own) && (logged === undefined || logged === own.logged) ? own.max : undefined)
    ?? logged
    ?? (own && (own.tier === undefined || chat?.tier === undefined) ? own.max : undefined)
    ?? Object.values(sizes).find((s) => s.model === model && same(s) && s.max)?.max
    ?? null;
}

/** The most Luna takes in a chat: what it was given there, else by the context setting. */
export const lunaWindow = (chat: Chat | undefined) => chat?.windows.get(COMPACT.model) ?? (chat?.tier === "long_context" ? COMPACT.longWindow : undefined);

/** The usual size of a member, by its kind; the common one where team.toml cannot be read. */
function usualOf(root: string, member: string): number {
  try {
    return usualSize(new Board(root).seats().find((s) => s.name === member)?.kind);
  } catch {
    return COMPACT.warm;
  }
}

/** What applies to a member on `model` now, in the chat of `session`. The window counts only if it was recorded for that model. A copy takes what was chosen for its member. */
export function shortenOf(root: string, member: string, model: string | null | undefined, session?: string | null) {
  const local = readJson<Saved>(join(root, ".team", "team.local.json"), {});
  const saved = local?.paseo?.shorten_at?.[local.copies?.[member]?.of ?? member];
  const sizes = readJson<Record<string, Size>>(join(root, ".team", "run", "context.json"), {});
  const chat = session ? chatOf(session) : undefined;
  const window = model ? windowFor(sizes ?? {}, member, model, chat) : null;
  const luna = lunaWindow(chat) ?? COMPACT.window;
  // A member on Luna compacts itself.
  const takes = model === COMPACT.model ? Infinity : luna * (COMPACT.tooLarge / COMPACT.window);
  const usual = usualOf(root, member);
  const found = shortenAt(saved, window, takes, usual);
  const blocked = !!window && SHORTEN.some((s) => s <= window * 0.8 && !found.sizes.includes(s));
  return { ...found, usual, window, ...(blocked ? { luna: lunaWindow(chat) ?? (chat?.tier === null ? COMPACT.window : null) } : {}) };
}

/** The member's own model: while it is switched for a compaction, the one it goes back to. */
export const ownModel = (compactor: Pick<Compactor, "view">, root: string, agent: PaseoAgent) =>
  compactor.view(root, agent.id).model ?? agent.runtimeInfo?.model ?? agent.model;

/** A choice made on the card. The usual size is always allowed: it takes the setting away. So is 120k. */
export function chooseShorten(board: Board, member: string, at: number, model: string | null | undefined, session?: string | null) {
  const root = join(board.team, "..");
  if (at !== COMPACT.warm && at !== usualOf(root, member) && !shortenOf(root, member, model, session).sizes.includes(at)) throw new Error(`${at / 1000}k is not one of the sizes for ${member}.`);
  saveShorten(board, member, at);
}

export function saveShorten(board: Board, member: string, at: number) {
  const usual = usualOf(join(board.team, ".."), member);
  board.updateLocal((l) => {
    const paseo = l.paseo as NonNullable<Saved["paseo"]>;
    const all = { ...paseo.shorten_at, [member]: at };
    if (at === usual) delete all[member];
    if (Object.keys(all).length) paseo.shorten_at = all;
    else delete paseo.shorten_at;
  });
}
