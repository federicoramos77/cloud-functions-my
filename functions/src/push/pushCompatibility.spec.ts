import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {getMessaging, Message, TokenMessage} from "firebase-admin/messaging";
import {CallableRequest} from "firebase-functions/v2/https";
import {registerFcmToken} from "./registerFcmToken.js";
import {readFcmToken} from "./fcmTokenManagement.js";
import {sendPersonaReadyPush} from "./sendPersonaReadyPush.js";
import {sendChatBubblePush} from "./sendChatBubblePush.js";
import {sendProactivePush} from "./sendProactivePush.js";
import {registerPersonaActivity} from "../persona/personaActivityPush.js";

// Exercise real Firestore contracts, but never send an actual notification.
const emulated = !!process.env.FIRESTORE_EMULATOR_HOST;
if (emulated) initializeApp({projectId: "demo-push-compatibility"});

test("existing stored tokens still receive ready, chat and proactive notifications without Live Activity registration", {
  skip: !emulated,
}, async (t) => {
  const uid = `push-test-${randomUUID()}`;
  const user = getFirestore().doc(`users/${uid}`);
  const token = "existing-installation-fcm-registration-token";
  const messages: TokenMessage[] = [];
  t.mock.method(getMessaging(), "send", async (message: Message) => {
    messages.push(message as TokenMessage);
    return "mock-message-id";
  });
  try {
    // Existing installations must not need to launch or register again.
    await user.collection("fcmTokens").doc("main").set({token, appVersion: "1.0"});
    assert.equal(await readFcmToken(uid), token);
    await sendPersonaReadyPush(uid, "Mira");
    await sendChatBubblePush(uid, token, {responseId: "reply", bubbleId: "bubble", title: "Mira", text: "Hi"});
    assert.equal(await sendProactivePush({uid, token, personaName: "Mira", pingId: "ping", firstBubbleText: "Hello"}), true);
    assert.deepEqual(messages.map((m) => m.token), [token, token, token]);
    assert.deepEqual(messages.map((m) => m.data?.kind), ["personaReady", "chatBubble", "proactive"]);
    assert.equal(await readFcmToken(uid), token);
    assert.equal((await user.collection("personaCreateRequests").get()).empty, true);
  } finally {
    await getFirestore().recursiveDelete(user);
  }
});

test("legacy token rotation retains its callable contract and Live Activity registration cannot replace ordinary push tokens", {
  skip: !emulated,
}, async (t) => {
  const uid = `push-test-${randomUUID()}`;
  const user = getFirestore().doc(`users/${uid}`);
  // Also intercept send in case the caller did not set FUNCTIONS_EMULATOR.
  t.mock.method(getMessaging(), "send", async () => "mock-message-id");
  const request = (data: unknown) => ({data, auth: {uid}} as CallableRequest);
  try {
    for (const token of ["old-fcm-registration-token", "rotated-fcm-registration-token"]) {
      assert.deepEqual(await registerFcmToken.run(request({token, appVersion: "1.0"})), {ok: true});
      assert.equal(await readFcmToken(uid), token);
    }
    assert.deepEqual(await registerPersonaActivity.run(request({
      requestID: "creation", liveActivityToken: "ab".repeat(32), fcmToken: "activity-fcm-registration-token",
    })), {ok: true});
    assert.equal(await readFcmToken(uid), "rotated-fcm-registration-token");
    assert.equal((await user.collection("personaCreateRequests").doc("creation").get()).data()?.fcmToken,
      "activity-fcm-registration-token");
  } finally {
    await getFirestore().recursiveDelete(user);
  }
});
