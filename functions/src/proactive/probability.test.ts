import {test} from "node:test";
import assert from "node:assert/strict";
import {fireProbability, restraint} from "./probability.js";

test("restraint: full probability when nothing is unanswered", () => {
  assert.equal(restraint(0), 1.0);
});

test("restraint: eases off as unanswered fires accumulate", () => {
  assert.equal(restraint(1), 0.6);
  assert.equal(restraint(2), 0.15);
  assert.equal(restraint(4), 0.15);
});

test("restraint: hard-stops at 5 unanswered fires and beyond", () => {
  assert.equal(restraint(5), 0.0);
  assert.equal(restraint(6), 0.0);
  assert.equal(restraint(10), 0.0);
});

// Favourable inputs: peak awake hour, no cooldown drag, top frequency + mood.
// If the cap dominates, probability is still exactly zero.
const favourable = {
  textingFrequency: "high",
  localHour: 13,
  minsSinceLastFire: Number.POSITIVE_INFINITY,
  mood: "playful" as const,
};

test("fireProbability: collapses to zero at the cap regardless of other inputs", () => {
  assert.equal(fireProbability({...favourable, unansweredFiresInRow: 5}), 0);
  assert.equal(fireProbability({...favourable, unansweredFiresInRow: 9}), 0);
});

test("fireProbability: still positive just below the cap", () => {
  const p = fireProbability({...favourable, unansweredFiresInRow: 4});
  assert.ok(p > 0, `expected positive probability just below cap, got ${p}`);
});
