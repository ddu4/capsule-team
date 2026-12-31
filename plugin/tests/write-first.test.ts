// The user's first message starts a product member's chat, which then is the member's chat for all that follows.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DRAFT_LABEL, draftLine } from "../client/status.ts";
import { createTeam, openTeam, paseoLocal, startByUser } from "../server/team.ts";
import { WAIT } from "../server/queue.ts";
import { userMessage } from "../server/user-words.ts";
import { setUp } from "./paseo.ts";

const seats = [
  { name: "product", owns: [], kind: "product" as const, subject: "what to build", model: "copilot/m" },
  { name: "api", owns: ["api/**"], model: "copilot/m" },
];
const words = "Let us plan the login page first.";

async function team(t: TestContext) {
  const x = setUp(t);
  await createTeam(x.paseo, { workspaceId: "w1", name: "shop", goal: "Build a shop.", supervisorModel: "copilot/m", seats, limits: { members: 2, models: ["copilot/m"] } });
  return { x, board: openTeam(x.root)! };
}
const write = (x: ReturnType<typeof setUp>, member = "product", said = words) => startByUser(x.paseo, openTeam(x.root)!, member, said, (id, sent) => {
  x.approvals.origins.openings.set(id, sent);
  return () => x.approvals.origins.openings.delete(id);
});
const to = (x: ReturnType<typeof setUp>, seat: string) => x.sent.filter((m) => m.to === seat);

test("a product member nobody wrote to has no chat; the user's message starts it in its role, once, and assignments go into that chat", async (t) => {
  const { x } = await team(t);
  assert.equal(x.agents.size, 1);
  await write(x);
  const product = x.seat("product");
  assert.match(to(x, "product")[0].text, /^You are the "product" member of the "shop" team/);
  assert.match(to(x, "product")[0].text, /The user opened this chat[\s\S]*\n\nLet us plan the login page first\.$/);
  await assert.rejects(write(x), /has a chat already/);
  assert.equal(to(x, "product").length, 1);
  await x.call(x.seat("supervisor"), "assign", { seat: "product", summary: "Plan", ask: "Plan the login page", depth: "quick" });
  assert.equal(x.seat("product").id, product.id);
  assert.equal(x.agents.size, 2);
  assert.match(to(x, "product")[1].text, /^\[type: \w+\] \[assignment: A-\d+ r1\]/);
});

test("no second chat is started while Paseo cannot say whether there is one, or once another was started meanwhile", async (t) => {
  const { x } = await team(t);
  await write(x);
  const agents = x.paseo.agents as { ref: (id: string) => { refresh: () => Promise<unknown> } }, ref = agents.ref;
  const refreshing = (refresh: () => Promise<unknown>) => { agents.ref = (id) => ({ ...ref(id), refresh }); };
  refreshing(async () => { throw new Error("no connection"); });
  await assert.rejects(write(x), /did not say whether product has a chat/);
  x.seat("product").archivedAt = new Date().toISOString();
  refreshing(async () => {
    openTeam(x.root)!.updateLocal((l) => { l.seats!.product = "another"; });
    return { agent: x.seat("product") };
  });
  await assert.rejects(write(x), /has a chat already/);
  assert.equal(to(x, "product").length, 1);
});

test("only a product member's chat starts with the user's message, and a chat that Paseo did not make is not kept", async (t) => {
  const { x } = await team(t);
  await assert.rejects(write(x, "api"), /Only a product member/);
  x.fail.hold = async () => { throw new Error("no connection"); };
  await assert.rejects(write(x), /no connection/);
  const board = openTeam(x.root)!;
  assert.equal(board.local().seats?.product, undefined);
  assert.equal(paseoLocal(board)?.opened?.product, undefined);
  assert.equal(x.approvals.origins.openings.size, 0);
});

test("the turn the user's first message starts is theirs, and their words in it count as theirs, not Capsule's", async (t) => {
  const { x } = await team(t);
  await write(x);
  const product = x.seat("product"), turn = x.turn(product, { text: to(x, "product")[0].text, by: "user" });
  assert.ok(turn);
  assert.equal(await x.approvals.origins.lockOf(x.paseo, product.id), undefined);
  const opened = paseoLocal(openTeam(x.root)!)!.opened!.product;
  assert.equal((await userMessage(x.paseo, product.id, words, opened))?.message, words);
  assert.equal(await userMessage(x.paseo, product.id, words), undefined);
  assert.equal(await userMessage(x.paseo, product.id, "No assignment is open.", opened), undefined);
});

test("a start that answers too late may still deliver the words, and the text over the kept draft says neither", async (t) => {
  const { x } = await team(t);
  const wait = WAIT.paseo;
  t.after(() => { WAIT.paseo = wait; });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  x.fail.hold = () => held;
  WAIT.paseo = 50;
  // The screen drops the draft only on success, so this rejection keeps it in the box.
  await assert.rejects(write(x), /it is not known whether product's chat was started/);
  release();
  while (!to(x, "product").length) await new Promise((r) => setTimeout(r, 5));
  assert.match(to(x, "product")[0].text, /Let us plan the login page first\.$/);
  assert.equal(DRAFT_LABEL, "Your draft");
  assert.equal(draftLine("product"), "Look in product's chat before you send this: it may have arrived.");
});
