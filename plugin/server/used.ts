// The words for what the team has used (core/used.ts), for the two views and for the supervisor's lookup.
import { aiu, duration, money, stamp } from "../shared/format.ts";
import type { Amount, TeamUse } from "./core/used.ts";
import type { UsedView } from "../shared/team.ts";

export const PERIOD = { days: 7 };

export function usedView(use: TeamUse, counting = false): UsedView | undefined {
  const all = [use.hours, use.aiu, use.usd].filter((a): a is Amount => !!a);
  if (!counting && !use.from && all.every((a) => !a.value && !a.missing.length)) return;
  const row = (a: Amount, write: (n: number) => string, label: string) => {
    const short = counting || a.missing.length > 0 || !!use.from;
    return { value: !short ? write(a.value) : a.value ? `at least ${write(a.value)}` : "not known", label };
  };
  const lacks = [...new Set(all.flatMap((a) => a.missing).map((m) => `${m.name} (${m.why})`))];
  return {
    title: `Used in the last ${PERIOD.days} days`,
    rows: [
      row(use.hours, duration, "worked: clock time while anyone in the team worked"),
      ...(use.aiu ? [row(use.aiu, (n) => `${aiu(n)} AIU`, "Copilot's own count")] : []),
      ...(use.usd ? [row(use.usd, money, "estimate at list price, not your bill")] : []),
    ],
    notes: [
      ...(counting ? ["The logs are still being read."] : []),
      ...(lacks.length ? [`Not all counted: ${lacks.join(", ")}.`] : []),
      ...(use.from ? [`Counted since ${stamp(use.from)}.`] : []),
    ],
  };
}

export const usedLine = (view: UsedView) => [`${view.title}: ${view.rows.map((r) => `${r.value} (${r.label})`).join("; ")}.`, ...view.notes].join(" ");

/** The same figures in the one short line of the Team view. What they miss is said on the Metrics page; here only "at least". */
export function weekLine(use: TeamUse | undefined, counting = false): string {
  const last = `last ${PERIOD.days} days:`;
  if (!use) return `${last} not counted yet`;
  const all = [use.hours, use.aiu, use.usd].filter((a): a is Amount => !!a);
  if (!counting && !use.from && all.every((a) => !a.value && !a.missing.length)) return `${last} nothing used`;
  const figure = (a: Amount, write: (n: number) => string, unknown: string, about = "") =>
    !(counting || a.missing.length || use.from) ? `${about}${write(a.value)}` : a.value ? `at least ${write(a.value)}` : unknown;
  return `${last} ${[
    figure(use.hours, duration, "hours not known"),
    ...(use.aiu ? [figure(use.aiu, (n) => `${aiu(n)} AIU`, "AIU not known")] : []),
    ...(use.usd ? [figure(use.usd, money, "dollars not known", "about ")] : []),
  ].join(" · ")}`;
}
