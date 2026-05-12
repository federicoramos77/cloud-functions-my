import {test} from "node:test";
import assert from "node:assert/strict";
import {coerceWardrobe} from "./generateWardrobe.js";

test("coerceWardrobe: valid input returns the object", () => {
  const input = {
    profile: (
      "Casual streetwear: oversized graphic tees, baggy light-wash jeans, white sneakers. " +
      "Cooler days she layers a thrifted denim jacket. Evening out: a slip dress or vintage blazer."
    ),
    sceneOutfits: {
      gym: "matching athletic set in muted olive, white running shoes",
      beach: "high-waisted bikini and an oversized linen shirt over it",
      swim: "one-piece swimsuit in deep red, hair up",
      formal: "black slip dress with strappy heels and gold hoops",
      sleep: "oversized band tee and cotton shorts",
    },
  };
  const out = coerceWardrobe(input);
  assert.notEqual(out, null);
  assert.equal(out?.profile, input.profile);
  assert.equal(out?.sceneOutfits.gym, input.sceneOutfits.gym);
});

test("coerceWardrobe: missing profile returns null", () => {
  const input = {
    sceneOutfits: {
      gym: "x", beach: "x", swim: "x", formal: "x", sleep: "x",
    },
  };
  assert.equal(coerceWardrobe(input), null);
});

test("coerceWardrobe: missing one sceneOutfits key returns null", () => {
  const input = {
    profile: "a profile sentence long enough to pass minLength rules.",
    sceneOutfits: {
      gym: "x", beach: "x", swim: "x", formal: "x",
      // sleep is missing
    },
  };
  assert.equal(coerceWardrobe(input), null);
});

test("coerceWardrobe: non-string values return null", () => {
  const input = {
    profile: 42,
    sceneOutfits: {gym: "x", beach: "x", swim: "x", formal: "x", sleep: "x"},
  };
  assert.equal(coerceWardrobe(input), null);
});

test("coerceWardrobe: trims whitespace from strings", () => {
  const input = {
    profile: "  Casual streetwear with a hint of thrift-store flair, very specific.  ",
    sceneOutfits: {
      gym: "  athletic set  ",
      beach: "bikini",
      swim: "swimsuit",
      formal: "dress",
      sleep: "pj set",
    },
  };
  const out = coerceWardrobe(input);
  assert.equal(out?.profile, "Casual streetwear with a hint of thrift-store flair, very specific.");
  assert.equal(out?.sceneOutfits.gym, "athletic set");
});
