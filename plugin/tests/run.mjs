// Runs node's test runner; `npm test -- tests/team.test.ts` runs only that file.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// On a Mac, /usr/bin/git is a starter that costs several times the git it starts, and the tests call git thousands of times.
function realGit() {
  if (process.platform !== "darwin") return null;
  try {
    const git = execFileSync("xcrun", ["--find", "git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    return existsSync(git) ? git : null;
  } catch {
    return null;
  }
}

// A folder that holds only git: git's own folder also has Xcode's older python3, which would make the compat tests skip.
const git = realGit();
const only = git && mkdtempSync(join(tmpdir(), "capsule-git-"));
if (only) {
  symlinkSync(git, join(only, "git"));
  process.env.PATH = `${only}${delimiter}${process.env.PATH}`;
  // Ctrl-C also reaches the tests; staying alive lets the folder be removed.
  process.on("SIGINT", () => {});
}

const args = process.argv.slice(2);
const files = args.filter((a) => a.endsWith(".ts"));
const flags = args.filter((a) => !a.endsWith(".ts"));
const run = spawnSync(
  process.execPath,
  // A test file that hangs ends as a failure; the slowest one takes a few minutes on a slow machine.
  ["--experimental-strip-types", "--no-warnings", "--test", "--test-timeout=900000", ...flags, ...(files.length ? files : ["tests/**/*.test.ts"])],
  { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" },
);
if (only) rmSync(only, { recursive: true, force: true });
process.exit(run.status ?? 1);
