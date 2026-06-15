import {test} from "node:test";
import assert from "node:assert/strict";
import {buildPresetSelectionDoc} from "./buildPresetSelection.js";
import {PresetPersonaDoc} from "./presetTypes.js";

function fixture(overrides: Partial<PresetPersonaDoc> = {}): PresetPersonaDoc {
  return {
    presetId: "rosa",
    order: 6,
    gridTagline: "Steady hands.",
    displayName: "Rosa",
    relationship: "mentor",
    age: 56,
    gender: "woman",
    personalityTraits: ["grounded", "warm"],
    interests: ["meditation", "gardening"],
    textingStyle: "warm",
    textingFrequency: "medium",
    appearancePrompt: "older woman, silver hair",
    notes: "former ICU nurse",
    backstory: {
      birthday: "1969-03-02",
      birthplace: "Porto, Portugal",
      currentCity: "Lisbon, Portugal",
      family: {
        mother: {name: "Ana", alive: false, occupation: "seamstress", relationship: "close"},
        father: {name: "João", alive: false, occupation: "fisherman", relationship: "quiet"},
        siblings: [],
        extended: "large family in the north",
      },
      education: "Nursing school, Porto.",
      career: "ICU nurse for 30 years, now teaches mindfulness.",
      closeFriends: [{name: "Beatriz", howMet: "nursing school"}],
      currentRelationshipStatus: "widowed",
      formativeMoments: ["lost her husband at 50"],
      quirks: ["swims in the sea year-round"],
    },
    wardrobe: {
      profile: "linen and natural tones.",
      sceneOutfits: {gym: "", beach: "", swim: "", formal: "", sleep: ""},
    },
    referenceStoragePath: "presets/rosa/reference.webp",
    referenceURL: "https://example.com/ref",
    headshotStoragePath: "presets/rosa/headshot.webp",
    headshotURL: "https://example.com/head",
    fullBodyStoragePath: "presets/rosa/fullbody.webp",
    fullBodyURL: "https://example.com/full",
    ...overrides,
  };
}

test("copies descriptor fields verbatim and zeroes regenerateCount", () => {
  const doc = buildPresetSelectionDoc(fixture(), "Europe/Madrid");
  assert.equal(doc.displayName, "Rosa");
  assert.equal(doc.relationship, "mentor");
  assert.equal(doc.age, 56);
  assert.equal(doc.headshotURL, "https://example.com/head");
  assert.equal(doc.referenceStoragePath, "presets/rosa/reference.webp");
  assert.equal(doc.regenerateCount, 0);
  assert.deepEqual(doc.personalityTraits, ["grounded", "warm"]);
});

test("resolves timezone from the preset's currentCity, not the user's", () => {
  const doc = buildPresetSelectionDoc(fixture(), "America/New_York");
  assert.equal(doc.timezone, "Europe/Lisbon");
});

test("falls back to the user's timezone when the city is unresolvable", () => {
  const preset = fixture({
    backstory: {...fixture().backstory, currentCity: "Atlantis"},
  });
  const doc = buildPresetSelectionDoc(preset, "America/New_York");
  assert.equal(doc.timezone, "America/New_York");
});

test("notes defaults to null when absent", () => {
  const preset = fixture({notes: undefined});
  const doc = buildPresetSelectionDoc(preset, "UTC");
  assert.equal(doc.notes, null);
});

test("does not carry presentation fields onto the persona doc", () => {
  const doc = buildPresetSelectionDoc(fixture(), "UTC") as unknown as Record<string, unknown>;
  assert.equal(doc.order, undefined);
  assert.equal(doc.gridTagline, undefined);
  assert.equal(doc.presetId, undefined);
});
