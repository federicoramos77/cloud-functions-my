import {test} from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import {makeNoveltyJudge} from "./judgeNovelty.js";
import {
  PARAPHRASED_PRAISE,
  PILOT_TRAINING_HISTORY,
  PRAISE_THEN_QUESTION,
  SUBSTANTIVE_QUESTION,
} from "./fixtures/pilotTraining.js";

const apiKey = process.env.OPENAI_API_KEY;
const live = process.env.LIVE_LLM_TESTS === "1" && Boolean(apiKey);
const judge = () => makeNoveltyJudge(new OpenAI({apiKey}), "novelty-live-test");

test("live: rewording praise of the pilot-training idea adds nothing new", {skip: !live}, async () => {
  for (const praise of PARAPHRASED_PRAISE) {
    assert.deepEqual(await judge()(PILOT_TRAINING_HISTORY, praise), [false], praise.join(" / "));
  }
});

test("live: an unasked question about the pilot-training app is new", {skip: !live}, async () => {
  assert.deepEqual(await judge()(PILOT_TRAINING_HISTORY, SUBSTANTIVE_QUESTION), [true]);
});

test("live: fresh praise is flagged while the question after it is kept", {skip: !live}, async () => {
  assert.deepEqual(await judge()(PILOT_TRAINING_HISTORY, PRAISE_THEN_QUESTION), [false, true]);
});
