import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {CallableRequest} from "firebase-functions/v2/https";
import {AI_CONSENT_VERSION, requireAIConsent, setAIConsent} from "./aiConsent.js";
import {setProactiveContext} from "../proactive/setProactiveContext.js";
import {deleteUserData} from "../cleanup/deleteUserData.js";
import {preparePersonaReplacementCleanup} from "../persona/personaReplacementCleanup.js";

// Never reaches a production database or AI provider.
const emulated = !!process.env.FIRESTORE_EMULATOR_HOST;
if (emulated) initializeApp({projectId: "demo-ai-consent", storageBucket: "demo-ai-consent.appspot.com"});

test("withdrawal races with context uploads without retaining content or authorizing AI", {skip: !emulated}, async () => {
  const uid = `consent-${randomUUID()}`;
  const db = getFirestore();
  const request = (data: unknown) => ({auth: {uid}, data} as CallableRequest);
  const choose = (choice: string, updatedAtMs: number) => setAIConsent.run(request({
    version: AI_CONSENT_VERSION, choice, updatedAtMs,
  }));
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
    await assert.rejects(() => requireAIConsent(uid), {code: "permission-denied"});
    await choose("granted", 1000);
    await requireAIConsent(uid);
    await setProactiveContext.run(request(context));
    const results = await Promise.allSettled([
      setProactiveContext.run(request(context)), choose("withdrawn", 2000),
    ]);
    assert.equal(results[1].status, "fulfilled");
    assert.equal((await db.doc(`users/${uid}/proactiveContext/main`).get()).exists, false);
    await assert.rejects(() => requireAIConsent(uid), {code: "permission-denied"});
    await assert.rejects(() => setProactiveContext.run(request(context)), {code: "permission-denied"});
    await assert.rejects(() => choose("granted", 1000), {code: "failed-precondition"});
    await choose("granted", 3000);
    await requireAIConsent(uid);
  } finally {
    await db.recursiveDelete(db.doc(`users/${uid}`));
  }
});

for (const choice of ["granted", "declined", "withdrawn"]) {
  for (const action of ["delete data", "replace persona"]) {
    test(`${action} preserves ${choice} permission while removing old context`, {
      skip: !emulated || !process.env.FIREBASE_STORAGE_EMULATOR_HOST,
    }, async () => {
      const uid = `cleanup-consent-${randomUUID()}`;
      const db = getFirestore();
      const user = db.doc(`users/${uid}`);
      const permission = user.collection("privacy").doc("aiConsent");
      const context = user.collection("proactiveContext").doc("main");
      const persona = user.collection("persona").doc("main");
      const request = (data: unknown) => ({auth: {uid}, data} as CallableRequest);
      try {
        await setAIConsent.run(request({version: AI_CONSENT_VERSION, choice, updatedAtMs: 1000}));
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
        if (choice === "granted") {
          await requireAIConsent(uid);
        } else {
          await assert.rejects(() => requireAIConsent(uid), {code: "permission-denied"});
        }
      } finally {
        await db.recursiveDelete(user);
      }
    });
  }
}
