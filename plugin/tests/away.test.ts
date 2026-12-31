// A team on a server that nobody watches: turns that fail because the model provider does not answer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readMessage } from "../client/messages.ts";
import contribute from "../index.server.ts";
import { failed, LONG, refusal, succeeded, TRIES, type Away } from "../server/away.ts";
import { identityOf, openTeam } from "../server/team.ts";
import { setUp, settle, type Agent } from "./paseo.ts";

const MIN = 60_000, START = Date.parse("2026-12-28T00:00:00Z");
const DOWN = { message: "fetch failed: connect ECONNREFUSED" };

async function team(t: TestContext) {
  t.mock.method(console, "error", () => {});
  const x = setUp(t);
  t.mock.timers.enable({ apis: ["Date"], now: START });
  await x.create();
  for (const seat of ["api", "web"]) await x.call(x.seat("supervisor"), "assign", { seat, summary: `Change ${seat}`, ask: "Change it" });
  const sup = x.seat("supervisor"), api = x.seat("api"), web = x.seat("web");
  for (const a of [sup, api, web]) a.status = "idle";
  const before = x.sent.length, noted = x.notes.length;
  let watch = x.watch, look = async () => { await watch.look(); };
  const end = async (who: Agent, how: "completed" | "canceled" | { message: string; code?: string }) => {
    watch.turnEnded(who.id, identityOf(who.metadata)!, how === "canceled", "t", how === "completed", { provider: who.provider, ...(typeof how === "object" ? { failed: how } : {}) });
    await settle();
  };
  const fail = (who: Agent, error: { message: string; code?: string } = DOWN) => end(who, error);
  const retries = () => x.sent.slice(before).filter((s) => s.text.startsWith("[notice: retry]"));
  const reminders = () => x.sent.slice(before).filter((s) => s.text.startsWith("[reminder:"));
  const notes = () => x.notes.slice(noted);
  const state = () => JSON.parse(readFileSync(join(x.root, ".team/run/watch.json"), "utf8")).away as Away | undefined;
  const pass = async (ms: number) => { t.mock.timers.setTime(Date.now() + ms); await look(); };
  const view = (who: Agent) => watch.view(openTeam(x.root)!, x.root, identityOf(who.metadata)!.seat, who as never).map((p) => p.text).join(" ");
  const restart = () => { const fresh = x.restart(); watch = fresh.watch; look = async () => { await watch.look(); }; };
  const resume = async (who: Agent) => { watch.pickUp(who as never, identityOf(who.metadata)!); await watch.resume(x.paseo, who as never, identityOf(who.metadata)!); };
  return { x, sup, api, web, end, fail, retries, reminders, notes, state, pass, view, look: () => look(), restart, resume };
}

test("a night without the provider: 24 tries with longer pauses, one notification, then it stops and says how to go on", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  const times: number[] = [];
  let told = 0;
  for (let minute = 1; minute <= 14 * 60; minute++) {
    const sent = k.retries().length;
    await k.pass(MIN);
    if (!told && k.notes().length) told = minute;
    if (k.retries().length > sent) { times.push(minute); await k.fail(k.api); }
  }
  assert.equal(times.length, TRIES);
  assert.deepEqual(times.map((m, i) => m - (times[i - 1] ?? 0)), [1, 2, 5, 10, 20, ...Array(19).fill(30)]);
  assert.equal(times.at(-1), 608);
  assert.equal(told, 15);
  assert.equal(k.notes().length, 1);
  assert.match(k.notes()[0].title, /the model provider does not answer/);
  assert.match(k.retries()[0].text, /^\[notice: retry\] \[capsule → api\][\s\S]*not from the start[\s\S]*report on A-001 and end your turn\.$/);
  assert.equal(readMessage(k.retries()[0].text)?.length, 1, "the chat shows it as Capsule's own note");
  assert.equal(k.reminders().length, 0);
  assert.equal(k.state()!.out!.copilot.over, true);
  assert.match(k.view(k.api), /also after 24 tries\. Capsule stopped trying: once it is back, write to the supervisor/);
  assert.doesNotMatch(k.view(k.api), /No report/);

  // The user writes to the supervisor, the provider answers, and the others go on at once.
  await k.end(k.sup, "completed");
  await k.look();
  assert.deepEqual(k.retries().slice(TRIES).map((s) => s.to), ["api"]);
  assert.equal(k.view(k.api), "");
});

test("members that fail together are tried one at a time, and all go on once one gets through", async (t) => {
  const k = await team(t);
  for (const who of [k.api, k.web, k.sup]) await k.fail(who);
  await k.pass(MIN);
  assert.deepEqual(k.retries().map((s) => s.to), ["supervisor"]);
  await k.fail(k.sup);
  await k.pass(MIN);
  assert.equal(k.retries().length, 1, "two minutes now");
  await k.pass(MIN);
  assert.equal(k.retries().length, 2);
  await k.end(k.sup, "completed");
  await k.look();
  assert.deepEqual(k.retries().slice(2).map((s) => s.to).sort(), ["api", "web"]);
  await k.pass(MIN);
  assert.equal(k.retries().length, 4, "each once");
});

test("a refused key, no money and an unknown model are not tried again, and the user is told once for each", async (t) => {
  const k = await team(t);
  await k.fail(k.api, { message: "401 Unauthorized: invalid api key" });
  await k.fail(k.web, { message: "DeepSeek refused the key." });
  await k.fail(k.sup, { message: "402 no money left" });
  for (let i = 0; i < 60; i++) await k.pass(MIN);
  assert.equal(k.retries().length, 0);
  assert.equal(k.reminders().length, 0);
  assert.deepEqual(k.notes().map((n) => n.title).sort(), ["shop: api cannot go on", "shop: supervisor cannot go on"]);
  assert.match(k.view(k.web), /refused the key or login\. Capsule does not try this again/);
  await k.end(k.web, "completed");
  assert.equal(k.view(k.web).includes("refused"), false);
});

test("which failures time can heal", () => {
  for (const heals of ["fetch failed", "503 Service Unavailable", "429 Too Many Requests", "Overloaded", "DeepSeek could not be reached", "Request timed out", "You've hit your usage limit · resets 3am", "Claude Code process exited with code 1", "socket hang up"]) assert.equal(refusal(heals), undefined, heals);
  for (const stays of ["401 Unauthorized", "Incorrect API key provided", "insufficient_quota", "429 insufficient_quota", "Your credit balance is too low", "402 Payment Required", "model: claude-nope not found", "The model `x` does not exist", "400 model not allowed", "400 invalid_request_error", "prompt is too long: 210000 tokens"]) assert.ok(refusal(stays), stays);
  for (const [stays, why] of [["Authentication required", /key or login/], ["You have exceeded your monthly quota", /money or quota/], ["413 Request Entity Too Large", /too large/], ["input length and max_tokens exceed context limit", /too large/]] as const) assert.match(refusal(stays) ?? "", why, stays);
  for (const heals of ["429 rate limit exceeded", "529 overloaded_error", "getaddrinfo ENOTFOUND api.example.com", "503 upstream connect error (Request ID: 413:9F2)"]) assert.equal(refusal(heals), undefined, heals);
});

test("a turn that the user stopped is never tried again", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  await k.end(k.api, "canceled");
  await k.fail(k.web);
  await k.end(k.web, "canceled");
  for (let i = 0; i < 90; i++) await k.pass(MIN);
  assert.equal(k.retries().length, 0);
  assert.equal(k.notes().filter((n) => /provider/.test(n.title)).length, 0);
});

test("another message that starts a turn during the pause takes the place of the try", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  await k.fail(k.web);
  k.api.status = "running";
  await k.pass(10 * MIN);
  assert.equal(k.retries().length, 0, "its end will say what the provider does");
  k.api.status = "idle";
  await k.end(k.api, "completed");
  await k.look();
  assert.deepEqual(k.retries().map((s) => s.to), ["web"]);
});

test("nothing is tried for work that was cancelled, or a member that is gone", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  await k.fail(k.web);
  await k.x.call(k.sup, "close", { assignment: "A-001", outcome: "cancelled", note: "not needed" });
  k.web.archivedAt = new Date().toISOString();
  for (let i = 0; i < 90; i++) await k.pass(MIN);
  assert.equal(k.retries().length, 0);
  assert.equal(k.state(), undefined);
});

test("a restart or a sleeping machine brings no burst, loses no try and does not start the count again", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  await k.fail(k.web);
  await k.pass(MIN);
  await k.fail(k.api);
  k.restart();
  await k.look();
  assert.equal(k.retries().length, 1, "not due yet");
  t.mock.timers.setTime(Date.now() + 5 * 60 * MIN);
  await k.look();
  await k.look();
  assert.equal(k.retries().length, 2, "one, not one for every pause that was slept through");
  assert.equal(k.state()!.out!.copilot.tries, 2);
  assert.equal(k.reminders().length, 0);
});

test("a member that failed gets no reminder on top, also when the plugin reloads", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  k.restart();
  k.x.watch.pickUp(k.api as never, identityOf(k.api.metadata)!);
  await k.look();
  await settle();
  assert.equal(k.reminders().filter((s) => s.to === "api").length, 0);
});

test("brief answers between failures neither start the count again nor give extra tries", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  let seen = 0;
  for (let minute = 0; minute < 30; minute++) {
    await k.end(k.sup, "completed");
    await k.look();
    await k.pass(MIN);
    if (k.retries().length > seen) { seen = k.retries().length; await k.fail(k.api); }
  }
  assert.ok(seen <= 5, `${seen} messages in half an hour`);
  for (let minute = 0; minute < 20 * 60; minute++) {
    await k.end(k.sup, "completed");
    await k.look();
    await k.pass(MIN);
    if (k.retries().length > seen) { seen = k.retries().length; await k.fail(k.api); }
  }
  assert.equal(seen, TRIES + 1, "the tries, and the one that needs none");

  const away: Away = {};
  failed(away, "a", "api", "p", undefined, START);
  away.out!.p.tries = 3;
  succeeded(away, "a", "p", START + MIN);
  failed(away, "a", "api", "p", undefined, START + 40 * MIN);
  assert.equal(away.out!.p.tries, 0, "half an hour of answers: the next failure is a new outage");
});

test("a supervisor whose try is pending gets no restart message on top", async (t) => {
  const k = await team(t);
  await k.end(k.sup, "completed");
  await k.x.call(k.api, "report", { assignment: "A-001", result: "done" });
  k.sup.status = "idle";
  k.x.watch.turnStarted(k.sup.id, identityOf(k.sup.metadata)!);
  await k.fail(k.sup);
  k.sup.status = "closed";
  k.restart();
  const before = k.x.sent.length;
  await k.resume(k.sup);
  assert.equal(k.x.sent.slice(before).filter((s) => s.to === "supervisor").length, 0);
  await k.pass(MIN);
  assert.equal(k.retries().length, 1);
});

test("a turn that begins while the try is on its way takes its place", async (t) => {
  const k = await team(t), wake = k.x.compactor.wake.bind(k.x.compactor);
  await k.fail(k.api);
  t.mock.method(k.x.compactor, "wake", (...args: Parameters<typeof wake>) => { k.api.status = "running"; return wake(...args); });
  await k.pass(MIN);
  assert.equal(k.retries().length, 0);
  assert.equal(k.state()!.out!.copilot.tries, 0, "no try spent");
});

test("a refusal of a member without an assignment is still told", async (t) => {
  const k = await team(t);
  await k.x.call(k.sup, "close", { assignment: "A-001", outcome: "cancelled", note: "not needed" });
  await k.fail(k.api, { message: "401 Unauthorized" });
  await k.look();
  await k.look();
  assert.deepEqual(k.notes().map((n) => n.title).filter((n) => /cannot go on/.test(n)), ["shop: api cannot go on"]);
  assert.match(k.view(k.api), /refused the key/);
});

test("a notification that Paseo drops is sent again, and once it arrived not any more", async (t) => {
  const k = await team(t);
  let attempts = 0;
  t.mock.method(k.x.notifications, "send", async () => ({ status: ++attempts === 1 ? "suppressed" : "sent" }));
  await k.fail(k.api);
  await k.pass(LONG);
  for (let i = 0; i < 3; i++) await k.pass(MIN);
  assert.equal(attempts, 2);
});

test("after Capsule gave up, a member that had its message without a try is shown as stopped", async (t) => {
  const k = await team(t);
  await k.fail(k.api);
  await k.end(k.sup, "completed");
  await k.look();
  assert.equal(k.retries().length, 1, "the one without a try");
  await k.fail(k.api);
  for (let i = 0; i < TRIES; i++) { await k.pass(30 * MIN); await k.fail(k.api); }
  assert.equal(k.retries().length, TRIES + 1);
  await k.end(k.sup, "completed");
  for (let i = 0; i < 3; i++) await k.pass(30 * MIN);
  assert.equal(k.retries().length, TRIES + 1, "nothing more");
  assert.match(k.view(k.api), /Capsule stopped trying and sends it nothing more: once the provider is back, write to it in its chat/);
});

test("work that is cancelled while the try is on its way gets none, and no try is counted", async (t) => {
  const k = await team(t), wake = k.x.compactor.wake.bind(k.x.compactor);
  await k.fail(k.api);
  let cancelled = false;
  t.mock.method(k.x.compactor, "wake", async (...args: Parameters<typeof wake>) => {
    if (!cancelled && args[2].startsWith("[notice: retry]")) {
      cancelled = true;
      await k.x.call(k.sup, "close", { assignment: "A-001", outcome: "cancelled", note: "not needed" });
      k.api.status = "idle";
    }
    return wake(...args);
  });
  await k.pass(MIN);
  assert.ok(cancelled);
  assert.equal(k.retries().length, 0);
  assert.equal(k.state()?.out?.copilot.tries ?? 0, 0);
});

test("the plugin's turn hook passes the failure on", async (t) => {
  const k = await team(t);
  const hooks = new Map<string, (input: any, context: any) => Promise<any>>();
  const stop = contribute({ handle: () => {}, addHook: (name: string, fn: any) => void hooks.set(name, fn), notifications: k.x.notifications } as never) as () => Promise<void>;
  t.after(stop);
  await hooks.get("agent.turn.after")!({ agent: k.api, turnId: "t", outcome: { kind: "failed", error: DOWN } }, { paseo: k.x.paseo });
  await settle();
  assert.equal(k.state()!.out!.copilot.waiting[k.api.id], "api");
});
