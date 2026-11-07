import {test} from "node:test";
import assert from "node:assert/strict";
import {buildProactiveSystemPrompt} from "./buildProactiveSystemPrompt.js";
import {PersonaContext} from "../chat/types.js";
import {PILOT_TRAINING_HISTORY} from "./fixtures/pilotTraining.js";
import {messagesSinceUserReply} from "./novelty.js";

const pablo: PersonaContext = {
  displayName: "Pablo",
  relationship: "friend",
  age: 30,
  gender: "man",
  personalityTraits: ["curious"],
  interests: ["aviation"],
  textingStyle: "casual",
  textingFrequency: "high",
};

test("lists what the persona already sent since the user's last reply", () => {
  const alreadySent = messagesSinceUserReply(PILOT_TRAINING_HISTORY);
  const prompt = buildProactiveSystemPrompt(pablo, "follow-up", null, [], [], alreadySent);
  for (const message of alreadySent) {
    assert.ok(prompt.includes(`- ${message}`), `missing already-sent message: ${message}`);
  }
  assert.match(prompt, /haven't replied/);
});

test("omits the already-sent block when the user spoke last", () => {
  const prompt = buildProactiveSystemPrompt(pablo, "follow-up", null, [], [], []);
  assert.doesNotMatch(prompt, /haven't replied/);
});

test("always lets the persona stay quiet with [skip]", () => {
  for (const alreadySent of [[], ["oh that's smart"]]) {
    const prompt = buildProactiveSystemPrompt(pablo, "spontaneous", null, [], [], alreadySent);
    assert.match(prompt, /\[skip\]/);
  }
});
