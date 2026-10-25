import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import {preparePersonaReplacementCleanup} from "./personaReplacementCleanup.js";
import {
  beginCustomCreation, finishCustomCreation, cancelCustomCreation, failCustomCreation,
} from "./customCreation.js";

// Intentionally never uses production Firestore or paid image generation.
const emulated = !!process.env.FIRESTORE_EMULATOR_HOST;
if (emulated) initializeApp({projectId: "demo-custom-creation", storageBucket: "demo-custom-creation.appspot.com"});

async function withUser(body: (uid: string) => Promise<void>): Promise<void> {
  const uid = `creation-test-${randomUUID()}`;
  try {
    await body(uid);
  } finally {
    await getFirestore().recursiveDelete(getFirestore().doc(`users/${uid}`));
    if (process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
      await getStorage().bucket().deleteFiles({prefix: `personas/${uid}/`});
    }
  }
}

test("concurrent requests admit only one; success blocks all future creates", {skip: !emulated}, async () => {
  await withUser(async (uid) => {
    const results = await Promise.allSettled([
      beginCustomCreation(uid, "a"), beginCustomCreation(uid, "b"),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const winner = results[0].status === "fulfilled" ? "a" : "b";
    await finishCustomCreation(uid, winner, {displayName: "Custom"});
    const user = getFirestore().doc(`users/${uid}`);
    assert.equal((await user.get()).data()?.personasCreated, 1);
    await assert.rejects(beginCustomCreation(uid, "c"), /already created/);
    // Deleting the persona must not reset the lifetime allowance.
    await getFirestore().doc(`users/${uid}/persona/main`).delete();
    await assert.rejects(beginCustomCreation(uid, "d"), /already created/);
  });
});

test("cancel preserves preset, rejects late completion and allows a new attempt", {skip: !emulated}, async () => {
  await withUser(async (uid) => {
    const persona = getFirestore().doc(`users/${uid}/persona/main`);
    await persona.set({displayName: "Preset", headshotURL: "original"});
    await beginCustomCreation(uid, "a");
    assert.deepEqual(await cancelCustomCreation(uid, "a"), {completed: false});
    await assert.rejects(finishCustomCreation(uid, "a", {displayName: "Late"}));
    assert.deepEqual((await persona.get()).data(), {displayName: "Preset", headshotURL: "original"});
    await beginCustomCreation(uid, "b");
    // A late failure from the cancelled request must not fail the new one.
    await failCustomCreation(uid, "a", "Late failure");
    assert.equal((await persona.get()).data()?.job.id, "b");
    await finishCustomCreation(uid, "b", {displayName: "Custom"});
  });
});

test("cancel before start prevents a delayed request from running", {skip: !emulated}, async () => {
  await withUser(async (uid) => {
    await cancelCustomCreation(uid, "a");
    await assert.rejects(beginCustomCreation(uid, "a"), /already been handled/);
    await beginCustomCreation(uid, "b");
  });
});

test("failure does not consume allowance; cancellation after commit reports completion", {skip: !emulated}, async () => {
  await withUser(async (uid) => {
    await beginCustomCreation(uid, "a");
    await failCustomCreation(uid, "a", "Generation failed");
    await beginCustomCreation(uid, "b");
    await finishCustomCreation(uid, "b", {displayName: "Custom"});
    assert.deepEqual(await cancelCustomCreation(uid, "b"), {completed: true});
    assert.equal((await getFirestore().doc(`users/${uid}/persona/main`).get()).data()?.displayName, "Custom");
  });
});

test("selecting a preset while generation runs prevents a late overwrite", {skip: !emulated}, async () => {
  await withUser(async (uid) => {
    await beginCustomCreation(uid, "a");
    await getFirestore().doc(`users/${uid}/persona/main`).set({displayName: "Chosen preset"});
    await assert.rejects(finishCustomCreation(uid, "a", {displayName: "Late"}));
    assert.equal((await getFirestore().doc(`users/${uid}/persona/main`).get()).data()?.displayName, "Chosen preset");
  });
});

test("Live Activity token registration before generation preserves the token and allowance", {skip: !emulated}, async () => {
  await withUser(async (uid) => {
    const request = getFirestore().doc(`users/${uid}/personaCreateRequests/a`);
    await request.set({liveActivityToken: "token", fcmToken: "fcm"});
    await beginCustomCreation(uid, "a");
    assert.equal((await request.get()).data()?.liveActivityToken, "token");
    await finishCustomCreation(uid, "a", {displayName: "Mira"}, "thumbnail");
    const ready = (await request.get()).data();
    assert.equal(ready?.status, "succeeded");
    assert.equal(ready?.headshotBase64, "thumbnail");
    assert.equal(ready?.liveActivityToken, "token");
  });
});


test("replacement cleanup cannot delete newly published images or changed context", {
  skip: !emulated || !process.env.FIREBASE_STORAGE_EMULATOR_HOST,
}, async () => {
  await withUser(async (uid) => {
    const bucket = getStorage().bucket();
    const oldImage = bucket.file(`personas/${uid}/old.jpg`);
    const newImage = bucket.file(`personas/${uid}/new.jpg`);
    const oldContext = getFirestore().doc(`users/${uid}/usage/old`);
    const changedContext = getFirestore().doc(`users/${uid}/lifeClock/main`);
    await Promise.all([oldImage.save("old"), oldContext.set({value: "old"}), changedContext.set({value: "old"})]);
    const cleanup = await preparePersonaReplacementCleanup(uid);
    await Promise.all([newImage.save("new"), changedContext.set({value: "new"})]);
    await cleanup();
    assert.equal((await oldImage.exists())[0], false);
    assert.equal((await newImage.exists())[0], true);
    assert.equal((await oldContext.get()).exists, false);
    assert.equal((await changedContext.get()).data()?.value, "new");
  });
});
