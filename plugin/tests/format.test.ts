// A change of the files' format, tried with a made-up one: nothing that ships needs a conversion yet.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CONVERSIONS, type Conversion } from "../server/format.ts";
import { findTeam, problemIn, readRoster, rememberContext } from "../server/team.ts";
import { IDENTITY } from "../shared/team.ts";
import { version } from "../shared/version.ts";
import { adopt, FILES, settle, setUp } from "./paseo.ts";

/** Adds a file, and changes two. */
const madeUp: Conversion = (read) => ({ "team.toml": read("team.toml")!.replace('name = "shop"', 'name = "shop 2"'), "board.md": read("board.md")!.replace("# Team board: shop", "# Board"), "run/extra.json": "{}" });
function withConversion(t: TestContext, ...steps: Conversion[]) {
  CONVERSIONS.push(...steps);
  const undo = () => { CONVERSIONS.length = 0; };
  t.after(undo);
  return undo;
}
