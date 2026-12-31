// Whether the user wrote these words in a member's chat. Taking another's words for the user's is the harm, so any doubt says no.
import type { PaseoApi } from "@getpaseo/client";
import { isOwnMessage, NOT_THE_USER } from "./instructions.ts";
import { saidIn } from "./team-rules.ts";
import { readPage } from "./timeline.ts";

/** A plainly typed message asks nothing and has no colon, quotation mark, quoted or fenced line, or talk of text from elsewhere. */
const NOT_TYPED = /[?？⁇⁈⁉‽؟︖﹖⸮:：﹕︓∶ː\p{Quotation_Mark}`´′″‴ʺˮ❛❜❝❞]|^\s*[>＞]|~~~|\b(forwarded|fwd|pasted?|pasting)\b|\b(from|by) (a|an|the|our|my) (customer|client|user)\b/imu;
/** An apostrophe in a word or at its end, which is no quotation mark. */
const APOSTROPHE = /(?<=\p{L})['’]/gu;
const plain = (text: string) => !NOT_TYPED.test(text.replace(APOSTROPHE, ""));

/** The words, plain themselves, stand in a plainly typed message of the user. */
const own = (text: string, words: string) => saidIn(text, words, true) !== undefined && plain(text) && plain(words);

const dayOf = (at: number) => new Date(at).toLocaleDateString("sv-SE");

/**
 * The user's newest message in this chat that says `words` itself, among the last 500 entries, and its day (YYYY-MM-DD); undefined where that is not certain.
 * `opening`: what the user typed to start the chat, which stands in its first message behind Capsule's text.
 */
export async function userMessage(paseo: PaseoApi, agentId: string, words: string, opening?: { words: string; at: string }): Promise<{ day: string; message: string } | undefined> {
  const page = await readPage(paseo.agents.ref(agentId).timeline, { direction: "tail", limit: 500 }).catch(() => null);
  const found = page?.entries.findLast(({ item }) => item.type === "user_message" && !NOT_THE_USER.test(item.text)
    && !isOwnMessage(item.messageId) && !isOwnMessage((item as { clientMessageId?: string }).clientMessageId) && own(item.text, words));
  const at = found ? Date.parse(found.timestamp) : NaN;
  if (!found && opening && own(opening.words, words)) return { day: dayOf(Date.parse(opening.at)), message: opening.words };
  return found?.item.type !== "user_message" || Number.isNaN(at) ? undefined : { day: dayOf(at), message: found.item.text };
}
