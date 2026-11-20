import {test} from "node:test";
import assert from "node:assert/strict";
import {HistoryTurn} from "../chat/types.js";
import {composeProactiveMessage, NoveltyJudge} from "./composeProactiveMessage.js";
import {ProactiveDraft} from "./generateProactiveBubbles.js";
import {
  PARAPHRASED_PRAISE,
  PILOT_TRAINING_HISTORY,
  PRAISE_THEN_QUESTION,
  SUBSTANTIVE_QUESTION,
} from "./fixtures/pilotTraining.js";

const draft = (bubbleTexts: string[]): ProactiveDraft => ({bubbleTexts, imageHint: null});

const repeats = [...PARAPHRASED_PRAISE.flat(), PRAISE_THEN_QUESTION[0]];
const judgeFlaggingRepeats: NoveltyJudge =
  async (_history, candidate) => candidate.map((bubble) => !repeats.includes(bubble));
const judgeMustNotRun: NoveltyJudge = async () => assert.fail("the judge was consulted");

test("paraphrased praise of the pilot-training idea is never sent", async () => {
  for (const praise of PARAPHRASED_PRAISE) {
    const decision = await composeProactiveMessage(PILOT_TRAINING_HISTORY, draft(praise), judgeFlaggingRepeats);
    assert.deepEqual(decision, {kind: "skip", reason: "not-novel"});
  }
});

test("praise in front of a new question is dropped and only the question goes out", async () => {
  const decision = await composeProactiveMessage(
    PILOT_TRAINING_HISTORY, draft(PRAISE_THEN_QUESTION), judgeFlaggingRepeats
  );
  assert.deepEqual(decision, {kind: "send", bubbleTexts: [PRAISE_THEN_QUESTION[1]], imageHint: null});
});

test("a genuinely new question about the pilot-training app goes out", async () => {
  const decision = await composeProactiveMessage(
    PILOT_TRAINING_HISTORY, draft(SUBSTANTIVE_QUESTION), judgeFlaggingRepeats
  );
  assert.deepEqual(decision, {kind: "send", bubbleTexts: SUBSTANTIVE_QUESTION, imageHint: null});
});

test("the judge sees the conversation, including what the user said, and the candidate", async () => {
  let seen: {history: HistoryTurn[]; candidate: string[]} | undefined;
  await composeProactiveMessage(PILOT_TRAINING_HISTORY, draft(SUBSTANTIVE_QUESTION), async (history, candidate) => {
    seen = {history, candidate};
    return candidate.map(() => true);
  });
  assert.deepEqual(seen, {history: PILOT_TRAINING_HISTORY, candidate: SUBSTANTIVE_QUESTION});
});

test("when the model abstains nothing is sent and the judge is not consulted", async () => {
  const decision = await composeProactiveMessage(PILOT_TRAINING_HISTORY, null, judgeMustNotRun);
  assert.deepEqual(decision, {kind: "skip", reason: "model-abstained"});
});

test("when the user spoke last there is nothing to repeat, so the judge is skipped", async () => {
  const decision = await composeProactiveMessage(
    PILOT_TRAINING_HISTORY.slice(0, 2), draft(["how'd the checkride go"]), judgeMustNotRun
  );
  assert.deepEqual(decision, {kind: "send", bubbleTexts: ["how'd the checkride go"], imageHint: null});
});

test("an unavailable judge keeps the persona quiet rather than risking a repeat", async () => {
  const decision = await composeProactiveMessage(PILOT_TRAINING_HISTORY, draft(SUBSTANTIVE_QUESTION), async () => {
    throw new Error("openai down");
  });
  assert.deepEqual(decision, {kind: "skip", reason: "judge-unavailable"});
});

test("a judge verdict that doesn't cover every bubble is treated as unavailable", async () => {
  const decision = await composeProactiveMessage(
    PILOT_TRAINING_HISTORY, draft(PRAISE_THEN_QUESTION), async () => [true]
  );
  assert.deepEqual(decision, {kind: "skip", reason: "judge-unavailable"});
});
