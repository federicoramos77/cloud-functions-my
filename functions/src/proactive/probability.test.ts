import {test} from "node:test";
import assert from "node:assert/strict";
import {fireProbability, pickArchetype, restraint} from "./probability.js";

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
  minsSinceUserActivity: Number.POSITIVE_INFINITY,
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

test("fireProbability: zero while the user was chatting within the hard cooldown", () => {
  const p = fireProbability({...favourable, unansweredFiresInRow: 0, minsSinceUserActivity: 10});
  assert.equal(p, 0);
});

test("fireProbability: recent user activity drags like a recent fire", () => {
  const afterChat = fireProbability({...favourable, unansweredFiresInRow: 0, minsSinceUserActivity: 45});
  const afterFire = fireProbability({...favourable, unansweredFiresInRow: 0, minsSinceLastFire: 45});
  assert.equal(afterChat, afterFire);
});

test("pickArchetype: no second follow-up while one is still unanswered", () => {
  const alwaysFollowUp = () => 0;
  assert.equal(pickArchetype(0, alwaysFollowUp), "follow-up");
  assert.equal(pickArchetype(1, alwaysFollowUp), "spontaneous");
});
