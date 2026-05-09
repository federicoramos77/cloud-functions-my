import {test} from "node:test";
import assert from "node:assert/strict";
import {extractPhotoIntent} from "./photoPrompt.js";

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
