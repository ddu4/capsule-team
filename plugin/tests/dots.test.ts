import assert from "node:assert/strict";
import { test } from "node:test";
import { brightness, PATH, ROUND_MS, STEPS, Ticker } from "../client/dots.ts";

test("the light runs round the six dots in six even steps: one full, fading behind it, one or two off", () => {
  assert.equal(STEPS, 6);
  assert.ok(ROUND_MS < 1000 && ROUND_MS > 700);
  const seen = new Set<number>();
  for (let s = 0; s < STEPS; s++) {
    const b = brightness(s);
    assert.equal(b.filter((v) => v === 1).length, 1);
    assert.equal(b[PATH[s]], 1, "the head moves along the path");
    assert.ok(b.filter((v) => v === 0).length >= 1 && b.filter((v) => v === 0).length <= 2);
    seen.add(PATH[s]);
  }
  assert.equal(seen.size, 6);
  assert.deepEqual(brightness(6), brightness(0));
});

test("one shared timer: it runs only while someone listens, and all listeners see the same step", () => {
  let tick = () => {}, started = 0, cleared = 0;
  const t = new Ticker({ set: (f) => { started++; tick = f; return 1; }, clear: () => { cleared++; } });
  const a: number[] = [], b: number[] = [];
  const offA = t.subscribe((s) => a.push(s)), offB = t.subscribe((s) => b.push(s));
  assert.equal(started, 1);
  tick(); tick();
  assert.deepEqual(a.slice(-2), [1, 2]);
  assert.deepEqual(b.slice(-2), [1, 2]);
  offA();
  assert.equal(cleared, 0);
  offB();
  assert.equal(cleared, 1);
  assert.equal(t.running, false);
});
