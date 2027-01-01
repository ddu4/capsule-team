// "Shorten chat at": the size the user chose for a member, as `paseo.shorten_at` in team.local.json. Missing means the usual one.
import { join } from "node:path";
import type { PaseoAgent } from "@getpaseo/client";
import { CLAUDE_MARGIN, CLAUDE_USUAL, claudeShortenAt, claudeWindow, COMPACT, OWN_SHORTEN, SHORTEN, shortenAt, usualSize } from "../shared/team.ts";
import { ownAutoCompact } from "./claude-settings.ts";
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

/** A member's kind; undefined where team.toml cannot be read. */
function kindOf(root: string, member: string): string | undefined {
  try {
    return new Board(root).seats().find((s) => s.name === member)?.kind;
  } catch {
    return undefined;
  }
}
const usualOf = (root: string, member: string) => usualSize(kindOf(root, member));

function read(root: string, member: string, model: string | null | undefined, session?: string | null) {
  const local = readJson<Saved>(join(root, ".team", "team.local.json"), {});
  const of = local?.copies?.[member]?.of ?? member;
  const sizes = readJson<Record<string, Size>>(join(root, ".team", "run", "context.json"), {});
  const chat = session ? chatOf(session) : undefined;
  return { of, saved: local?.paseo?.shorten_at?.[of], chat, window: model ? windowFor(sizes ?? {}, member, model, chat) : null };
}

/**
 * A Claude member: `at` is where Claude Code shortens its chat, and `claude.window` what it is told, or null for nothing.
 * The other fields of `claude` say what the card must add: the user's own settings can decide instead.
 */
export function claudeShortenOf(root: string, member: string, model: string | null | undefined, session?: string | null) {
  const { of, saved, window } = read(root, member, model, session);
  const found = claudeShortenAt(saved, window, kindOf(root, of));
  const mine = ownAutoCompact(root, model);
  const yours = mine.window === undefined ? undefined : mine.window - CLAUDE_MARGIN;
  const leave = saved === OWN_SHORTEN;
  // Without a choice on the card, a smaller size of the user's own setting stays.
  const kept = !leave && found.saved === null && yours !== undefined && yours < found.at;
  // A size under another name of the model is sent: Claude Code may not see it.
  const send = leave ? null : kept ? (mine.byName ? mine.window! : null) : claudeWindow(found.at);
  return {
    ...found, at: kept ? yours : found.at, window,
    claude: { window: send, ...(leave ? { own: true } : {}), ...(kept ? { yours } : {}), ...(send && yours !== undefined && yours > found.at ? { larger: true } : {}), ...(mine.env ? { env: true } : {}), ...(mine.off ? { off: true } : {}) },
  };
}

/** What applies to a member on `model` now, in the chat of `session`. The window counts only if it was recorded for that model. A copy takes what was chosen for its member. */
export function shortenOf(root: string, member: string, model: string | null | undefined, session?: string | null) {
  const { saved, chat, window } = read(root, member, model, session);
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

/**
 * A choice made on the card. The usual size is always allowed; for a Copilot member it takes the setting away, and so is 120k.
 * A Claude member's choice is always kept: it counts also against a smaller size in the user's own settings.
 */
export function chooseShorten(board: Board, member: string, at: number | typeof OWN_SHORTEN, model: string | null | undefined, session?: string | null, provider?: string) {
  const root = join(board.team, ".."), claude = provider === "claude";
  const fits = at === OWN_SHORTEN ? claude
    : claude ? at === CLAUDE_USUAL || claudeShortenOf(root, member, model, session).sizes.includes(at)
    : at === COMPACT.warm || at === usualOf(root, member) || shortenOf(root, member, model, session).sizes.includes(at);
  if (!fits) throw new Error(`${at === OWN_SHORTEN ? "That" : `${at / 1000}k`} is not one of the sizes for ${member}.`);
  saveShorten(board, member, at, claude);
}

export function saveShorten(board: Board, member: string, at: number | typeof OWN_SHORTEN, always = false) {
  const usual = usualOf(join(board.team, ".."), member);
  board.updateLocal((l) => {
    const paseo = l.paseo as NonNullable<Saved["paseo"]>;
    const all = { ...paseo.shorten_at, [member]: at };
    if (!always && at === usual) delete all[member];
    if (Object.keys(all).length) paseo.shorten_at = all;
    else delete paseo.shorten_at;
  });
}
