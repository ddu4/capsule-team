import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SCREEN = "team";
/** The plugin's id, and the key of a member's { root, role, seat } in its agent metadata. */
export const IDENTITY = "capsule-team";
/** An earlier id of the plugin: a member made under it carries only this key, and a copy installed under it may still be on. */
export const EARLIER_ID = "capsule-v2";
/**
 * When a member is compacted before it is woken, in tokens of its context.
 * coldCheap is for members that already run on the compaction model: waking one cold costs about as much as compacting it (1.1 and 1.3 AIU at 87k),
 * so below this a short task only loses detail.
 * tooLarge: what is left for Luna where its window is not known: it takes at most `window` in Paseo's usual chat, and other models count the same text higher.
 * Where the chat's log says what Luna takes there (872k with the long window), the same share of that applies.
 * longWindow: what Luna takes in a chat with the long context setting, for one it has not run in yet.
 */
export const COMPACT = { model: "gpt-6-luna", cold: 50_000, coldCheap: 120_000, warm: 120_000, tooLarge: 250_000, window: 272_000, longWindow: 872_000,
  /** A warm chat is shortened again only once it is this much larger than what its last compaction left. */ grown: 20_000 } as const;
/** What the user can choose for "Shorten chat at". COMPACT.warm is the usual one. */
export const SHORTEN = [60_000, 80_000, COMPACT.warm, 160_000, 200_000, 300_000, 400_000] as const;
/** The usual size of a member by its kind. The product member talks a plan through over many messages with the user, so it keeps more. */
export const usualSize = (kind?: string): number => (kind === "product" ? 200_000 : COMPACT.warm);
/** Sizes up to here stay under COMPACT.tooLarge; larger ones need a Luna that is known to take them in that chat. */
export const ANY_LUNA = 200_000;
/**
 * The warm limit of one member, and the sizes that fit its model: a known window keeps a fifth free, an unknown one allows up to 120k.
 * Above ANY_LUNA a size must also be under `luna`, the most Luna takes in this chat.
 * A saved size that does not fit gives the next lower one that does. With nothing saved, or no size at all, the usual one applies;
 * a usual one above 120k gives the next lower one that fits, but never less than 120k.
 */
export function shortenAt(saved: unknown, window: number | null, luna = Infinity, usual: number = COMPACT.warm): { at: number; saved: number | null; sizes: number[] } {
  const sizes: number[] = SHORTEN.filter((s) => (window ? s <= window * 0.8 && (s <= ANY_LUNA || s < luna) : s <= COMPACT.warm));
  const chosen = typeof saved === "number" && saved > 0 ? saved : null;
  return { at: chosen === null ? sizes.findLast((s) => s > COMPACT.warm && s <= usual) ?? COMPACT.warm : sizes.findLast((s) => s <= chosen) ?? sizes[0] ?? SHORTEN[0], saved: chosen, sizes };
}
/**
 * "Shorten chat at" of a Claude member. Claude Code shortens its chats itself: Capsule gives it a window, and it starts CLAUDE_MARGIN
 * below that (seen live: a window of 100000 shortens at 67k to 69k). A window under CLAUDE_MIN_WINDOW it ignores without a word.
 */
export const CLAUDE_SHORTEN = [80_000, COMPACT.warm, 160_000, 200_000, 300_000, 400_000] as const;
export const CLAUDE_USUAL = 160_000;
export const CLAUDE_MARGIN = 33_000;
export const CLAUDE_MIN_WINDOW = 100_000;
export const claudeWindow = (at: number) => Math.max(CLAUDE_MIN_WINDOW, at + CLAUDE_MARGIN);
/** The saved choice "Leave it to Claude Code". Where a number is expected, it reads as no choice. */
export const OWN_SHORTEN = "own";
/** Like shortenAt. An unknown window allows up to CLAUDE_USUAL. */
export function claudeShortenAt(saved: unknown, window: number | null, kind?: string): { at: number; saved: number | null; sizes: number[]; usual: number } {
  const sizes: number[] = CLAUDE_SHORTEN.filter((s) => s <= (window ? window * 0.8 : CLAUDE_USUAL));
  const usual = sizes.findLast((s) => s <= (kind === "product" ? 200_000 : CLAUDE_USUAL)) ?? CLAUDE_USUAL;
  const chosen = typeof saved === "number" && saved > 0 ? saved : null;
  return { at: chosen === null ? usual : sizes.findLast((s) => s <= chosen) ?? sizes[0] ?? CLAUDE_SHORTEN[0], saved: chosen, sizes, usual };
}
/** What a Codex member gets checked, as seen in live runs. */
export const CODEX_UNCHECKED = "Capsule's rules do not check what a Codex member does. In Auto-review nothing reaches Capsule, pushes included. In the other modes you are asked only about what Codex's sandbox stops, and you answer in its chat.";
export const TOOL_NAMES = ["assign", "report", "close", "lookup", "rule", "team_skill", "staff", "ask", "bring", "needs_user", "decide"] as const;

const workspace = z.object({ workspaceId: z.string().min(1) });
/** By job, the skill Capsule ships for it. It does the job while the team has chosen nothing else. */
export const BUILT_INS: Readonly<Record<string, string>> = { "decide-after-review": "decide-after-review", unblock: "act-on-signals", "staff-team": "staff-team", "clone-member": "clone-member", "agree-on-goal": "agree-on-goal", "check-finished": "check-finished" };

export const SEAT_NAME = /^[a-z][a-z0-9-]{1,40}$/;

/** Ready-made kinds of member. A kind only fills in a name (its own) and the line "what it is for". A member without one started empty. */
export const KINDS = {
  maker: "Does the work in its part: ask how it was made and why",
  reviewer: "Checks others' work: ask what is wrong or risky in it",
  researcher: "Finds out and compares: ask about facts, sources and options",
  operator: "Runs and watches ongoing things: ask how they are doing",
  product: "Plans what to build and why, with the user and any customers: ask about it",
} as const;
export type Kind = keyof typeof KINDS;
/** What a kind that needs no folders answers for, until the user says otherwise. A maker has none: it needs folders to change. */
export const KIND_SUBJECTS: Partial<Record<Kind, string>> = { reviewer: "Reviewing the team's work", researcher: "Research for the team", operator: "Running ongoing things", product: "Customers" };

/** A notice about a new member as the user reads it: the model by its name on screen, folder patterns in words. The stored line keeps both as written. */
export const staffedLine = (line: string, label: (model: string) => string | undefined) =>
  line.replace(/\b((?:You|The supervisor) added [a-z0-9-]+ on )([^\s,]+)(, for )([^:]*)/, (_, head: string, model: string, mid: string, part: string) => {
    const folders = part.replace(/(^|[ (])(!?)(?:([^\s,()!]+)\/)?\*\*(?=$|[\s,)])/g, (_m, before: string, not: string, dir?: string) => `${before}${not ? "not " : ""}${dir ? `the ${dir} folder` : "all files"}`);
    return `${head}${label(model) ?? model.split("/").pop()}${mid}${folders}`;
  });

/** A seat's `about` in team.toml: one line, cut here. Empty means none. */
export const ABOUT_MAX = 80;
// Controls and lone surrogates are not valid in a TOML string; the cut counts code points, so an emoji is never split.
const UNSAFE = /[\u0000-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
export const aboutText = (v: unknown) => {
  if (typeof v !== "string") return "";
  let out = "";
  // The budget is 80 UTF-16 units, as for ASCII, and a code point is never split.
  for (const c of v.trim().replace(/\s+/g, " ").replace(UNSAFE, "")) { if (out.length + c.length > ABOUT_MAX) break; out += c; }
  return out.trim();
};
/** What the Create screen offers, from the seat's folders alone. Excluded paths (`!x`) are named as excluded; with nothing included it offers nothing. */
export const suggestAbout = (owns: readonly string[]) => {
  const name = (o: string) => (o === "**" ? "everything" : o.replace(/\/?\*\*$/, ""));
  const keep = owns.filter((o) => !o.startsWith("!")).map(name).filter(Boolean);
  if (!keep.length) return "";
  const out = owns.filter((o) => o.startsWith("!")).map((o) => name(o.slice(1))).filter(Boolean);
  const list = `${keep.join(", ")}${out.length ? ` except ${out.join(", ")}` : ""}`;
  const chars = Array.from(list);
  return aboutText(`${chars.length > 50 ? `${chars.slice(0, 49).join("")}…` : list}: ask about these files`);
};

export const kindNames = Object.keys(KINDS) as [Kind, ...Kind[]];
export const seatPlan = z.object({
  name: z.string().regex(SEAT_NAME), owns: z.array(z.string().min(1)).max(40), model: z.string().min(1), about: z.string().max(500).optional(),
  subject: z.string().max(500).optional(), kind: z.enum(kindNames).optional(), skills: z.array(z.string().min(1)).max(20).optional(),
});
export type SeatPlan = z.infer<typeof seatPlan>;

export const suggestion = z.object({
  root: z.string(),
  name: z.string(),
  /** Why a team cannot be created here, or null. */
  blocked: z.string().nullable(),
  /** The folder's own Capsule team, where it can be opened. */ existing: z.object({ workspaceId: z.string(), name: z.string() }).optional(),
  seats: z.array(z.object({ name: z.string(), owns: z.array(z.string()), files: z.number(), why: z.string() })),
  unowned: z.array(z.string()),
  /** The user's own skills, which a member can be given. Missing from an older server part. */ skills: z.array(z.string()).optional(),
});
export type Suggestion = z.infer<typeof suggestion>;
export const suggestTeam = defineRpc({ name: "team.suggest", input: workspace, output: suggestion });

/** `allow`: a waiting request (its `requestId`) whose `always` holds from now on. `takeBack`: the key of one that ends. */
export const setStanding = defineRpc({ name: "team.standing", input: workspace.extend({ allow: z.string().optional(), takeBack: z.string().optional() }), output: z.object({}) });

export const createTeam = defineRpc({
  name: "team.create",
  input: workspace.extend({
    name: z.string().min(1).max(60), /** What the team is for. */ goal: z.string().min(1).max(4000), supervisorModel: z.string().min(1),
    /** What the supervisor does first. Empty: it says it is ready and waits. Missing: it starts on the goal. */ first: z.string().max(4000).optional(),
    seats: z.array(seatPlan).max(12),
    /** How many active members, and which models, the supervisor may give the team without asking. */
    limits: z.object({ members: z.number().int().min(0).max(40).optional(), models: z.array(z.string().min(1)).min(1).optional() }).optional(),
    /** Provider modes the user picked and confirmed, by member ("supervisor" or a seat's name). Not part of a seat's plan, which agents' tools share. */
    permissions: z.record(z.string(), z.string().min(1)).optional(),
  }),
  output: z.object({ supervisorId: z.string() }),
});

export const pendingRequest = z.object({
  id: z.string(), requestId: z.string(), agentId: z.string(), member: z.string(),
  /** What it does ("wants to run git push"), everything it touches uncut, and why it waits for the user ("sends work to a remote (git push)"). */
  title: z.string(), what: z.string(), reason: z.string(), since: z.number(),
  /** Can be answered with a plain allow or deny. Questions and plans need the chat. */
  simple: z.boolean(),
  /** What the user can allow for good instead, in words that follow "Always allow". */
  always: z.string().nullable(),
  /** Why the supervisor left it to the user. */
  passed: z.string().optional(),
  /** The team lets the supervisor decide: a denial does not say who denied. */
  neutral: z.boolean().optional(),
});
export type PendingRequest = z.infer<typeof pendingRequest>;
export const GO_ON = " Continue without it if you can; if you cannot, say what you need. Do not try the same thing another way.";
export const denial = (reason: string, hint?: string) => `This was denied. It needed approval because it ${reason}.${hint ? ` ${hint}` : ""}${GO_ON}`;
/** What a Claude member reads as the result of a call that the user denied on the card. */
export const denialFor = (reason: string, neutral?: boolean) => (neutral ? denial(reason) : `The user denied it. It needed approval because it ${reason}.${GO_ON}`);

/** One question that a member asked another for this assignment, and what became of it. */
export const exchange = z.object({ id: z.string(), from: z.string(), to: z.string(), question: z.string(), state: z.enum(["waiting", "answered", "supervisor", "withdrawn"]), answer: z.string().optional(), /** Why it went to the supervisor. */ why: z.string().optional() });
export type Exchange = z.infer<typeof exchange>;
/** A number of the Metrics page. Without a value `why` says why it is not known; with one it may say since when it counts. */
export const figure = z.object({ value: z.number().nullable(), why: z.string().optional() });
export type Figure = z.infer<typeof figure>;

/** Cost in AIU and working time in ms. */
const spent = z.object({ aiu: figure, workedMs: figure, usd: figure.optional(), /** A review or check of the job is in both. */ reviews: z.boolean().optional() });

const assignment = z.object({ id: z.string(), type: z.string(), seat: z.string(), summary: z.string(), status: z.string(), links: z.string(), revision: z.number(), /** Missing when nothing was asked. */ questions: z.array(exchange).optional(),
  /** Of a finished job, with its reviews. */ spent: spent.optional(),
  /** Done by a clone that is gone: whose, and its chat if Paseo still has it. */ clone: z.object({ of: z.string(), chat: z.string().optional() }).optional() });
export type Assignment = z.infer<typeof assignment>;

export const compaction = z.object({
  at: z.string(), reason: z.enum(["expired", "large", "asked"]), compacted: z.boolean(), error: z.string().nullable(),
  /** before: the member's own count. after: Copilot's estimate, without tool definitions. */
  before: z.number(), after: z.number().nullable(), aiu: z.number(), seconds: z.number(),
  /** The first call and the whole first turn afterwards. */
  first: z.object({ input: z.number(), aiu: z.number(), calls: z.number(), turn_aiu: z.number() }).nullable(),
});
export type Compaction = z.infer<typeof compaction>;

/** silent: stopped without a report. stuck: its messages or a request wait too long. */
export const trouble = z.object({ kind: z.enum(["silent", "stuck"]), text: z.string() });
export type Trouble = z.infer<typeof trouble>;

const sight = z.enum(["auto", "no-rules", "untested", "mode", "switched", "unknown"]);
/** Why a member can act without Capsule seeing it: Auto Accept, a Claude chat without the start options, a provider not tried, a mode the user picked, or a chat that reports no mode. */
export type Sight = z.infer<typeof sight>;
const providerMode = z.object({ mode: z.string(), label: z.string() });

const member = z.object({
  name: z.string(), role: z.enum(["supervisor", "seat"]), owns: z.array(z.string()), /** Said only for the kind that owns no folders. */ kind: z.literal("product").optional(), /** A seat's one line from team.toml; missing from an older server part. */ about: z.string().optional(), agentId: z.string().nullable(),
  status: z.enum(["not started", "starting", "working", "compacting", "idle", "resting", "error", "archived", "inactive"]),
  /** The agent's live provider, model and mode; the planned model before it starts. */
  model: z.string(), mode: z.string().nullable(), autoAccept: z.boolean(),
  contextUsed: z.number().nullable(), contextMax: z.number().nullable(), knowledge: z.number(),
  /** Missing where Capsule sees what the member does, and from an older server part. */ sight: sight.optional(),
  /** Missing where Capsule's rules hold and nothing is open. `chosen`: the provider mode the user picked; `pending`: its chat is not switched yet; `ask`: a mode seen in Paseo, for "Was that you?". */
  permissions: z.object({ chosen: providerMode.optional(), pending: z.boolean().optional(), failed: z.boolean().optional(), ask: providerMode.optional() }).optional(),
  /** The cache Copilot recorded has run out; said only for a size where that matters. Missing from an older server part. */ cacheExpired: z.boolean().optional(),
  /** "Shorten chat at": see shortenOf. Missing from an older server part, and for an inactive member. */ shorten: z.object({ at: z.number(), saved: z.number().nullable(), sizes: z.array(z.number()),
    /** The usual size of this member; missing from an older server part, which knows only one. */ usual: z.number().optional(),
    /** The window the shares are of; null while it is not known. */ window: z.number().nullable().optional(),
    /** Set where Luna, not the member's window, leaves larger sizes out: what Luna takes in this chat, or null while nothing says. */ luna: z.number().nullable().optional(),
    /** A Claude member, whose chat Claude Code shortens itself. `window`: what it is told, or null. `own`: left to Claude Code. `yours`: a smaller size of the user's own setting applies. */
    claude: z.object({ window: z.number().nullable(), own: z.boolean().optional(), yours: z.number().optional(), larger: z.boolean().optional(), env: z.boolean().optional(), off: z.boolean().optional(),
      /** The chat does not have it yet. */ waits: z.boolean().optional() }).optional() }).optional(),
  lastCompaction: compaction.nullable(), /** Why its messages are waiting. */ held: z.string().nullable(), trouble: z.array(trouble),
  /** The budget keeps the team stopped and work for this member waits for it. */ budgetWaits: z.boolean().optional(),
  /** The budget keeps the team stopped and the supervisor has still to check what this member reported. */ checkWaits: z.boolean().optional(),
  /** They changed, and its next message brings them. */ newInstructions: z.boolean(),
  /** The rest is missing from an older server part. `subject` and `skills` are a seat's. */
  subject: z.string().optional(), skills: z.array(z.string()).optional(),
  /** What a member that is being deactivated still waits for. */ deactivating: z.string().optional(),
  /** When it became inactive, if that was recorded. */ inactiveSince: z.string().optional(),
  /** A temporary copy of a member, for one assignment. */ copy: z.object({ of: z.string(), assignment: z.string() }).optional(),
  /** A seat that may bring in work. Missing for a clone, and from an older server part. */ brings_work: z.boolean().optional(),
  /** Its chat does not yet follow that setting. */ brings_work_due: z.boolean().optional(),
});
export type Member = z.infer<typeof member>;

/** The status of an assignment that has not started: it waits for others. */
export const isWaiting = (status: string) => /^waiting\b/.test(status);
export const waitingStatus = (after: readonly string[]) => (after.length ? `waiting for ${after.join(", ")}` : "waiting for its member's chat to be reopened");

/** The name of a clone (stored and in code: a "copy"): "builder-clone1". "builder-copy1" and "builder-copy-1" count too. */
export const COPY_NAME = /^(.+)-(?:clone|copy-?)(\d+)$/;
/** A clone's name as people read it: "builder, clone 1". `of` is the member as it is called, where the clone's name shortens it. */
export const copyLabel = (name: string, of?: string) => name.replace(COPY_NAME, (_, stem: string, n: string) => `${of ?? stem}, clone ${n}`);
/** A member whose own name looks like a copy's keeps it. */
export const memberLabel = (m: Pick<Member, "name" | "copy">) => (m.copy ? copyLabel(m.name, m.copy.of) : m.name);
/** What stays the user's to answer when the supervisor answers the rest. Every reason in `server/danger.ts` that goes to the user names one of these. */
export const USER_DECIDES = {
  production: "a change of production",
  secrets: "secrets, passwords and access rights",
  delete: "deleting for good, or changing anything outside the project",
  money: "money and publishing",
  admin: "administrator commands that may change something, and changes to services, accounts, the firewall or disks",
  push: "a force push and .github/",
  own: "your own Paseo and git settings",
  team: "the team's settings and rules",
  unclear: "questions, and requests that Capsule could not check or cannot allow just once",
} as const;

/** The same from a name alone; `members` says who is one and what it copies. A copy that has ended is told by its name. */
export const shownName = (name: string, members: readonly Pick<Member, "name" | "copy">[] = []) => { const m = members.find((x) => x.name === name); return m ? memberLabel(m) : copyLabel(name); };

/** A Claude member's chat is about 47k after compaction, so below this there is little to save. */
export const CLAUDE_COMPACT_AT = 80_000;
/** As a compaction's `error`: Capsule could not look, so it claims neither way. */
export const COMPACTION_NOT_KNOWN = "Capsule could not read the chat, so it does not know whether it was compacted. The chat itself shows it.";
export const COMPACTION_MAY_RUN = "Capsule could not take /compact back, so it may still run.";
/** Whether a member's row has the Compact button, an open request aside. */
export const canCompact = (m: Pick<Member, "model" | "status" | "held" | "contextUsed" | "cacheExpired" | "shorten">) => !m.held && (m.status === "idle" || m.status === "resting")
  && (m.model.startsWith("claude/") ? (m.contextUsed ?? 0) >= CLAUDE_COMPACT_AT : m.model.startsWith("copilot/") && offersCompact(m));
/** Whether a member's chat is large enough for the button on Copilot. */
export const offersCompact = (m: Pick<Member, "contextUsed" | "cacheExpired" | "shorten">) => (m.contextUsed ?? 0) >= (m.shorten?.at ?? COMPACT.warm) || (!!m.cacheExpired && (m.contextUsed ?? 0) >= COMPACT.cold);

/** Two seats, the problems where the part of one was in the way of the other, and how many assignments they had. `unrecorded` ones began before causes were kept. */
export const boundary = z.object({
  seats: z.array(z.string()), assignments: z.number(), unrecorded: z.number(),
  problems: z.array(z.object({ assignment: z.string(), at: z.string(), seat: z.string(), other: z.string(), said: z.array(z.object({ by: z.string(), line: z.string() })) })),
});
export type Boundary = z.infer<typeof boundary>;

/** What was approved automatically: how many, and those worth a look (see server/audit.ts), newest first (the latest 100 of `worth`). */
export const audit = z.object({ approved: z.number(), worth: z.number(), rows: z.array(z.object({ at: z.string(), member: z.string(), title: z.string(), what: z.string(), reason: z.string() })) });
export type Audit = z.infer<typeof audit>;

/** What the user allowed the team for good. */
export const standing = z.object({ key: z.string(), text: z.string(), at: z.string() });
export type Standing = z.infer<typeof standing>;

/** A request that the supervisor decided or passed on. */
export const judgedRow = z.object({ at: z.string(), member: z.string(), what: z.string(), answer: z.string(), why: z.string() });
export type Judged = z.infer<typeof judgedRow>;

/** One review or check of an assignment, and a request to skip one that waits for the user's answer (`request` is what the answer must carry). */
export const gateLine = z.object({ assignment: z.string(), title: z.string(), kind: z.enum(["review", "check"]), seat: z.string(), commit: z.string(), state: z.enum(["waiting", "passed", "findings", "skipped", "decide", "settled"]), /** Said instead of the state's name. */ text: z.string().optional() });
export const skipRequest = z.object({ assignment: z.string(), title: z.string(), request: z.string(), why: z.string(), at: z.string(), needs: z.string() });
/** A trigger that waits for the user's yes. `request` is what the answer must carry. */
export const triggerRequest = z.object({ request: z.string(), name: z.string(), watches: z.string(), every: z.number(), alert: z.string().optional(), urgent: z.array(z.string()), found: z.string(), why: z.string(), command: z.string(), at: z.string(), /** Who would get the events, and who Allow also lets bring in work. */ to: z.string().optional(), grant: z.string().optional(), /** What was asked for; missing from an older server part. */ action: z.enum(["test", "add", "change", "on"]).optional(), /** The trigger is off by itself, and a yes leaves it so. */ staysOff: z.boolean().optional(), /** Checking is off and Allow switches it on. `also`: the other triggers that then run again. */ switchOn: z.object({ also: z.array(z.string()) }).optional() });
export type TriggerRequest = z.infer<typeof triggerRequest>;

/** A trigger card's words. What it is for comes from the request; only `switchOn` says anything about the switch. `rhythm` is empty for a one-time test. */
export function triggerCardWords(r: TriggerRequest) {
  const what = r.watches || r.name, on = r.switchOn, test = r.action === "test";
  const grantOnly = !on && !test && !r.why && !!r.grant;
  const title = on ? `Switch on "Check for new events" and ${test ? "test" : r.staysOff ? "change" : "watch"} this? ${what}`
    : grantOnly ? `Let ${r.grant} bring in work?` : `${test ? "Test this once" : r.staysOff ? "Change this" : "Watch this"}? ${what}`;
  const does = test ? "The command below runs once to test it, and nothing is saved." : r.staysOff ? "The change to the command below is saved, and this trigger stays off." : on ? `Then the command below runs every ${r.every} min.` : "";
  return {
    title, what: grantOnly ? what : "",
    does: on ? `Allow switches on "Check for new events" for this team. ${does} If the command fails, the switch stays off.` : does,
    also: on?.also.length ? `These also run again: ${on.also.join(", ")}.` : "",
    rhythm: test ? "" : `Every ${r.every} min${r.alert ? `, ${r.alert}` : ""}. ${r.urgent.length ? `Urgent: ${r.urgent.join(", ")}.` : "Nothing is urgent."}`,
    receiver: test || !r.to ? "" : r.grant ? `${r.grant} gets these events and can close them. Allow also switches on "May bring in work" for ${r.grant}.` : `${r.to} gets these events.`,
  };
}
/** Changes of members that wait for one answer. `request` is what the answer must carry: it changes with what the card shows. */
export const staffCard = z.object({
  request: z.string(), at: z.string(), /** Active members after this, and the user's limit. */ members: z.number(), allowed: z.number(), /** Models named that the user has not allowed. */ unallowed: z.array(z.string()), /** Of those, the ones the team already uses through another provider. */ otherProvider: z.array(z.string()).optional(),
  items: z.array(z.object({ action: z.string(), member: z.string(), model: z.string().optional(), /** Whether it may bring in outside work, if the change says. */ brings: z.boolean().optional(), reason: z.string(), details: z.array(z.string()) })),
});
export type StaffCard = z.infer<typeof staffCard>;
export type GateLine = z.infer<typeof gateLine>;
export type SkipRequest = z.infer<typeof skipRequest>;

/** The team page for the user, by heading; `left` counts what did not fit. */
export const teamPage = z.object({ groups: z.array(z.object({ title: z.string(), lines: z.array(z.string()) })), left: z.number() });
export type TeamPage = z.infer<typeof teamPage>;

/** What the Tracking page lists, by part; `problem` when the saved knowledge could not be read. `sources` go with `lines`, and are missing from an older server part. */
export const knows = z.object({ groups: z.array(z.object({ title: z.string(), lines: z.array(z.string()), sources: z.array(z.string()).optional() })), problem: z.string().optional() });
export type Knows = z.infer<typeof knows>;

export const trackedKind = (title: string) => (title === "Backlog" ? "backlog" : title === "Your decisions" || title === "The user's decisions" ? "yours" : title === "Accepted risks" ? "risks" : "notes");
/** How much the Tracking page has. */
export const summaryOf = (knows: Knows) => {
  const counts = { backlog: 0, yours: 0, risks: 0, notes: 0 };
  for (const g of knows.groups) counts[trackedKind(g.title)] += g.lines.length;
  return { counts, ...(knows.problem ? { problem: knows.problem } : {}) };
};
/** The same as it goes with the Team view; `version` changes with any of what the page shows. */
export const tracked = z.object({ version: z.string(), counts: z.object({ backlog: z.number(), yours: z.number(), risks: z.number(), notes: z.number() }), problem: z.string().optional() });
export type Tracked = z.infer<typeof tracked>;

/** What the entry line of the Metrics page says; `version` changes with anything the page shows. */
export const metricsSums = z.object({ version: z.string(), /** ms */ since: z.number().nullable(), jobs: z.number(), total: figure, perJob: figure, /** How often the team waited for the user. */ waits: figure, /** False if no member has a price. */ priced: z.boolean().optional(),
  /** Requests the supervisor answered, and what its turns for them cost. Missing if there are none. */ asked: z.object({ n: z.number(), aiu: z.number().nullable() }).optional(),
  /** What is billed in dollars, at list price; only for a team with such a member. */ usd: z.object({ total: figure, perJob: figure }).optional(),
  /** What the team used lately, said under the entry. Missing from an older server part. */ week: z.string().optional() });
export type MetricsSums = z.infer<typeof metricsSums>;

/** What the whole team has used lately, as ready words (server/used.ts). */
export const usedView = z.object({ title: z.string(), rows: z.array(z.object({ value: z.string(), label: z.string() })), notes: z.array(z.string()) });
export type UsedView = z.infer<typeof usedView>;

/** `why`: jobs that are in neither number. */
const ratio = z.object({ bad: z.number(), of: z.number(), /** Reviewed, but with no second review to judge by. */ unjudged: z.number().optional(), why: z.string().optional() });
const part = z.object({ name: z.string(), aiu: z.number() });
/** One number per day of `days`; null where it is not known. */
const perDay = z.array(z.number().nullable());
const span = z.object({ jobs: z.number(), aiuPerJob: z.number().nullable(), aiuWhy: z.string().optional(), waits: z.number().nullable(), waitsWhy: z.string().optional(), secondReview: ratio, usdPerJob: z.number().nullable().optional() });
const usdPart = z.object({ name: z.string(), usd: z.number() });
/** What is billed in dollars, at list price. Never added to AIU. */
const dollars = z.object({
  total: figure, perDay, perJob: figure, perJobPerDay: perDay, kinds: z.array(z.object({ kind: z.enum(["work", "sup", "corr", "review"]), usd: figure, by: z.array(usdPart) })),
  /** From when dollars and tokens are counted, if that is after the team started. */ since: z.number().optional(),
});
/** Everything the Metrics page shows (server/core/metrics.ts says how each number is found). Times are in ms, cost in AIU. */
export const metricsPage = z.object({
  since: z.number().nullable(), to: z.number(), /** Local days, as YYYY-MM-DD. */ days: z.array(z.string()),
  jobs: z.object({ finished: z.number(), perDay: z.array(z.number()), /** Finished without a report, so in no day. */ undated: z.number(), /** Reported, not yet closed. */ unclosed: z.number(), /** Who finished jobs and is not in `members`. */ others: z.array(z.object({ name: z.string(), perDay: z.array(z.number()) })).optional() }),
  cost: z.object({
    /** False if no member has a price: there is no cost to show. */ priced: z.boolean(), total: figure, perDay, perJob: figure, perJobPerDay: perDay,
    kinds: z.array(z.object({ kind: z.enum(["work", "sup", "corr", "review"]), aiu: figure, /** Whose; missing from an older server part, as are the other splits by member. */ by: z.array(part).optional() })),
    usd: dollars.optional(),
  }),
  members: z.array(z.object({
    name: z.string(), started: z.boolean(), jobs: z.number(), reviews: z.number(), aiu: figure, perDay, workedMs: figure, jobsPerDay: z.array(z.number()).optional(), corr: z.number().optional(),
    usd: figure.optional(), usdPerDay: perDay.optional(), usdCorr: z.number().optional(), tokens: figure.optional(), cache: z.number().nullable().optional(), note: z.string().optional(),
  })),
  waits: z.object({ times: figure, ms: figure, perDay }),
  /** Jobs that still had problems at the second review, of the reviewed ones. */ secondReview: ratio.extend({ perDay: z.array(ratio), since: z.number().nullable() }),
  /** Finished jobs, latest first. */ list: z.array(z.object({ id: z.string(), title: z.string(), seat: z.string(), at: z.number().nullable(), /** Reviews that found problems. */ badReviews: z.number().nullable(), aiu: figure, workedMs: figure, parts: z.array(part).optional(), usd: figure.optional(), usdParts: z.array(usdPart).optional() })),
  /** The last 7 days and the 7 before; null until 14 are on record. */ compare: z.object({ last: span, before: span }).nullable(),
  /** What `week` of the sums says, with what each figure is and what it misses. */ used: usedView.optional(),
});
export type MetricsPage = z.infer<typeof metricsPage>;

/** The Events page, as ready lines of text (see server/event-page.ts). */
export const eventsPage = z.object({
  /** "Check for new events". */ on: z.boolean(), problem: z.string().optional(), /** Checks that were missed. */ gap: z.string().optional(), gather: z.number(), limit: z.number(),
  /** Newest first; `more` are not shown. */ rows: z.array(z.object({ n: z.number(), title: z.string(), meta: z.string(), marks: z.array(z.string()), state: z.string(), tone: z.enum(["default", "muted", "warning", "success", "info"]), link: z.string().optional(), /** Lines of what a member brought, as quoted. */ quote: z.array(z.string()).optional(), /** A link in what was answered. */ reply: z.string().optional(), /** Who works on it. */ member: z.string().optional(), open: z.boolean() })), more: z.number(),
  triggers: z.array(z.object({ name: z.string(), what: z.string(), how: z.string(), status: z.string(), bad: z.boolean(), on: z.boolean(), /** "Check now" can run it. */ check: z.boolean(), rule: z.string().optional(), trouble: z.string().optional(), error: z.string().optional(), do: z.string().optional(), command: z.string() })),
});
export type EventsPage = z.infer<typeof eventsPage>;

export const eventAction = z.discriminatedUnion("do", [
  z.object({ do: z.literal("drop"), n: z.number().int() }),
  z.object({ do: z.literal("switch"), name: z.string(), on: z.boolean() }),
  z.object({ do: z.literal("remove"), name: z.string() }),
  z.object({ do: z.literal("check"), name: z.string() }),
  z.object({ do: z.literal("checking"), on: z.boolean() }),
  z.object({ do: z.literal("numbers"), numbers: z.object({ gather: z.number().optional(), limit: z.number().optional() }) }),
]);

const budgetUnit = z.enum(["hours", "aiu", "usd"]);
const budgetButton = z.object({ label: z.string(), action: z.enum(["another", "leave", "change", "goOn", "stop"]), unit: budgetUnit.optional() });
const budgetCard = z.object({ title: z.string(), lines: z.array(z.string()), waiting: z.array(z.string()), /** Reports the supervisor has not got. */ reports: z.array(z.string()).optional(), buttons: z.array(budgetButton) });
/** What the team page shows of the budget. `about`: the Budget section of the Metrics page. `warning`: instead of the rest. */
const rosterBudget = z.object({
  bar: z.object({ text: z.string(), share: z.number() }).optional(),
  card: budgetCard.optional(),
  /** A stop the user chose to keep: the same card, outside "Needs you". */
  stopped: budgetCard.optional(),
  about: z.array(z.string()).optional(), warning: z.string().optional(),
});
export type RosterBudget = z.infer<typeof rosterBudget>;
/** The budget as Team settings shows it. `notes`: who a unit leaves out. */
const settingsBudget = z.object({
  hours: z.number().optional(), aiu: z.number().optional(), usd: z.number().optional(), weekly: z.boolean(),
  since: z.string().optional(), next: z.string().optional(), notes: z.object({ aiu: z.string().optional(), usd: z.string().optional() }), unreadable: z.string().optional(),
  /** Units that nobody of this team can be counted in. Missing from an older server part. */ unused: z.array(z.enum(["aiu", "usd"])).optional(),
});
export type SettingsBudget = z.infer<typeof settingsBudget>;
/** The user's limits, all of them: one that is left out is removed. */
const budgetPatch = z.object({ hours: z.number().positive().optional(), aiu: z.number().positive().optional(), usd: z.number().positive().optional(), weekly: z.boolean() });
export type BudgetPatch = z.infer<typeof budgetPatch>;
/** A button of the user's budget card or settings. No agent tool calls this. */
export const changeBudget = defineRpc({ name: "team.budget", input: workspace.extend({ action: z.enum(["another", "leave", "goOn", "stop", "countFromNow"]), unit: budgetUnit.optional() }), output: z.object({}) });

export const roster = z.object({
  /** Missing from an older server part and from a team without a budget. */ budget: rosterBudget.optional(),
  /** The version of the server part that answers. */ server: z.object({ version: z.string(), updated: z.string() }).optional(),
  workspaceId: z.string(), name: z.string(), root: z.string(), members: z.array(member), requests: z.array(pendingRequest), standing: z.array(standing), audit, boundaries: z.array(boundary),
  /** What the user last asked the supervisor for. Without a time it is the goal the team was created with. */
  asked: z.object({ text: z.string(), at: z.string().nullable() }),
  /** All open ones, and the latest finished ones of `finishedCount`. */
  open: z.array(assignment), finished: z.array(assignment), finishedCount: z.number(), problems: z.array(z.string()),
  /** How many problems the team's skills have; the Skills view says which. Missing from an older server part. */ skillProblems: z.number().optional(),
  /** How to undo the last change of the files' format: a path in the workspace. */ backup: z.string().nullable(),
  /** Missing from an older server part. What was cut off by Paseo closing and waits for "Continue"; `at` is when the member last worked. */ afterClose: z.enum(["continue", "wait"]).optional(), interrupted: z.object({ text: z.string(), at: z.string().nullable() }).nullable().optional(),
  /** Missing from an older server part. */ gates: z.array(gateLine).optional(), skips: z.array(skipRequest).optional(), asks: z.array(triggerRequest).optional(),
  /** Missing from an older server part. */ staffCard: staffCard.optional(),
  /** Missing from an older server part. The team page without what the view shows elsewhere. */ page: teamPage.optional(),
  /** Missing from an older server part, which sends `knows` instead. What the Tracking page lists is read with team.tracking. */ tracking: tracked.optional(),
  /** Only from an older server part. */ knows: knows.optional(),
  /** Missing from an older server part. What the page shows is read with team.metrics. */ metrics: metricsSums.optional(),
  /** The newest change of members that the user has not written anything after. */ staffed: z.object({ line: z.string(), at: z.string() }).nullable().optional(),
  /** Missing from an older server part. The row that opens the Events page. */ events: z.object({ line: z.string(), bad: z.boolean() }).optional(),
  /** Missing from an older server part. What the supervisor says it asks the user, and the members whose part is in it. */ question: z.object({ lines: z.array(z.string()), members: z.array(z.string()) }).nullable().optional(),
  /** Missing from an older server part. Set when work is open and nothing has moved for some minutes. */ still: z.object({ text: z.string(), at: z.string() }).nullable().optional(),
  /** Missing from an older server part. Who answers what Capsule stops: `ask` until the user has chosen. */ deciding: z.enum(["ask", "on", "off", "unreadable"]).optional(),
  /** Missing from an older server part. What the supervisor decided or passed on, newest first. */ judged: z.array(judgedRow).optional(),
  /** Missing from an older server part. The color of each member by name, 1 to 8 (server/colors.ts). */ colors: z.record(z.string(), z.number()).optional(),
});
export type Roster = z.infer<typeof roster>;
/** Why Capsule leaves the team alone, and what the user can do. */
const problem = z.object({ name: z.string(), text: z.string() });
export type Problem = z.infer<typeof problem>;
export const readRoster = defineRpc({ name: "team.roster", input: workspace, output: z.object({ roster: roster.nullable(), problem: problem.nullable() }) });
/** What the Metrics page shows. Null without a team. */
export const readMetrics = defineRpc({ name: "team.metrics", input: workspace, output: z.object({ metrics: metricsPage.nullable() }) });
/** What the Tracking page lists. Null without a team. */
export const readTracking = defineRpc({ name: "team.tracking", input: workspace, output: z.object({ knows: knows.nullable() }) });

/** What a message in a member's chat does not say itself: the titles of assignments, and the sizes around each compaction. */
export const messageFacts = defineRpc({
  name: "team.message-facts", input: z.object({ agentId: z.string() }),
  output: z.object({ titles: z.record(z.string(), z.string()), members: z.array(member.pick({ name: true, copy: true })), compactions: z.array(z.object({ at: z.string(), before: z.number(), after: z.number() })) }),
});
/** The full ids of those that are commits in the member's repository. Paseo opens a commit only by its full id. */
export const findCommits = defineRpc({ name: "team.find-commits", input: z.object({ agentId: z.string(), hashes: z.array(z.string().regex(/^[0-9a-f]{7,40}$/)).max(8) }), output: z.object({ commits: z.array(z.string()) }) });


/** The user's own change of a member. `folders`, `subject`, `about`, `model` and `skills`: only what changes, "" or [] to empty it. */
export const changeMember = defineRpc({
  name: "team.member", input: workspace.extend({
    action: z.enum(["change", "deactivate", "activate"]), member: z.string(),
    folders: z.array(z.string().min(1)).max(40).optional(), subject: z.string().max(500).optional(), about: z.string().max(500).optional(), model: z.string().min(1).optional(), skills: z.array(z.string().min(1)).max(20).optional(), brings_work: z.boolean().optional(),
  }),
  output: z.object({ line: z.string() }),
});

export const teamSettings = z.object({ purpose: z.string(), rules: z.array(z.string()), /** rules.md has other text, which stays. */ otherText: z.boolean(), members: z.number(), models: z.array(z.string()), /** Temporary copies at a time. Missing from an older server part. */ copies: z.number().optional(), /** Clones may have their own worktree. Missing from an older server part, as is why they cannot have one ("" if they can). */ worktrees: z.boolean().optional(), worktreesNo: z.string().optional(), afterClose: z.enum(["continue", "wait"]), /** Missing from an older server part. */ budget: settingsBudget.optional() });
export type TeamSettings = z.infer<typeof teamSettings>;
export const readSettings = defineRpc({ name: "team.settings", input: workspace, output: teamSettings.extend({ /** The user's own skills, which a member can be given. */ skills: z.array(z.string()) }) });
/** Only what the user changed. `was`: the rules the screen showed, sent with `rules`, so that one saved meanwhile is not taken for removed. */
const settingsPatch = z.object({ purpose: z.string().min(1).max(4000), was: z.array(z.string()), rules: z.array(z.string().min(1).max(4000)), members: z.number().int().min(0).max(40), models: z.array(z.string().min(1)).min(1), copies: z.number().int().min(0).max(10), worktrees: z.boolean(), afterClose: z.enum(["continue", "wait"]), budget: budgetPatch }).partial();
export type SettingsPatch = z.infer<typeof settingsPatch>;
export const saveSettings = defineRpc({ name: "team.settings_save", input: workspace.extend(settingsPatch.shape), output: z.object({}) });

/** The user's choice of a member's permissions. `mode` null: Capsule's rules; else one of its provider's modes. Only the user's screens call these two. */
export const setPermission = defineRpc({ name: "team.permission", input: workspace.extend({ member: z.string(), mode: z.string().min(1).nullable() }), output: z.object({}) });
/** The user's answer to "Was that you?" about a mode seen in Paseo. */
export const answerPermission = defineRpc({ name: "team.permission_answer", input: workspace.extend({ member: z.string(), mode: z.string().min(1), use: z.boolean() }), output: z.object({}) });

/** Writes or, when empty, removes the seat's `about` in team.toml. Answers with what was stored. */
export const setAbout = defineRpc({ name: "team.seat_about", input: workspace.extend({ seat: z.string(), about: z.string().max(500) }), output: z.object({ about: z.string() }) });

/** The user's answer to a supervisor's request to close without the review or check. No agent tool calls this. */
export const setAfterClose = defineRpc({ name: "team.after_close", input: workspace.extend({ mode: z.enum(["continue", "wait"]) }), output: z.object({}) });
export const continueTeam = defineRpc({ name: "team.continue", input: workspace, output: z.object({}) });
/** Only the user's screen calls this. */
export const chooseDecides = defineRpc({ name: "team.decides_set", input: workspace.extend({ on: z.boolean() }), output: z.object({}) });
export const readEvents = defineRpc({ name: "team.events", input: workspace.extend({ all: z.boolean(), shown: z.number().int().min(1).max(600) }), output: z.object({ events: eventsPage.nullable() }) });
export const changeEvents = defineRpc({ name: "team.event", input: workspace.extend({ action: eventAction }), output: z.object({}) });
export const answerTrigger = defineRpc({ name: "team.trigger", input: workspace.extend({ request: z.string(), allow: z.boolean() }), output: z.object({}) });
export const answerStaffCard = defineRpc({ name: "team.staff_answer", input: workspace.extend({ request: z.string(), allow: z.boolean() }), output: z.object({}) });
export const answerSkip = defineRpc({ name: "team.gate_skip", input: workspace.extend({ assignment: z.string(), request: z.string(), allow: z.boolean() }), output: z.object({}) });
/** The user's own choice on a member's card: one of the sizes offered there. No agent tool calls this. */
export const setShorten = defineRpc({ name: "team.shorten", input: workspace.extend({ member: z.string(), at: z.union([z.number(), z.literal(OWN_SHORTEN)]) }), output: z.object({}) });
/** How long the user's first message to a product member may be. */
export const FIRST_MAX = 20_000;
/** The user writes to a product member that has no chat yet, which starts it. No agent tool calls this. */
export const writeFirst = defineRpc({ name: "team.write", input: workspace.extend({ member: z.string(), words: z.string().trim().min(1).max(FIRST_MAX) }), output: z.object({}) });
export const compactMember = defineRpc({ name: "team.compact", input: workspace.extend({ agentId: z.string() }), output: z.object({}) });

/** Team skills, for the user's own changes. `version` is what `openSkill` answered, "" for a skill the team does not have yet: a save is refused if the file changed since. */
export const skillInfo = z.object({
  name: z.string(), description: z.string(), kind: z.enum(["built-in", "changed", "own", "installed", "missing"]), file: z.string(), members: z.array(z.string()), jobs: z.array(z.string()),
  problem: z.string(), /** Capsule has a newer built-in version than the one a changed skill started from. */ newer: z.boolean(), versions: z.number(),
});
export type SkillInfo = z.infer<typeof skillInfo>;
export const listSkills = defineRpc({
  name: "team.skills", input: workspace,
  output: z.object({ skills: z.array(skillInfo), jobs: z.array(z.object({ job: z.string(), skill: z.string() })), members: z.array(z.string()), installed: z.array(z.string()), /** By name, what the installed skills that the team does not use say they are for. */ about: z.record(z.string(), z.string()), changes: z.array(z.object({ at: z.string(), line: z.string() })), /** What is wrong with the skill lines of team.toml. */ settings: z.array(z.string()) }),
});
export const openSkill = defineRpc({
  name: "team.skill", input: workspace.extend({ name: z.string() }),
  output: z.object({
    text: z.string(), version: z.string(), own: z.boolean(), history: z.array(z.object({ at: z.string(), by: z.enum(["supervisor", "user"]), text: z.string() })), builtin: z.string().optional(),
    /** Set when the user installed a skill of this name: a save goes to the team's copy under this name. `there`: that copy exists. */ copy: z.object({ name: z.string(), there: z.boolean() }).optional(),
  }),
});
/** `name`: where it was saved, which is another one for a skill the user installed. */
export const saveSkill = defineRpc({ name: "team.skill_save", input: workspace.extend({ name: z.string(), text: z.string(), version: z.string() }), output: z.object({ name: z.string(), version: z.string() }) });
/** The SKILL.md with its header naming it `name`. */
export const renamed = (text: string, name: string) => text.replace(/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---)/, (_, open: string, head: string, close: string) => `${open}${withName(head, name)}${close}`);
/** Replaces the top-level "name" and its whole value, which may go on over indented lines. */
function withName(head: string, name: string) {
  const eol = head.includes("\r\n") ? "\r\n" : "\n", lines = head.split(/\r?\n/);
  const depth = (line: string) => /^[ \t]*/.exec(line)![0].length;
  // The whole header may be indented.
  const indent = /^[ \t]*/.exec(lines.find((l) => !/^\s*(#|$)/.test(l)) ?? "")![0];
  const line = `${indent}name: ${name}`;
  const at = lines.findIndex((l) => depth(l) === indent.length && /^(["']?)name\1[ \t]*:/.test(l.slice(indent.length)));
  if (at < 0) return [line, ...lines].join(eol);
  let end = at + 1;
  for (let i = end; i < lines.length && (!lines[i].trim() || depth(lines[i]) > indent.length); i++) if (lines[i].trim()) end = i + 1;
  lines.splice(at, end - at, line);
  return lines.join(eol);
}
export const restoreSkill = defineRpc({ name: "team.skill_restore", input: workspace.extend({ name: z.string(), to: z.enum(["previous", "built-in"]), version: z.string() }), output: z.object({ version: z.string() }) });
export const giveSkill = defineRpc({ name: "team.skill_give", input: workspace.extend({ name: z.string(), member: z.string(), has: z.boolean() }), output: z.object({}) });
export const chooseSkill = defineRpc({ name: "team.skill_job", input: workspace.extend({ job: z.string(), skill: z.string() }), output: z.object({}) });

export const listTeams = defineRpc({
  name: "team.list", input: z.object({}),
  output: z.object({ teams: z.array(z.object({ workspaceId: z.string(), name: z.string(), seats: z.number(), needsUser: z.number(), problem: z.boolean() })), /** Why Capsule has no connection of its own, and what to do. */ blocked: z.string().optional(), /** Why this copy does nothing at all for now, and what to do. */ waiting: z.string().optional() }),
});
