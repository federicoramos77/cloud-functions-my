import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {recordChatExchange, recordProactiveSent} from "./contextHistory.js";
import {PILOT_TRAINING_HISTORY} from "./fixtures/pilotTraining.js";

// Never reaches a production database.
const emulated = !!process.env.FIRESTORE_EMULATOR_HOST;
if (emulated) initializeApp({projectId: "demo-context-history"});

const newUid = () => `history-${randomUUID()}`;
const contextRef = (uid: string) => getFirestore().doc(`users/${uid}/proactiveContext/main`);
const exchange = PILOT_TRAINING_HISTORY.slice(0, 2);
const sent = {role: "assistant", text: "oh that's smart"};

test("a sent ping lands in the stored history so the next tick sees it", {skip: !emulated}, async () => {
  const uid = newUid();
  await contextRef(uid).set({history: exchange, memories: ["keeps"]});

  await recordProactiveSent(uid, [sent.text]);

  const saved = (await contextRef(uid).get()).data();
  assert.deepEqual(saved?.history, [...exchange, sent]);
  assert.deepEqual(saved?.memories, ["keeps"]);
});

test("a chat exchange replaces the stored history with the live conversation", {skip: !emulated}, async () => {
  const uid = newUid();
  await contextRef(uid).set({history: [{role: "assistant", text: "stale"}], memories: ["keeps"]});

  await recordChatExchange(uid, exchange, [sent.text]);

  const saved = (await contextRef(uid).get()).data();
  assert.deepEqual(saved?.history, [...exchange, sent]);
  assert.deepEqual(saved?.memories, ["keeps"]);
});

test("a withdrawn or expired context is never recreated", {skip: !emulated}, async () => {
  const uid = newUid();

  await recordProactiveSent(uid, [sent.text]);
  await recordChatExchange(uid, exchange, [sent.text]);

  assert.equal((await contextRef(uid).get()).exists, false);
});
