import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { tmpdir, write } from "./core/helpers/teamkit.ts";

// The daemon bundles index.server.ts with esbuild into one CommonJS script (compiler-build.js: format "cjs", write false).
// There import.meta.url is empty, so new URL(path, import.meta.url) throws "Invalid URL" and the plugin does not load.
// This looks at our own modules. What a dependency does shows only when the plugin is loaded: node tools/plugin.mjs check.
const files = (root: string, dir: string): string[] => (existsSync(join(root, dir)) ? readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(root, join(dir, e.name)) : /\.[cm]?[jt]sx?$/.test(e.name) ? [join(dir, e.name)] : [])) : []);
const readers = (root: string) => ["index.server.ts", ...files(root, "server"), ...files(root, "shared")].filter((f) => {
  const source = ts.createSourceFile(f, readFileSync(join(root, f), "utf8"), ts.ScriptTarget.ES2022, true);
  let hit = false;
  const visit = (n: ts.Node): void => { if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) hit = true; else ts.forEachChild(n, visit); };
  visit(source);
  return hit;
});

test("none of our modules that the daemon bundles for the server reads import.meta, whatever its file type", (t) => {
  assert.deepEqual(readers(join(import.meta.dirname, "..")), []);
  const root = tmpdir(t, "entry-"), use = "export const here = new URL('./x', import.meta.url);\n";
  write(join(root, "index.server.ts"), "// import.meta.url is only a word here\n");
  for (const f of ["server/a.mjs", "server/deep/b.js", "shared/c.cjs", "shared/d.mts", "server/e.tsx"]) write(join(root, f), use);
  assert.deepEqual(readers(root).sort(), ["server/a.mjs", "server/deep/b.js", "server/e.tsx", "shared/c.cjs", "shared/d.mts"]);
});
