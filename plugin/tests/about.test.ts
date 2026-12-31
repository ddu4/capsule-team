import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { aboutLine, runningLine } from "../client/about.ts";
import { updated, version } from "../shared/version.ts";

test("the line under the team column names the version and the day of that version, whatever the time zone", () => {
  assert.equal(aboutLine("0.2.0", "2026-12-03"), "Capsule 0.2.0 · updated 3 Dec 2026");
  assert.equal(aboutLine("0.2.0", "2026-01-31"), "Capsule 0.2.0 · updated 31 Jan 2026");
  assert.equal(aboutLine("0.2.0", "garbage"), "Capsule 0.2.0 · updated at an unknown date");
  assert.match(aboutLine(version, updated), new RegExp(`^Capsule ${version.replace(/\./g, "\\.")} · updated \\d{1,2} [A-Z][a-z]{2} \\d{4}$`));
});

test("the line names both versions when Paseo runs another one than the screen", () => {
  const screen = { version: "0.2.0", updated: "2026-12-23" };
  assert.equal(runningLine(screen, { ...screen }), "Capsule 0.2.0 · updated 23 Dec 2026");
  assert.equal(runningLine(screen, { version: "0.3.0", updated: "2027-01-02" }), "This screen is Capsule 0.2.0 · updated 23 Dec 2026, but Paseo runs Capsule 0.3.0 · updated 2 Jan 2027. Reload the app.");
  assert.match(runningLine(screen, undefined), /but Paseo runs an older version\. Reload the app\.$/);
});

test("a version with a pre-release part is shown whole and told apart from its neighbours", () => {
  const versions = ["0.3.0", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0", "1.0.1-beta"], updated = "2026-12-30";
  for (const [i, older] of versions.slice(0, -1).entries()) {
    for (const [screen, server] of [[older, versions[i + 1]], [versions[i + 1], older]]) {
      assert.match(runningLine({ version: screen, updated }, { version: server, updated }), new RegExp(`^This screen is Capsule ${screen.replaceAll(".", "\\.")} ·.*Paseo runs Capsule ${server.replaceAll(".", "\\.")} ·`));
      assert.equal(runningLine({ version: server, updated }, { version: server, updated }), aboutLine(server, updated));
    }
  }
});


test("the date of this version is set, a real day, and not in the future", () => {
  assert.match(updated, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(`${updated}T00:00:00Z`).toISOString().slice(0, 10), updated, "a real calendar day");
  assert.ok(updated <= new Date().toISOString().slice(0, 10) || updated <= new Date().toLocaleDateString("sv"), "not after today");
});

test("the version in shared/version.ts is the one in package.json, which package-lock.json repeats", () => {
  const read = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
  assert.equal(read("package.json").version, version);
  assert.equal(read("package-lock.json").version, version);
  assert.equal(read("package-lock.json").packages[""].version, version);
});
