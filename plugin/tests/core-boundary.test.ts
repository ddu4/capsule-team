// server/core is Capsule's own board and knowledge code and must run without Paseo. No file there may import Paseo, directly or through any file it imports.
// The files are parsed with TypeScript and imports are resolved the way the project resolves them (tsconfig.json: Bundler, so `./x.js` finds `x.ts`, and paths aliases work).
// An import that is not a plain string, or that cannot be resolved, counts as a violation: it could lead anywhere.
import assert from "node:assert/strict";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { tmpdir, write } from "./core/helpers/teamkit.ts";

const PLUGIN = resolve(import.meta.dirname, "..");
const CORE = join(PLUGIN, "server/core");
const PASEO = /(^|[\\/])node_modules[\\/](@getpaseo[\\/]|paseo([\\/]|$))/i;
const NAMED = /^(@getpaseo\/|paseo(\/|$))/i;

const options = (tsconfig: string): ts.CompilerOptions => {
  const read = ts.readConfigFile(tsconfig, ts.sys.readFile);
  return ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(tsconfig)).options;
};
const filesIn = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? filesIn(join(dir, f)) : /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(f) ? [join(dir, f)] : []));

/** Each import, re-export, import() and require() in a file: its text, or undefined when it is not a plain string. */
function specifiers(file: string): (string | undefined)[] {
  const source = ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest, true);
  const found: (string | undefined)[] = [];
  const literal = (n: ts.Node | undefined) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined);
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) found.push(literal(n.moduleSpecifier));
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) found.push(literal(n.moduleReference.expression));
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) found.push(literal(n.argument.literal));
    else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) found.push(literal(n.arguments[0]));
    ts.forEachChild(n, visit);
  };
  visit(source);
  return found;
}

/** Every path from a file under `dir` to Paseo, and every import on the way that cannot be followed. */
export function paseoImports(dir: string, tsconfig = join(PLUGIN, "tsconfig.json")): string[] {
  const opts = options(tsconfig);
  const found: string[] = [];
  const seen = new Set<string>();
  const shown = (p: string) => relative(dirname(dir), p);
  const visit = (file: string, chain: string[]) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of specifiers(file)) {
      const here = [...chain, shown(file)];
      if (spec === undefined) { found.push(`${here.join(" -> ")} -> an import that is not a plain string`); continue; }
      if (NAMED.test(spec)) { found.push(`${here.join(" -> ")} -> ${spec}`); continue; }
      if (spec.startsWith("node:") || builtinModules.includes(spec)) continue;
      const resolved = ts.resolveModuleName(spec, file, opts, ts.sys).resolvedModule;
      if (!resolved) { found.push(`${here.join(" -> ")} -> ${spec} (cannot be resolved)`); continue; }
      const real = realpathSync(resolved.resolvedFileName);
      // An npm alias (`"x": "npm:@getpaseo/client"`) keeps the real package name in packageId.
      const identity = resolved.packageId?.name ?? "";
      if (PASEO.test(resolved.resolvedFileName) || PASEO.test(real) || NAMED.test(identity)) found.push(`${here.join(" -> ")} -> ${spec} (${shown(real)})`);
      else if (!resolved.isExternalLibraryImport && existsSync(real)) visit(real, here);
    }
  };
  for (const f of filesIn(dir)) visit(f, []);
  return found;
}

test("nothing under server/core imports Paseo, directly or through another file", () => {
  assert.ok(filesIn(CORE).length >= 5, "the core files were found");
  assert.deepEqual(paseoImports(CORE), []);
});

test("the check sees Paseo behind a .js specifier, export *, a template literal, a comment line, an alias and require", (t) => {
  const dir = tmpdir(t);
  const config = join(dir, "tsconfig.json");
  write(config, JSON.stringify({ compilerOptions: { moduleResolution: "Bundler", module: "ESNext", allowImportingTsExtensions: true, noEmit: true, baseUrl: ".", paths: { "@lib/*": ["lib/*"] } } }));
  write(join(dir, "node_modules/@getpaseo/client/index.d.ts"), "export const x: number;\n");
  write(join(dir, "node_modules/@getpaseo/client/package.json"), '{"name":"@getpaseo/client","types":"index.d.ts"}');
  let n = 0;
  const only = (core: string, outside: Record<string, string> = {}) => {
    const k = `k${n++}`;
    write(join(dir, k, "core/a.ts"), core);
    for (const [f, text] of Object.entries(outside)) write(join(dir, f.startsWith("lib/") ? f : join(k, f)), text);
    return paseoImports(join(dir, k, "core"), config).map((l) => l.replace(`${k}/`, "")).sort();
  };
  assert.deepEqual(only(`export * from "../adapter.js";\n`, { "adapter.ts": `export * from "@getpaseo/client";\n` }), ["core/a.ts -> adapter.ts -> @getpaseo/client"]);  assert.equal(only(`// import("x")\nconst m = await import(\`@getpaseo/client\`);\n`).length, 1, "template literal without substitution");
  assert.equal(only("const n = 'x';\nconst m = await import(`@getpaseo/${n}`);\n").length, 1, "a computed import is a violation");
  assert.equal(only(`const m = require("@getpaseo/client"); // trailing comment\n`).length, 1);
  assert.equal(only(`import type { X } from "@lib/p";\n`, { "lib/p.ts": `import "@getpaseo/client";\n` }).length, 1, "through a paths alias");
  assert.equal(only(`import "not-installed";\n`).length, 1, "an unresolvable import is a violation");
  write(join(dir, "node_modules/paseo-adapter/index.d.ts"), "export const x: number;\n");
  write(join(dir, "node_modules/paseo-adapter/package.json"), '{"name":"@getpaseo/client","version":"0.22.1","types":"index.d.ts"}');
  assert.equal(only(`import { x } from "paseo-adapter";\n`).length, 1, "an npm alias of a Paseo package");
  assert.equal(only(`const m = require("@getpaseo/client");\n`).length, 1);
  const kind = (ext: string, text: string) => {
    const k = `k${n++}`;
    write(join(dir, k, `core/a.${ext}`), text);
    return paseoImports(join(dir, k, "core"), config).length;
  };
  assert.equal(kind("cts", `import x = require("@getpaseo/client");\n`), 1, ".cts");
  assert.equal(kind("cjs", `const m = require("@getpaseo/client");\n`), 1, ".cjs");
  assert.deepEqual(only(`import { join } from "node:path";\nexport const x = 1;\n`), []);
  assert.deepEqual(only(`// import "@getpaseo/client";\nconst s = "@getpaseo/client";\n`), [], "a comment or a string is not an import");
});
