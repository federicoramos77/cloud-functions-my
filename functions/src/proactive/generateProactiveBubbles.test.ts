import {test} from "node:test";
import assert from "node:assert/strict";
import {parseProactiveOutput} from "./generateProactiveBubbles.js";

test("a bare [skip] means the persona has nothing new to say", () => {
  for (const raw of ["[skip]", "  [SKIP]\n", "[ skip ]"]) {
    assert.equal(parseProactiveOutput(raw), null);
  }
});

test("a [skip] bubble mixed with text still skips instead of leaking the marker", () => {
  assert.equal(parseProactiveOutput("hmm\n\n[skip]"), null);
});

test("regular output splits into bubbles", () => {
  assert.deepEqual(parseProactiveOutput("wait\n\nhow'd the checkride go"), {
    bubbleTexts: ["wait", "how'd the checkride go"],
    imageHint: null,
  });
});

test("the snap marker is pulled out of the bubbles", () => {
  assert.deepEqual(parseProactiveOutput("look at this\n\n[snap: coffee on a cockpit seat]"), {
    bubbleTexts: ["look at this"],
    imageHint: {scene: "coffee on a cockpit seat", caption: null},
  });
});
