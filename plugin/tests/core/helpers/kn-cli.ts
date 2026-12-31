import { readFileSync } from "node:fs";
import { knMain } from "../../../server/core/kn.ts";

const [teamDir, ...args] = process.argv.slice(2);
const r = knMain(args, { teamDir, env: process.env as Record<string, string>, cwd: process.cwd(), stdin: () => readFileSync(0, "utf8") });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.code;
