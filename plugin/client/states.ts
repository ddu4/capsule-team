// The one mapping from what a member or a message is doing to a Paseo theme color. The Team view and the message cards both read it.
// Color goes only to an icon, the status word and a thin card edge, and always with an icon or a word. Tokens only, so light and dark themes follow.
export type Tone = "default" | "muted" | "warning" | "danger" | "success" | "info";

/**
 * working: at work now (blue).
 * waiting: somebody has to act, or it stopped without a report (amber).
 * needs: the user has to act. blocked, failed: it cannot go on, or it went wrong (red).
 * done: finished (green).
 * idle, routine: nothing to do, or nothing to see (grey).
 */
export type State = "working" | "waiting" | "needs" | "blocked" | "failed" | "done" | "idle" | "routine";

export const STATE_TONE: Record<State, Tone> = { working: "info", waiting: "warning", needs: "danger", blocked: "danger", failed: "danger", done: "success", idle: "muted", routine: "muted" };
export const toneOf = (state: State): Tone => STATE_TONE[state];
/** In the Team view's lists green is left to what the user is asked to do, so "done" is grey there. */
export const quiet = (tone: Tone): Tone => (tone === "success" ? "muted" : tone);

/** What a report says. `done` with a failed check is a failure. */
/** A line such as "Done · checked live: …" as its status word, which may have the status color, and the rest, which may not. */
export function stateParts(line: string): [word: string, rest: string] {
  const at = line.search(/ · |: /);
  return at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at)];
}

export const REPORT_STATE = { done: "done", needs_input: "waiting", blocked: "blocked", error: "failed" } as const satisfies Record<string, State>;

/** The card of a report that needs attention: its icon and word. The state gives the color. */
export const STATUS = {
  needs_input: { icon: "CircleQuestionMark", state: REPORT_STATE.needs_input, label: "Needs input" }, blocked: { icon: "Ban", state: REPORT_STATE.blocked, label: "Blocked" },
  error: { icon: "OctagonAlert", state: REPORT_STATE.error, label: "Error" }, done: { icon: "TriangleAlert", state: "failed", label: "Done, but a check failed" },
} as const satisfies Record<string, { icon: string; state: State; label: string }>;

/** The status of an assignment on the board, as its first word. */
export function assignmentState(status: string): State {
  const word = status.split(/[:,\s]/)[0];
  return word === "done" || word === "reported" ? "done" : word === "blocked" ? "blocked" : word === "error" ? "failed" : word === "needs" ? "waiting" : word === "cancelled" ? "idle" : "routine";
}

/** A note's own severity (messages.ts) read as a state. */
export const NOTE_STATE = { muted: "routine", warning: "waiting", danger: "blocked" } as const satisfies Record<string, State>;

// Paseo's theme has no blue token: its accent renders green, the same as statusSuccess. So working has blues of its own (Tailwind 600 and 400), and stronger ones for themes where those are hard to read.
export const INFO_BLUE = { light: "#2563eb", dark: "#60a5fa" } as const;
const BLUES = [INFO_BLUE.light, INFO_BLUE.dark, "#1d4ed8", "#93c5fd", "#1e3a8a", "#bfdbfe"];
const READABLE = 4.5; // WCAG AA for normal text

/** A solid color as red, green and blue from 0 to 1. Undefined for what cannot be told, such as a name or a see-through color. */
function rgb(color: string): number[] | undefined {
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color.trim())?.[1];
  if (hex) {
    const [r, g, b, a = 255] = (hex.length < 6 ? [...hex].map((x) => x + x) : hex.match(/../g)!).map((x) => parseInt(x, 16));
    return a === 255 ? [r / 255, g / 255, b / 255] : undefined;
  }
  const [, kind, args] = /^(rgb|hsl)a?\(([^)]*)\)$/i.exec(color.trim()) ?? [];
  const [x, y, z, a = "1"] = (args ?? "").split(/[\s,/]+/).filter(Boolean), n = [x, y, z].map(parseFloat);
  if (!kind || n.some(Number.isNaN) || (a !== "1" && a !== "100%" && parseFloat(a) !== 1)) return;
  if (kind.toLowerCase() === "rgb") return n.map((v, i) => v / ([x, y, z][i].endsWith("%") ? 100 : 255));
  const [s, l] = [n[1] / 100, n[2] / 100];
  return [0, 8, 4].map((k) => { const at = (k + n[0] / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(at - 3, 9 - at, 1)); });
}
const light = (c: number[]) => c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
export function contrast(a: string, b: string): number | undefined {
  const [x, y] = [rgb(a), rgb(b)].map((c) => c && light(c));
  return x === undefined || y === undefined ? undefined : (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** The first blue that is readable on this background. Where none is, or the background cannot be told, the theme's own text color: the word and the icon still say it. */
export const infoBlue = (background: string, text: string): string => BLUES.find((blue) => (contrast(blue, background) ?? 0) >= READABLE) ?? text;
