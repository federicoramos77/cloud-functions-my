import {test} from "node:test";
import assert from "node:assert/strict";
import {HistoryTurn} from "../chat/types.js";
import {appendSentMessages, historyAfterChatReply, lastUserMessage, messagesSinceUserReply} from "./novelty.js";
import {PILOT_TRAINING_HISTORY} from "./fixtures/pilotTraining.js";

test("messagesSinceUserReply returns everything the persona sent after the user's last message", () => {
  assert.deepEqual(messagesSinceUserReply(PILOT_TRAINING_HISTORY), [
    "oh that's smart",
    "gives it a way more tailored feel",
  ]);
});

test("messagesSinceUserReply is empty when the user spoke last", () => {
  assert.deepEqual(messagesSinceUserReply([
    {role: "assistant", text: "hey"},
    {role: "user", text: "hi"},
  ]), []);
});

test("lastUserMessage is the user's most recent turn, or nothing before they've spoken", () => {
  assert.equal(lastUserMessage(PILOT_TRAINING_HISTORY), PILOT_TRAINING_HISTORY[1].text);
  assert.equal(lastUserMessage([{role: "assistant", text: "hey"}]), undefined);
});

test("after a chat turn the stored history is the live conversation, with photos as placeholders only", () => {
  const chatHistory = [
    {role: "assistant" as const, text: "how's the app going"},
    {role: "user" as const, text: "", imageBase64: "AAAA", imageMimeType: "image/jpeg"},
  ];
  assert.deepEqual(historyAfterChatReply(chatHistory, ["cute setup"]), [
    {role: "assistant", text: "how's the app going"},
    {role: "user", text: "[I sent a photo]"},
    {role: "assistant", text: "cute setup"},
  ]);
});

test("sent bubbles are appended as assistant turns and the stored context keeps the newest 60", () => {
  const history = Array.from({length: 59}, (_, i): HistoryTurn => ({role: "user", text: `m${i}`}));
  const next = appendSentMessages(history, ["a", "b"]);
  assert.equal(next.length, 60);
  assert.equal(next[0].text, "m1");
  assert.deepEqual(next.slice(-2), [{role: "assistant", text: "a"}, {role: "assistant", text: "b"}]);
});
