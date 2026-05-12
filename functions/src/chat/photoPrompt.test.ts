import {test} from "node:test";
import assert from "node:assert/strict";
import {classifyScene, extractPhotoIntent, buildChatPhotoPrompt} from "./photoPrompt.js";
import type {PersonaContext} from "./types.js";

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

test("buildChatPhotoPrompt: includes the outfit section", () => {
  const prompt = buildChatPhotoPrompt(
    {gender: "woman", age: 27} as PersonaContext,
    "in the kitchen making coffee",
    "oversized white tee, light-wash baggy jeans, white sneakers"
  );
  assert.ok(prompt.includes("Outfit (today): oversized white tee"));
  assert.ok(prompt.includes("Ignore the clothes in the reference image"));
});

test("buildChatPhotoPrompt: drops the old 'lived-in clothes' phrase", () => {
  const prompt = buildChatPhotoPrompt(
    {gender: "man", age: 30} as PersonaContext,
    "at the cafe",
    "navy henley, dark jeans, brown loafers"
  );
  assert.equal(prompt.includes("lived-in clothes"), false);
});

test("buildChatPhotoPrompt: includes scene and identity instructions", () => {
  const prompt = buildChatPhotoPrompt(
    {gender: "nonbinary", age: 24} as PersonaContext,
    "on the rooftop at sunset",
    "linen jumpsuit and white slip-ons"
  );
  assert.ok(prompt.includes("on the rooftop at sunset"));
  assert.ok(prompt.includes("face, hair, skin tone"));
});

test("buildChatPhotoPrompt: with anchor image, calls out the two-image roles", () => {
  const prompt = buildChatPhotoPrompt(
    {gender: "woman", age: 27} as PersonaContext,
    "in the kitchen making coffee",
    "oversized white tee, light-wash baggy jeans, white sneakers",
    true
  );
  // Identity vs. outfit roles must be unambiguous.
  assert.ok(prompt.includes("Image 1"));
  assert.ok(prompt.includes("Image 2"));
  assert.ok(prompt.includes("outfit reference"));
  // No leftover single-image phrasing — would confuse the model.
  assert.ok(!prompt.includes("Ignore the clothes in the reference image"));
});

test("buildChatPhotoPrompt: without anchor, keeps single-image identity wording", () => {
  const prompt = buildChatPhotoPrompt(
    {gender: "woman", age: 27} as PersonaContext,
    "in the kitchen making coffee",
    "oversized white tee, light-wash baggy jeans, white sneakers"
  );
  assert.ok(prompt.includes("Ignore the clothes in the reference image"));
  assert.ok(!prompt.includes("Image 2"));
});
