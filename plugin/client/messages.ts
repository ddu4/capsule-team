// Reads the messages that the plugin sends to members, in this format and the ones before it, for display only.
// A message that is not understood from its first to its last word gives null and stays as Paseo shows it.
import { z } from "zod";

const section = z.object({ label: z.string(), text: z.string() });
export type Section = z.infer<typeof section>;
/** The message itself for Copy, and all of it below the heading in named sections. */
const whole = { raw: z.string(), sections: z.array(section) };
const report = z.object({
  kind: z.literal("report"), id: z.string(), /** Older messages have none. */ revision: z.number().nullable(), seat: z.string(),
  status: z.enum(["done", "blocked", "needs_input", "error"]), result: z.string(), question: z.string(), checks: z.string(),
  /** Only when the checks say it in one clear way. */ tests: z.object({ passed: z.number(), failed: z.number() }).nullable(),
  /** May be commits: git decides. */ hashes: z.array(z.string()), learned: z.number(), file: z.string(), ...whole,
});
const assignment = z.object({
  kind: z.literal("assignment"), id: z.string(), revision: z.number().nullable(), followUp: z.boolean(), type: z.string(), depth: z.string(),
  ask: z.string(), acceptance: z.number(), ...whole,
});
const note = z.object({
  kind: z.literal("note"), icon: z.string(), tone: z.enum(["muted", "warning", "danger"]), title: z.string(), lines: z.array(z.string()), fold: z.string(),
  /** The first message after a compaction: the plugin knows its size before and after. */ compacted: z.boolean(), /** Review and check messages get a card. */ card: z.boolean().optional(), ...whole,
});
export const part = z.discriminatedUnion("kind", [report, assignment, note]);
export type Part = z.infer<typeof part>;
export type Report = z.infer<typeof report>;
export type Assignment = z.infer<typeof assignment>;
export type Note = z.infer<typeof note>;

/** These get a card. Everything else is routine and gets a line. */
export const needsAttention = (r: Pick<Report, "status" | "tests">) => r.status !== "done" || !!r.tests?.failed;

/** Cuts a text at the labels, in their order. What lies between two labels belongs to the first, so nothing is lost. */
function cut(text: string, first: string, labels: readonly (readonly [string, RegExp])[]): Section[] {
  const out: Section[] = [];
  let label = first, rest = text;
  for (const [name, at] of labels) {
    const m = at.exec(rest);
    if (!m) continue;
    out.push({ label, text: rest.slice(0, m.index).trim() });
    label = name;
    rest = rest.slice(m.index + m[0].length);
  }
  return [...out, { label, text: rest.trim() }].filter((s) => s.text);
}
const get = (sections: readonly Section[], label: string) => sections.find((s) => s.label === label)?.text ?? "";

const COUNT = /\b(\d+) (?:tests? )?pass(?:ed)?\b/gi, FAILED = /\b(\d+) (?:tests? )?fail(?:ed|ures?)?\b/gi;
const LIST = /\b\d+ (?:tests? )?pass(?:ed)?, (?:\d+ [^,.;]{0,60}, )?\d+ (?:tests? )?fail/i;
/** One count of passed tests, with nothing that points to another count, an earlier run or another failure. Otherwise the reader gets the text. */
export function testCounts(checks: string): Report["tests"] {
  const passed = [...checks.matchAll(COUNT)], failed = [...checks.matchAll(FAILED)];
  if (passed.length !== 1 || failed.length > 1 || /\b(?:previous|earlier|initial)/i.test(checks)) return null;
  if ([...checks.matchAll(/\b\d+\/(\d+)\b/g)].some((m) => m[1] !== passed[0][1])) return null;
  const counts = { passed: Number(passed[0][1]), failed: Number(failed[0]?.[1] ?? 0) };
  const rest = checks.replace(FAILED, "").replace(/\b(?:no|0|zero) errors?\b|\bno failures?\b/gi, "");
  if (!counts.failed) return /\bfail|\berrors?\b/i.test(rest) ? null : counts;
  return LIST.test(checks) && !/\b(?:before|first|then|now|fixed|again|re-?r[au]n)\b/i.test(checks) ? counts : null;
}

const hashes = (text: string) => [...new Set(text.match(/\b[0-9a-f]{7,40}\b/g) ?? [])].slice(0, 8);
const ids = (text: string) => new Set(text.match(/\b[A-Z]{3}-[A-Z]{3}-\d+\b/g)).size;

/** The lines that Capsule adds below a report: what to do about it, and a skill. */
const ACT_LINE = /\nAnswer with assign follow_up, or ask the user(?: \(needs_user\))?\.$/;
const SKILL_LINE = /\nSkill [\w.-]+: (?:read|use your skill) [^\n]*? and follow it\.$/;

function readReport(raw: string): Report | null {
  const skill = SKILL_LINE.exec(raw)?.[0] ?? "", rest = raw.slice(0, raw.length - skill.length);
  const act = ACT_LINE.exec(rest)?.[0] ?? "", body = rest.slice(0, rest.length - act.length);
  if (/ · Contract impact: [\s\S]*\n(?:Skill |Answer with )/.test(body)) return null;
  const now = /^\[assignment: (A-\d+) r(\d+)\] \[([\w-]+) → supervisor\] status: (done|blocked|needs_input|error)\nResult: ([\s\S]+\nSources: [\s\S]* · Links: (\S+)\nbase: .* · commits: (.*) · Knowledge: ([\s\S]*) · Contract impact: (?!(?:none|not given)\S)[\s\S]+)$/.exec(body);
  const old = now ? null : /^\[report (A-\d+)\] ([\w-]+): (done|blocked|needs_input|error)\n\n([\s\S]+\n\n((?:Recorded|Nothing recorded): [\s\S]+)\n\nFull report: (\S+\.md))$/.exec(body);
  if (!now && !old) return null;
  const sections = now ? cut(now[5], "Result", [["Already there (tell the user)", /^Already there \(tell the user\): /m], ["Question", /^Question: /m], ["Checks", /^Checks: /m], ["Sources", /^Sources: /m], ["Git and knowledge", /^(?=base: )/m]])
    : cut(old![4], "Result", [["Checks", /^Checks: /m], ["Question", /^Question: /m], ["Knowledge", /^(?=(?:Recorded|Nothing recorded): )/m], ["Full report", /^Full report: /m]]);
  if (act) sections.push({ label: "To do", text: act.trim() });
  if (skill) sections.push({ label: "Skill", text: skill.trim() });
  const result = get(sections, "Result"), checks = get(sections, "Checks");
  const [id, seat, status, file] = now ? [now[1], now[3], now[4], now[6]] : [old![1], old![2], old![3], old![6]];
  return { kind: "report", id, revision: now ? Number(now[2]) : null, seat, status: status as Report["status"], result, question: get(sections, "Question"), checks: checks === "none given" || checks === "not given" ? "" : checks,
    tests: testCounts(checks), hashes: hashes(now ? now[7].split("unknown whose")[0] : result), learned: ids(now ? now[8] : old![5]), file, raw, sections };
}

function readAssignment(raw: string): Assignment | null {
  const now = /^\[type: ([\w-]+)\] \[assignment: (A-\d+) r(\d+)\] \[depth: (\w+)\] \[(?:supervisor|capsule) → [\w-]+\]\n((?:Context|Ask): [\s\S]+\nReply: [^\n]+end your turn(?:\n\nTeam now:(?:\n- [^\n]+)+)?)$/.exec(raw);
  const old = now ? null : /^\[assignment (A-\d+)\] (follow-up|[\w-]+) from the supervisor\n\n([\s\S]+then end your turn\.)$/.exec(raw);
  if (!now && !old) return null;
  const sections = now ? cut(now[5], "", [["Context", /^Context: /m], ["Request", /^Ask: /m], ["The user wrote", /^The user wrote: /m], ["Done when", /^Acceptance:/m], ["Extra files", /^Extra files /m],
      ["Rules", /^(?=(?:Answer only,|Change no files\.|Find the cause and|Verified: back) )/m], ["Reply", /^Reply: /m], ["Team now", /^Team now:/m]])
    : cut(old![3], "Request", [["Done when", /^Acceptance:/m], ["Extra files", /^Extra files /m], ["Context", /^Context:/m], ["Reply", /^(?=When finished, )/m]]);
  const followUp = now ? Number(now[3]) > 1 : old![2] === "follow-up";
  return { kind: "assignment", id: now ? now[2] : old![1], revision: now ? Number(now[3]) : null, followUp, type: now ? now[1] : followUp ? "" : old![2], depth: now ? now[4] : "",
    ask: get(sections, "Request"), acceptance: get(sections, "Done when").match(/^- /gm)?.length ?? 0, raw, sections };
}

const TAIL = String.raw`\nReply: [^\n]+end your turn(?:\n\nTeam now:(?:\n- [^\n]+)+)?$`;
/** Capsule's own messages of the review and check gate: the request to the reviewer, the findings to the author, and what the supervisor is told. */
function readGate(raw: string): Note | null {
  let m = new RegExp(String.raw`^\[type: review\] \[assignment: A-\d+ r\d+\] \[depth: \w+\] \[capsule → ([\w-]+)\]\nAsk: (Review|Check)\b[^\n]*? commit (\S+) by ([\w-]+) for (A-\d+): [\s\S]*?must_fix[\s\S]*?` + TAIL).exec(raw);
  if (m) return { ...say(raw, "ShieldCheck", "muted", `${m[2]} of ${m[5]} asked of ${m[1]}`, "Message", [`Commit ${m[3]} by ${m[4]}`, "Findings: must_fix and notes"]), card: true };
  m = new RegExp(String.raw`^\[type: [\w-]+\] \[assignment: (A-\d+) r\d+\] \[depth: \w+\] \[capsule → ([\w-]+)\]\nAsk: The (review|check) of (?:commit (\S+)|your report) found problems: read (\S+?)\. [\s\S]*?` + TAIL).exec(raw);
  if (m) return { ...say(raw, "TriangleAlert", "warning", `${m[3] === "review" ? "Review" : "Check"} found problems in ${m[1]}, sent to ${m[2]}`, "Message", [...(m[4] && m[4] !== "none" ? [`Commit ${m[4]}`] : []), `Findings: ${m[5]}`]), card: true };
  m = /^\[notice: (A-\d+)\] \[capsule → supervisor\] (A-\d+ is still open after two rounds[\s\S]*|A-\d+ has waited [\s\S]*|The user refused to skip [\s\S]*|Gate passed(?: on |: )[\s\S]*?) Then end your turn\.$/.exec(raw);
  if (!m) return null;
  const [icon, tone, title] = /^The user refused/.test(m[2]) ? ["Ban", "muted", `The user kept the review or check of ${m[1]} required`] as const
    : /^Gate passed/.test(m[2]) ? ["CircleCheck", "muted", `${m[1]} passed its review and check`] as const
      : /^\S+ has waited/.test(m[2]) ? ["Bell", "warning", `${m[1]} waits for its review or check`] as const : ["TriangleAlert", "warning", `${m[1]} is still open after two rounds of findings`] as const;
  return { ...say(raw, icon, tone, title, "Message", [m[2].replace(/\s+/g, " ").slice(0, 200)]), card: true };
}

const say = (raw: string, icon: string, tone: Note["tone"], title: string, fold: string, lines: string[] = [], sections: Section[] = [{ label: "", text: raw }]): Note =>
  ({ kind: "note", icon, tone, title, lines, fold, compacted: false, raw, sections });

function readNote(raw: string): Note | null {
  // A question between members, its answer, or that it went to the supervisor: the first words say which.
  let m = /^\[notice: Q-\d+\] \[capsule → [\w-]+\] (?:([\w-]+) asks you|([\w-]+) answers your question|Your question to ([\w-]+)|([\w-]+) has a question to ([\w-]+)|([\w-]+) still waits on)[\s\S]+$/.exec(raw);
  if (m) return say(raw, "MessageCircle", m[3] || m[4] || m[6] ? "warning" : "muted", m[1] ? `Question from ${m[1]}` : m[2] ? `Answer from ${m[2]}` : m[3] ? `Question to ${m[3]} went to the supervisor` : m[4] ? `Question from ${m[4]} to ${m[5]} needs you` : `${m[6]} still waits for your answer`, "Message");
  m = /^(\d+) permission requests? from your seats\. Answer all of them in one approve call, then end your turn\.[^\n]*(?:\n[^-\n][^\n]*)*\n\n(- [\s\S]+)$/.exec(raw);
  if (m) {
    const asks = [...m[2].matchAll(/^- [\w-]+: (.+?)\. It .+$/gm)].map((a) => a[1]);
    return asks.length === Number(m[1]) ? say(raw, "ShieldCheck", "muted", `${m[1]} permission request${m[1] === "1" ? "" : "s"}`, "Commands and reasons", asks) : null;
  }
  m = /^\[reminder: (A-[^\]]+)\] \[capsule → ([\w-]+)\] [\s\S]+end your turn\.$/.exec(raw);
  if (m) return say(raw, "Bell", "warning", `Reminder to ${m[2]}: no report on ${m[1]} yet`, "Message");
  m = /^\[notice: retry\] \[capsule → ([\w-]+)\] Your last turn failed: [\s\S]+end your turn\.$/.exec(raw);
  if (m) return say(raw, "RotateCw", "warning", `${m[1]} is tried again: the model provider did not answer`, "Message");
  m = /^\[notice: wait\] \[capsule → supervisor\] Waiting for the user's approval:\n([\s\S]+?)\nGive other work [\s\S]+end your turn\.$/.exec(raw);
  if (m) return say(raw, "Hand", "warning", "Members wait for your approval", "Message", m[1].split("\n").map((l) => l.replace(/^- /, "")));
  m = /^\[notice: (A-[^\]]+)\] \[capsule → supervisor\] ([\w-]+) ended its turn without a report[\s\S]+end your turn\.$/.exec(raw);
  if (m) return say(raw, "MessageCircleOff", "warning", `${m[2]} stopped without a report on ${m[1]}, also after a reminder`, "Message");
  m = /^\[new instructions\] \[capsule → ([\w-]+)\] [^\n]+\n\nYou are the [\s\S]+$/.exec(raw);
  if (m) return say(raw, "BookOpen", "muted", `Capsule gave ${m[1]} its new instructions`, "Instructions");
  m = /^Your request was denied, so this did not run:\n([\s\S]+?)\n\n(\S[\s\S]*?)\n\nContinue without it if you can\. [\s\S]+$/.exec(raw);
  if (m) return say(raw, "Ban", "danger", "Request denied, so it did not run", "What was denied", [m[2]]);
  if (/^\/compact End the summary with a section titled HANDOVER\. [\s\S]+leave out what is unsure\.$/.test(raw)) return say(raw, "Shrink", "muted", "Asked to compact its history", "Instructions");
  m = /^You are the supervisor of the "([^"\n]+)" team\. You (?:plan, delegate and check\.|lead it )[\s\S]+?\n\nGoal from the user:\n([\s\S]+?)\n\n(?:Seats|Members) \([\s\S]+$/.exec(raw);
  if (m) return say(raw, "UserRound", "muted", `Role: supervisor of ${m[1]}`, "Instructions", [`Goal: ${m[2]}`]);
  m = /^You are the "([\w-]+)" (?:seat on|member of) the "([^"\n]+)" team\. You keep this role across assignments,[\s\S]+?\n- You own ([^\n]+?)\. Edit[\s\S]+$/.exec(raw);
  if (m) return say(raw, "UserRound", "muted", `Role: ${m[1]} on ${m[2]}, owns ${m[3]}`, "Instructions");
  return null;
}

const NEW = "\n\n# New message\n\n", HEADER = String.raw`\[(?:type|assignment|reminder|notice): |\[new instructions\]|\[(?:report|assignment) A-|[1-9]\d* permission requests? from your seats\. Answer`;
const BETWEEN = new RegExp(`\\n\\n---\\n\\n(?=${HEADER})`), SECOND = new RegExp(HEADER);
/** One message can carry several: a role with the first assignment, what waited during a compaction, and the resumption before it. */
export function readMessage(text: string): Part[] | null {
  if (text.startsWith("[after compaction] ")) {
    const at = text.indexOf(NEW);
    const next = at < 0 ? null : readMessage(text.slice(at + NEW.length));
    const raw = text.slice(0, at);
    return next && [{ ...say(raw, "Shrink", "muted", "Compacted", "What was sent again"), compacted: true }, ...next];
  }
  // Paseo can run messages together without a mark between them. Read as one, the first heading would hide the others.
  const parts = text.split(BETWEEN).map((raw) => (SECOND.test(raw.replace(/^(?:\[[^\]\n]*\] ?)+|^\d+/, "")) ? null : readReport(raw) ?? readGate(raw) ?? readAssignment(raw) ?? readNote(raw)));
  return parts.every((p) => p !== null) ? parts : null;
}
