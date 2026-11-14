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

test("overnight-gap session boundary emits the 'new moment' directive", () => {
  // Madrid same tz. Last 2026-05-12 23:30 local (21:30Z). Now 2026-05-13
  // 09:30 local (07:30Z). The minute count would have read as
  // "earlier today" in the legacy path; the calendar-aware path should
  // promote it to a boundary.
  const out = buildSystemPrompt(persona, [], [], 4, {
    personaTimezone: "Europe/Madrid",
    userTimezone: "Europe/Madrid",
    nowISO: "2026-05-13T07:30:00Z",
    minutesSinceLastMessage: 600,
    lastMessageISO: "2026-05-12T21:30:00Z",
  });
  assert.match(out, /Last time you texted: late last night/);
  assert.match(out, /Treat this as a new moment in their day/);
  assert.doesNotMatch(out, /Pick up naturally/);
});

test("short same-day gap keeps the 'pick up naturally' directive", () => {
  const out = buildSystemPrompt(persona, [], [], 4, {
    personaTimezone: "Europe/Madrid",
    userTimezone: "Europe/Madrid",
    nowISO: "2026-05-13T13:00:00Z",
    minutesSinceLastMessage: 90,
    lastMessageISO: "2026-05-13T11:30:00Z",
  });
  assert.match(out, /Last time you texted: a couple of hours ago. Pick up naturally/);
  assert.doesNotMatch(out, /Treat this as a new moment/);
});

test("falls back to legacy bucket when lastMessageISO is absent", () => {
  // No lastMessageISO → describeGap not called; legacy minute bucket
  // drives the line. Keeps older callers working.
  const out = buildSystemPrompt(persona, [], [], 4, {
    personaTimezone: "Europe/Madrid",
    userTimezone: "Europe/Madrid",
    nowISO: "2026-05-13T13:00:00Z",
    minutesSinceLastMessage: 60 * 24 * 3,
  });
  assert.match(out, /3 days ago. Pick up naturally/);
});

test("tells the persona every bubble must add something, never the same praise reworded", () => {
  const prompt = buildSystemPrompt(persona, [], [], 4, sameTzContext);
  assert.match(prompt, /Each bubble adds something new/);
  assert.match(prompt, /same reaction or compliment/);
});

test("gap is measured to the turn's first message, not now", () => {
  const out = buildSystemPrompt(persona, [], [], 4, {
    personaTimezone: "Europe/Madrid",
    userTimezone: "Europe/Madrid",
    nowISO: "2026-11-14T07:43:00Z",
    minutesSinceLastMessage: 600,
    lastMessageISO: "2026-11-13T21:00:00Z",
    turnStartISO: "2026-11-13T21:40:00Z",
  });
  assert.doesNotMatch(out, /Last time you texted/);
});

test("session boundary before the turn start keeps the directive without 'just sent'", () => {
  const out = buildSystemPrompt(persona, [], [], 4, {
    personaTimezone: "Europe/Madrid",
    userTimezone: "Europe/Madrid",
    nowISO: "2026-11-14T10:00:00Z",
    minutesSinceLastMessage: 3000,
    lastMessageISO: "2026-11-12T10:00:00Z",
    turnStartISO: "2026-11-14T09:50:00Z",
  });
  const gapLine = out.split("\n").find((l) => l.includes("Last time you texted")) ?? "";
  assert.match(gapLine, /Last time you texted/);
  assert.doesNotMatch(gapLine, /just sent/);
});

test("tail timing line is rendered verbatim in the Right now block", () => {
  const line = "- They sent you 2 unanswered messages between 22:40 and 22:43 their time (10 hours ago). Reply knowing that time has passed.";
  const out = buildSystemPrompt(persona, [], [], 4, {...sameTzContext, tailTimingLine: line});
  assert.ok(out.includes(line));
});
