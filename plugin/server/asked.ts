// Whether the user's own words ask for a change of members that goes beyond their limits. Code cannot judge meaning,
// so this only says yes to a short, plain order in English that stands by itself; everything else gets the card.
import type { Kind } from "../shared/team.ts";

/** `unread`: no message, but that what the user wrote could not all be read. */
export type Said = { text: string; at: number; unread?: boolean };
/** A model that Paseo lists. */
export type Listed = { provider: string; providerName?: string; id: string; label: string };
/** The models of every provider Paseo knows. `unread`: some provider's could not be read. */
export type Models = { models: readonly Listed[]; unread: boolean };
/** A change of members that was made, for what of a message is used up or undone. */
export type Done = { at: string; action: string; member: string; kind?: string };
export type Change = {
  action: "add" | "change" | "activate"; member: string; kind?: Kind;
  /** provider/id. `mustName`: the change gives this model, or goes beyond the user's list with it. */
  model: string; mustName: boolean;
};

const UNSURE = /\b(no|not|never|none|nor|neither|without|stop|remove|delete|deactivate|drop|cancel|avoid|against|instead|rather|unless|if|whether|maybe|perhaps|might|may|could|would|should|can|shall|consider|thinking|think|wonder|later|yet|or|once|when|after|before|until|except|refuse|wait|said|says|wrote|writes|asked|told|example)\b|n['’]t\b|\bhold off\b/i;
/** A no anywhere in the message, before or after the order, may be about it. */
const NEGATED = /\b(no|nope|not|never|none|nor|neither|without|stop|cancel|forget|scratch)\b|n['’]t\b|\bhold off\b/i;
const TAKES_BACK = /^[\s"'“(*-]*(no\b|nope\b|not\b|don['’]?t\b|do not\b|never\b|actually\b|wait\b|scratch\b|cancel\b|forget\b|or\b|but\b|on second thought|just kidding)/i;
const order = (verbs: string) => new RegExp(`^(please,?\\s+)?((?:${verbs})\\b|(i|we) (need|want)\\b(?!\\s+to\\b))`, "i");
const ORDERS: Record<Change["action"], RegExp> = {
  add: order("add|hire|create|set up|spin up|start|bring in|include|get|make(?! sure)|give (me|us)"),
  change: order("change|switch|move|put|use|run|set|make(?! sure)|give|upgrade|downgrade"),
  activate: order("activate|reactivate|bring back|wake|turn on"),
};
/** Quote marks, ">", code, a heading, or a mail or ticket header: a message that holds one may hold somebody else's words. */
const PASTED = /["“”„«»「」『』`>]|(?<![\p{L}\p{N}])['‘]|~~~|^( {4}|\t)|^[ \t]*(#|[=-]{3})|^[ \t*_]*(from|to|cc|subject|sent|date|ticket|issue|priority|status|reporter|assignee|description|summary|re|fwd?)[ \t*_]*:|original message/imu;
const PASTED_LENGTH = 1000;
const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, both: 2 };
const KIND_NOUNS: [string, string][] = [["maker", "maker"], ["reviewer", "reviewer"], ["researcher", "researcher"], ["operator", "operator"], ["product (?:member|person)", "product"], ["(?:member|teammate|agent|seat|person|people)", ""]];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const plainModels = (s: string) => norm(s).replace(/\bclaude (?=(sonnet|opus|haiku|fable)\b)/g, "");
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NAMED = /\b(?:named|called|(?:call|name) (?:it|him|her|them))\s*[:,]?\s*([\p{L}\p{N}_-]+)/giu;

const flat = (s: string) => s.trim().replace(/\s+/g, " ").replace(/[‘’]/g, "'").replace(/[.!\s]+$/, "");

/** The first or last paragraph, or the whole message, that `quote` is all of; `after` is what follows it. */
function paragraphOf(message: string, quote: string) {
  const paragraphs = message.trim().split(/\n[ \t\r]*\n/);
  const at = [message, paragraphs[0], paragraphs.at(-1)!].findIndex((p) => flat(p) === flat(quote));
  if (at < 0) return;
  return { words: [message, paragraphs[0], paragraphs.at(-1)!][at].trim(), after: at === 1 ? paragraphs.slice(1).join("\n\n").trim() : "" };
}

/** The models `text` names, as the sets of listed models each name can stand for. A version or variant after a name makes it another one. */
function namedModels(text: string, listed: readonly Listed[]) {
  const hay = ` ${plainModels(text)} `;
  const hits: { from: number; to: number; models: Set<Listed> }[] = [];
  for (const m of listed) {
    for (const name of new Set([plainModels(m.id), plainModels(m.label)])) {
      if (name.length < 3 || !/[a-z]/.test(name)) continue;
      for (let at = hay.indexOf(` ${name} `); at >= 0; at = hay.indexOf(` ${name} `, at + 1)) {
        const to = at + name.length + 1;
        if (/^ \d/.test(hay.slice(to))) continue;
        const same = hits.find((h) => h.from === at && h.to === to);
        if (same) same.models.add(m);
        else hits.push({ from: at, to, models: new Set([m]) });
      }
    }
  }
  return hits.filter((h) => !hits.some((o) => o !== h && o.from <= h.from && o.to >= h.to && o.to - o.from > h.to - h.from));
}

/** These verbs order much besides a member: "get me the price of", "create a plan for", "include in the proposal". */
const LOOSE = /^(please,?\s+)?(include|get|create|start|give)\b/i;

/** Whether such a verb is followed by the member at once, and, for an addition, by nothing but its model and provider. */
function plainlyOrdered(words: string, change: Change, listed: readonly Listed[]) {
  let first = ` ${plainModels(words.split(/[.!;]+(?=\s|$)|\n/)[0])} `;
  if (change.action !== "add") return new RegExp(`^ (please )?give (me |us )?${norm(change.member)} `).test(first);
  const names = [...listed.flatMap((m) => [m.id, m.label, m.provider, m.providerName ?? ""]), "Claude Code", "Claude", "Copilot"].map(plainModels).filter(Boolean);
  for (const name of names.sort((a, b) => b.length - a.length)) first = first.replaceAll(` ${name} `, " ");
  const member = [...KIND_NOUNS.map(([noun]) => `${noun}s?`), norm(change.member)].join("|");
  return new RegExp(`^ (please )?(include|get|create|start|give)( me| us)?( (a|an|another|new|more|\\d|${Object.keys(NUMBERS).join("|")}))* (${member})( (on|with|using|and))* $`).test(first);
}

function providersNamed(text: string, listed: readonly Listed[]) {
  const t = text.toLowerCase(), found = new Set<string>();
  if (/\bclaude code\b|\bclaude\/|\b(on|via|using|with) claude\b(?!\s+(sonnet|opus|haiku|fable)\b)/.test(t)) found.add("claude");
  if (/\bcopilot\b/.test(t)) found.add("copilot");
  for (const m of listed) {
    if (m.provider === "claude" || m.provider === "copilot") continue;
    if ([m.provider, m.providerName].some((n) => n && new RegExp(`\\b${escaped(n.toLowerCase())}\\b`).test(t))) found.add(m.provider);
  }
  return found;
}

function modelProblem(words: string, change: Change, listed: readonly Listed[]): string | undefined {
  const [provider, ...rest] = change.model.split("/"), id = rest.join("/");
  const hits = namedModels(words, listed);
  if (!change.mustName && !hits.length) return;
  if (!hits.length) return "it names no model that Paseo lists";
  const sets = new Set(hits.map((h) => [...h.models].map((m) => `${m.provider}/${m.id}`).sort().join()));
  if (sets.size !== 1) return "it names more than one model";
  const named = providersNamed(words, listed);
  if (named.size > 1) return "it names more than one provider";
  const fits = [...hits[0].models].filter((m) => !named.size || named.has(m.provider));
  if (new Set(fits.map((m) => m.provider)).size > 1) return "that model is offered by more than one provider and it names none";
  if (!fits.some((m) => m.provider === provider && m.id === id)) return `it names another model than ${change.model}`;
}

/** The members a sentence asks for, by what it calls them ("" for member), each with how many; null if it says a number that cannot be told. */
function asksFor(quote: string, member: string): Map<string, number> | null {
  const text = quote.toLowerCase(), found = new Map<string, number>(), mentions = new Map<string, number>();
  const nouns: [string, string][] = [...KIND_NOUNS];
  if (!KIND_NOUNS.some(([, kind]) => kind === member)) nouns.push([escaped(member).replace(/-/g, "[- ]"), `=${member}`]);
  for (const [noun, key] of nouns) {
    for (const m of text.matchAll(new RegExp(`(?<![\\w-])${noun}(s?)(?![\\w-])`, "g"))) {
      mentions.set(key, (mentions.get(key) ?? 0) + 1);
      const before = text.slice(0, m.index).split(/[,;:.]/).at(-1)!.trim().split(/\s+/).slice(-3);
      const number = before.map((w) => NUMBERS[w] ?? (/^\d$/.test(w) ? Number(w) : undefined)).find((n) => n !== undefined);
      const one = before.some((w) => ["a", "an", "another"].includes(w));
      // "the reviewer" is one that there is already.
      if (number === undefined && !one && !before.includes("new") && /^(the|our|my|this|that)$/.test(before.at(-1) ?? "")) continue;
      if (number === undefined && m[1]) return null;
      found.set(key, (found.get(key) ?? 0) + (number ?? 1));
    }
  }
  // A kind or "member" said twice, or both, may be one seat said again. A name beside them is.
  const nounsSaid = [...mentions].filter(([key]) => !key.startsWith("="));
  if (nounsSaid.some(([, n]) => n > 1) || (mentions.has("") && nounsSaid.length > 1)) return null;
  const name = `=${member}`;
  if (nounsSaid.length) found.delete(name);
  else if (found.has(name)) found.set(name, 1);
  return found;
}

const time = (at: string) => Date.parse(at) || 0;

/**
 * The words by which the user ordered this change, or why their words do not settle it. `messages`: what the user wrote, oldest first; only the newest counts.
 * `done`: the changes of members so far. `refused`: when the user last said no about this member.
 */
export function askedFor(messages: readonly Said[], quote: string, change: Change, listed: Models | undefined, done: readonly Done[], refused?: number): { words: string } | { why: string } {
  const message = messages.at(-1), found = message && paragraphOf(message.text, quote);
  if (!message || !found) return { why: "it is not the whole of the newest message the user wrote to you, or its whole first or last paragraph" };
  if (message.text.length > PASTED_LENGTH || PASTED.test(message.text)) return { why: "the message may hold pasted text" };
  const { words, after } = found;
  if (/[?？]/.test(words)) return { why: "it is part of a question" };
  if (!ORDERS[change.action].test(words)) return { why: `it does not start as an order to ${change.action} a member` };
  if (UNSURE.test(words) || NEGATED.test(message.text) || TAKES_BACK.test(after)) return { why: "what stands there can also mean no, or not yet" };
  if (change.action === "add" && [...words.matchAll(NAMED)].some((m) => m[1].toLowerCase() !== change.member.toLowerCase())) return { why: "it gives the member another name" };

  if (!listed || listed.unread) return { why: "Paseo could not list the models of every provider" };
  if (LOOSE.test(words) && !plainlyOrdered(words, change, listed.models)) return { why: "it may ask for something other than the member itself" };
  const model = modelProblem(words, change, listed.models);
  if (model) return { why: model };

  const since = done.filter((d) => time(d.at) > message.at);
  if (since.some((d) => d.action === "deactivate")) return { why: "a member was deactivated after it was written" };
  if (refused !== undefined && refused >= message.at) return { why: "the user said no to this after it was written" };
  if (change.action === "add") {
    const asked = asksFor(words, change.member);
    if (!asked) return { why: "it does not say how many members" };
    const own = asked.has(`=${change.member}`) ? `=${change.member}` : change.kind && asked.has(change.kind) ? change.kind : asked.has("") ? "" : undefined;
    if (own === undefined) return { why: `it does not ask for a member like ${change.member}` };
    const added = since.filter((d) => d.action === "add");
    const all = [...asked.values()].reduce((a, b) => a + b, 0);
    if (added.length >= all || (own && !own.startsWith("=") && added.filter((d) => d.kind === own).length >= asked.get(own)!)) return { why: "the members it asks for were added already" };
  } else {
    if (!new RegExp(`(?<![\\w-])${escaped(change.member).replace(/-/g, "[- ]")}(?![\\w-])`, "i").test(words)) return { why: `it does not name ${change.member}` };
    if (since.some((d) => d.member === change.member)) return { why: `${change.member} was changed after it was written` };
  }
  return { words };
}
