import {test} from "node:test";
import assert from "node:assert/strict";
import {classifyScene, extractPhotoIntent} from "./photoPrompt.js";

test("extracts a selfie marker", () => {
  const out = extractPhotoIntent("hey look\n[photo:selfie: at the kitchen counter]");
  assert.equal(out.cleaned, "hey look");
  assert.equal(out.scene, "at the kitchen counter");
  assert.equal(out.framing, "selfie");
});

test("extracts a pov marker", () => {
  const out = extractPhotoIntent("look at this\n[photo:pov: my coffee on the counter]");
  assert.equal(out.cleaned, "look at this");
  assert.equal(out.scene, "my coffee on the counter");
  assert.equal(out.framing, "pov");
});

test("legacy bare marker defaults to selfie", () => {
  const out = extractPhotoIntent("[photo: in the park]");
  assert.equal(out.scene, "in the park");
  assert.equal(out.framing, "selfie");
});

test("returns null scene + selfie default when no marker present", () => {
  const out = extractPhotoIntent("just text");
  assert.equal(out.cleaned, "just text");
  assert.equal(out.scene, null);
  assert.equal(out.framing, "selfie");
});

test("strips multiple markers, keeps only the first", () => {
  const out = extractPhotoIntent("hey\n[photo:pov: thing one]\n[photo:selfie: thing two]");
  assert.equal(out.scene, "thing one");
  assert.equal(out.framing, "pov");
  assert.doesNotMatch(out.cleaned, /\[photo/);
});

test("is case insensitive on the framing token", () => {
  const out = extractPhotoIntent("[photo:SELFIE: blah]");
  assert.equal(out.framing, "selfie");
});

test("classifyScene: swim keywords win over beach", () => {
  assert.equal(classifyScene("at the beach pool with friends"), "swim");
  assert.equal(classifyScene("trying on a new bikini"), "swim");
});

test("classifyScene: beach keywords match plain shore words", () => {
  assert.equal(classifyScene("walking on the beach at sunset"), "beach");
  assert.equal(classifyScene("at the boardwalk eating ice cream"), "beach");
});

test("classifyScene: gym keywords match common workout words", () => {
  assert.equal(classifyScene("post-yoga selfie"), "gym");
  assert.equal(classifyScene("just finished a run"), "gym");
  assert.equal(classifyScene("hiking up the trail"), "gym");
});

test("classifyScene: formal keywords match wedding-ish scenes", () => {
  assert.equal(classifyScene("at my cousin's wedding"), "formal");
  assert.equal(classifyScene("fancy dinner downtown"), "formal");
});

test("classifyScene: sleep requires pj keyword OR in-bed + tired word", () => {
  assert.equal(classifyScene("just woke up in bed"), "sleep");
  assert.equal(classifyScene("morning vibes in bed"), "sleep");
  assert.equal(classifyScene("in my pajamas reading"), "sleep");
  // Bedroom alone doesn't trigger sleep — fall through to null:
  assert.equal(classifyScene("in the bedroom doing makeup"), null);
});

test("classifyScene: word boundaries — substrings don't trigger", () => {
  // "shore" must match the word, not "offshoreline"
  assert.equal(classifyScene("offshore wind farm visible from the deck"), null);
  // "run" must match the word, not "runner-up"
  assert.equal(classifyScene("at a runner-up ceremony"), "formal");
});

test("classifyScene: nothing matches → null", () => {
  assert.equal(classifyScene("having coffee at the corner cafe"), null);
  assert.equal(classifyScene(""), null);
});
