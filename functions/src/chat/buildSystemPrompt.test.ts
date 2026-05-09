import {test} from "node:test";
import assert from "node:assert/strict";
import {buildSystemPrompt, PersonaContextBlock} from "./buildSystemPrompt.js";
import {PersonaContext} from "./types.js";

const persona: PersonaContext = {
  displayName: "Mira",
  relationship: "friend",
  age: 28,
  gender: "woman",
  personalityTraits: ["warm", "curious"],
  interests: ["coffee", "photography"],
  textingStyle: "casual",
  textingFrequency: "medium",
};

const sameTzContext: PersonaContextBlock = {
  personaTimezone: "Europe/Madrid",
  userTimezone: "Europe/Madrid",
  nowISO: "2026-05-09T21:00:00Z",
  minutesSinceLastMessage: 60 * 24 * 3,
};

const crossTzContext: PersonaContextBlock = {
  personaTimezone: "America/Argentina/Buenos_Aires",
  userTimezone: "Europe/Madrid",
  nowISO: "2026-05-09T21:00:00Z",
  minutesSinceLastMessage: undefined,
};

test("renders a same-tz Right now block without 'where your friend is'", () => {
  const out = buildSystemPrompt(persona, [], [], 4, sameTzContext);
  assert.match(out, /Right now:/);
  assert.match(out, /Where you are: Madrid/);
  assert.doesNotMatch(out, /Where your friend is/);
  assert.match(out, /3 days ago/);
});

test("renders a cross-tz Right now block with both location lines", () => {
  const out = buildSystemPrompt(persona, [], [], 4, crossTzContext);
  assert.match(out, /Where you are: Buenos Aires/);
  assert.match(out, /Where your friend is: Madrid/);
});

test("first conversation says 'first conversation' instead of a time-since line", () => {
  const out = buildSystemPrompt(persona, [], [], 1, crossTzContext);
  assert.match(out, /first conversation/i);
});

test("recent conversation omits the time-since line entirely", () => {
  const out = buildSystemPrompt(persona, [], [], 4, {
    ...sameTzContext,
    minutesSinceLastMessage: 5,
  });
  assert.doesNotMatch(out, /Last time you texted/);
  assert.doesNotMatch(out, /first conversation/i);
});

test("includes the date-recital rule", () => {
  const out = buildSystemPrompt(persona, [], [], 4, sameTzContext);
  assert.match(out, /Don't recite the date or time/);
});
