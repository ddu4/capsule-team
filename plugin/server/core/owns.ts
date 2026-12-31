// Folder ownership globs. The last matching pattern decides.
import { posix } from "node:path";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function ownsRe(pattern: string): RegExp {
  let pat = pattern.replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  if (pat.endsWith("/")) pat += "**";
  else if (!/[*?]/.test(pat)) return new RegExp("^" + escape(pat) + "(?:/[^\\n]*)?$", "u");
  const out = pat.replace(/\*\*\/|\*\*|\*|\?|[^*?]+/g, (m) =>
    m === "**/" ? "(?:[^\\n]*/)?" : m === "**" ? "[^\\n]*" : m === "*" ? "[^/]*" : m === "?" ? "[^/]" : escape(m));
  return new RegExp("^" + out + "$", "u");
}

/** Does `path` (relative to the workspace) fall in a seat's `owns` globs? */
export function ownsMatch(path: string, patterns: readonly string[]): boolean {
  const p = posix.normalize(path).replace(/^\/+/, "");
  let owned = false;
  for (const x of patterns) {
    const body = x.replace(/^!/, "");
    if (body && ownsRe(body).test(p)) owned = !x.startsWith("!");
  }
  return owned;
}
