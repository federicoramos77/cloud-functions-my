import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {CallableRequest} from "firebase-functions/v2/https";
import {setAIConsent} from "./aiConsent.js";
import {setProactiveContext} from "../proactive/setProactiveContext.js";
import {deleteUserData} from "../cleanup/deleteUserData.js";
import {preparePersonaReplacementCleanup} from "../persona/personaReplacementCleanup.js";

// Never reaches a production database or AI provider.
const emulated = !!process.env.FIRESTORE_EMULATOR_HOST;
if (emulated) initializeApp({projectId: "demo-ai-consent", storageBucket: "demo-ai-consent.appspot.com"});
const version = "2026-10-31.1";

test("legacy context uploads are independent of consent registration", {skip: !emulated}, async () => {
  const uid = `consent-${randomUUID()}`;
  const db = getFirestore();
  const record = db.doc(`aiConsentRecords/${uid}`);
  const contextRef = db.doc(`users/${uid}/proactiveContext/main`);
  const request = (data: unknown) => ({auth: {uid}, data} as CallableRequest);
  const choose = (choice: string, updatedAtMs: number) => setAIConsent.run(request({version, choice, updatedAtMs}));
  const context = {
    persona: {
      displayName: "Alex", relationship: "friend", age: 28, gender: "nonbinary",
      personalityTraits: ["warm"], interests: ["music"],
      textingStyle: "casual", textingFrequency: "low",
    },
    history: [{role: "user", text: "private context"}],
    memories: ["private memory"], personaSelfFacts: [],
    localNow: {iso: "2026-10-31T12:00:00Z", hour: 12},
  };
  try {
    assert.equal((await record.get()).exists, false);
    assert.deepEqual(await setProactiveContext.run(request(context)), {ok: true});
    await choose("granted", 1000);
    await choose("withdrawn", 2000);
    assert.equal((await contextRef.get()).exists, false);
    const saved = (await record.get()).data();
    assert.ok(saved);
    assert.equal(saved.choice, "withdrawn");
    assert.deepEqual(Object.keys(saved).sort(), ["choice", "receivedAt", "updatedAtMs", "version"]);
    await assert.rejects(() => choose("granted", 1000), {code: "failed-precondition"});
    // Existing endpoints do not inspect even a recorded withdrawal. Enforcement
    // is the new app's responsibility; this also models an in-flight old upload.
    assert.deepEqual(await setProactiveContext.run(request(context)), {ok: true});
    await choose("withdrawn", 2000);
    assert.equal((await contextRef.get()).exists, false);
    await choose("granted", 3000);
    assert.equal((await record.get()).data()?.choice, "granted");
  } finally {
    await db.recursiveDelete(db.doc(`users/${uid}`));
    await record.delete();
  }
});

for (const choice of ["granted", "declined", "withdrawn"]) {
  for (const action of ["delete data", "replace persona"]) {
    test(`${action} leaves account consent metadata intact without cleanup changes`, {
      skip: !emulated || !process.env.FIREBASE_STORAGE_EMULATOR_HOST,
    }, async () => {
      const uid = `cleanup-consent-${randomUUID()}`;
      const db = getFirestore();
      const user = db.doc(`users/${uid}`);
      const permission = db.doc(`aiConsentRecords/${uid}`);
      const context = user.collection("proactiveContext").doc("main");
      const persona = user.collection("persona").doc("main");
      const request = (data: unknown) => ({auth: {uid}, data} as CallableRequest);
      try {
        await setAIConsent.run(request({version, choice, updatedAtMs: 1000}));
        const before = (await permission.get()).data();
        await Promise.all([
          user.set({personasCreated: 1}),
          context.set({history: [{role: "user", text: "old context"}]}),
          persona.set({displayName: "Alex"}),
        ]);
        if (action === "delete data") {
          await deleteUserData.run(request({}));
        } else {
          const cleanup = await preparePersonaReplacementCleanup(uid);
          await cleanup();
        }
        assert.deepEqual((await permission.get()).data(), before);
        assert.equal((await context.get()).exists, false);
        assert.equal((await user.get()).data()?.personasCreated, 1);
        assert.equal((await persona.get()).exists, action === "replace persona");
      } finally {
        await db.recursiveDelete(user);
        await permission.delete();
      }
    });
  }
}
