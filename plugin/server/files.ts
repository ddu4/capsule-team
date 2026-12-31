// Reading and adding to the plugin's own files in .team/run/, so that one damaged line or file costs only itself.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mayWrite } from "./write-gate.ts";

const text = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const parsed = <T>(line: string): T | undefined => { try { return (JSON.parse(line) as T | null) ?? undefined; } catch { return undefined; } };

/** The lines that can be read, each as it is in the file and as a value. A line that a crash left half-written is skipped. */
export const readLines = <T>(path: string, ok: (value: T) => unknown): { line: string; value?: T }[] =>
  text(path).split("\n").filter(Boolean).map((line) => { const value = parsed<T>(line); return value && ok(value) ? { line, value } : { line }; });
export const readValues = <T>(path: string, ok: (value: T) => unknown): T[] => readLines(path, ok).flatMap(({ value }) => (value ? [value] : []));

/** Never fails: what it notes down has already happened, or is about to. After a half-written line, a new one starts. */
export function addLine(path: string, value: unknown, what: string) {
  try {
    mayWrite();
    appendFileSync(path, `${/[^\n]$/.test(text(path)) ? "\n" : ""}${JSON.stringify(value)}\n`);
  } catch (e) { console.error(`[capsule] could not record ${what}:`, e); }
}

/** For files that only save a repetition. A damaged one is as good as none. */
export function readJson<T>(path: string, none: T): T {
  if (!existsSync(path)) return none;
  const value = parsed<T>(readFileSync(path, "utf8"));
  if (value === undefined) console.error(`[capsule] ${path} is damaged and is ignored.`);
  return value ?? none;
}
