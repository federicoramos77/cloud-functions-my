import {test} from "node:test";
import assert from "node:assert/strict";
import {fallbackOutfitFromProfile} from "./dailyOutfit.js";

test("fallbackOutfitFromProfile: returns first sentence trimmed", () => {
  const profile = "Casual streetwear: oversized tees and baggy jeans. Cooler days: a thrifted flannel.";
  assert.equal(
    fallbackOutfitFromProfile(profile),
    "Casual streetwear: oversized tees and baggy jeans"
  );
});

test("fallbackOutfitFromProfile: handles profile with no punctuation by clamping to 200 chars", () => {
  const profile = "x".repeat(400);
  const out = fallbackOutfitFromProfile(profile);
  assert.equal(out.length, 200);
});

test("fallbackOutfitFromProfile: handles empty profile", () => {
  assert.equal(fallbackOutfitFromProfile(""), "");
});

test("fallbackOutfitFromProfile: respects question marks and exclamations", () => {
  const profile = "Always wearing something colorful! Maybe a yellow trench, maybe a green skirt.";
  assert.equal(fallbackOutfitFromProfile(profile), "Always wearing something colorful");
});
