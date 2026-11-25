import {test, type TestContext} from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import {buildSystemPrompt} from "./buildSystemPrompt.js";
import {generateChatReply} from "./chat.js";
import {describeCachedOutfits, isDistinctPhotoPlan, recentPhotoScenes} from "./chatPhotoContext.js";
import {ChatHistoryItem, PersonaContext} from "./types.js";
import {OUTFIT_TTL_MS} from "./usage.js";

const priorPhoto = "[I sent a photo: casual mirror selfie in the hallway]";
const fallback = "I'm staying in this sweater today.";
const history: ChatHistoryItem[] = [
  {role: "assistant", text: priorPhoto},
  {role: "user", text: "Could you change into a suit?"},
];

async function generateDraft(t: TestContext, scene: string, items = history, photosAvailable = true) {
  const draft = {
    bubbles: [{text: "Here you go!"}],
    photoIntent: {scene, textIfRepeated: fallback},
    userFactCandidates: [],
    selfFactCandidates: [{text: "I just put on a suit.", kind: "ongoing", importance: 0.5}],
  };
  const openai = new OpenAI({apiKey: "test"});
  const create = t.mock.method(openai.responses, "create", async ({text}: {text: {format: {name: string}}}) => {
    if (text.format.name === "chat_turn") return {id: "draft", output_text: JSON.stringify(draft)};
    assert.equal(text.format.name, "photo_composition");
    return {id: "comparison", output_text: JSON.stringify({distinct: true})};
  });
  const {reply} = await generateChatReply(openai, "test", "test prompt", items, "UTC", photosAvailable);
  return {reply, calls: create.mock.callCount()};
}

test("a repeated shot replaces the promise and its self-facts before image delivery", async (t) => {
  const {reply, calls} = await generateDraft(t, "[photo:selfie: mirror selfie in my hallway.]");
  assert.equal(calls, 1);
  assert.equal(reply?.photoScene, null);
  assert.deepEqual(reply?.bubbles, [fallback]);
  assert.deepEqual(reply?.selfFactCandidates, []);
});

test("a different shot reaches the normal photo path with its own caption and framing", async (t) => {
  const {reply, calls} = await generateDraft(t, "[photo:pov: my keys on the hallway table]");
  assert.equal(calls, 2);
  assert.equal(reply?.photoScene, "my keys on the hallway table");
  assert.equal(reply?.framing, "pov");
  assert.deepEqual(reply?.bubbles, ["Here you go!"]);
});

test("user photos and scenes from a previous day do not block a new photo", async (t) => {
  const old = new Date(Date.now() - 24 * 3600_000).toISOString();
  const {reply, calls} = await generateDraft(t, "casual mirror selfie in the hallway", [
    {role: "assistant", text: priorPhoto, sentAtISO: old},
    {role: "user", text: priorPhoto},
  ]);
  assert.equal(calls, 1);
  assert.equal(reply?.photoScene, "casual mirror selfie in the hallway");
});

test("an unavailable photo uses the text fallback without asking the model to compare scenes", async (t) => {
  const {reply, calls} = await generateDraft(t, "[photo:pov: my keys on the hallway table]", history, false);
  assert.equal(calls, 1);
  assert.equal(reply?.photoScene, null);
  assert.deepEqual(reply?.bubbles, [fallback]);
  assert.deepEqual(reply?.selfFactCandidates, []);
});

test("the chat model sees only outfits the renderer can still reuse", () => {
  const now = Date.now();
  const context = describeCachedOutfits({
    default: {savedAtMs: now, outfit: "gray sweater"},
    swim: {savedAtMs: now - OUTFIT_TTL_MS.swim, outfit: "blue swimsuit"},
  }, now);
  assert.match(context, /everyday: gray sweater/);
  assert.doesNotMatch(context, /blue swimsuit/);
  assert.equal(describeCachedOutfits(undefined, now), "");
});

test("recent photos stay in the comparison after a burst of text messages", () => {
  const now = Date.now();
  const intervening: ChatHistoryItem[] = Array(15).fill({role: "user", text: "hi"});
  const message: ChatHistoryItem = {role: "assistant", text: priorPhoto};
  assert.deepEqual(recentPhotoScenes([message, ...intervening], now), []);
  assert.deepEqual(recentPhotoScenes([{...message, sentAtISO: new Date(now).toISOString()}, ...intervening], now),
    ["casual mirror selfie in the hallway"]);
});

const persona: PersonaContext = {
  displayName: "Sam", age: 30, gender: "woman", relationship: "friend",
  textingStyle: "casual", textingFrequency: "medium", personalityTraits: [], interests: [],
};
const live = process.env.LIVE_LLM_TESTS === "1" && !!process.env.OPENAI_API_KEY;

test("live: decline an incompatible outfit in Arabic, allow an ordinary first selfie", {skip: !live}, async () => {
  const openai = new OpenAI();
  const now = Date.now();
  const clothes = describeCachedOutfits({default: {outfit: "gray sweater and jeans", savedAtMs: now}}, now);
  const prompt = buildSystemPrompt(persona, [], [], 3, undefined, clothes);
  const ask = (items: ChatHistoryItem[]) => generateChatReply(openai, "photo-reply-test", prompt, items, "UTC");
  const change = await ask([
    {role: "assistant", text: "أنا في البيت اليوم"},
    {role: "assistant", text: priorPhoto},
    {role: "user", text: "طيب غيري ملابسك وارسلي صورة بفستان سهرة"},
  ]);
  assert.equal(change.reply?.photoScene, null);
  assert.match(change.reply.bubbles.join(" "), /\p{Script=Arabic}/u);
  const ordinary = await ask([{role: "user", text: "Send me a selfie?"}]);
  assert.ok(ordinary.reply?.photoScene);
});

test("live: a paraphrased mirror selfie repeats the composition but a new viewpoint can keep the person", {skip: !live}, async () => {
  const openai = new OpenAI();
  const recent = ["full-length reflection of me in the hallway mirror, morning window light"];
  const compare = (scene: string) => isDistinctPhotoPlan(openai, "photo-reply-test", recent, scene, "selfie");
  assert.equal(await compare("standing head to toe in front of the hall mirror with my phone, smiling"), false);
  assert.equal(await compare("close-up front camera selfie from above, seated with my cat curled on my shoulder"), true);
});
