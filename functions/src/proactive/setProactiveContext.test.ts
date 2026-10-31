import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeApp} from "firebase-admin/app";
import {getFirestore, Transaction} from "firebase-admin/firestore";
import {CallableRequest} from "firebase-functions/v2/https";
import * as lifeClock from "./lifeClockOps.js";
import {setProactiveContext} from "./setProactiveContext.js";
import {AI_CONSENT_VERSION} from "../privacy/aiConsent.js";

initializeApp({projectId: "demo-frequency-settings"});
const db = getFirestore();
const request = (frequency: string) => ({
  auth: {uid: "frequency-test"},
  data: {
    persona: {
      displayName: "Alex", relationship: "friend", age: 28,
      gender: "nonbinary", personalityTraits: ["warm"], interests: ["music"],
      textingStyle: "casual", textingFrequency: frequency,
    },
    history: [], memories: [], personaSelfFacts: [],
    localNow: {iso: "2026-10-26T12:00:00Z", hour: 12},
  },
} as CallableRequest);

test("frequency changes reach the scheduler without resetting its other state", async (t) => {
  const snapshots: string[] = [];
  t.mock.method(db, "runTransaction", async (body: (tx: Transaction) => Promise<void>) => {
    await body({
      get: async () => ({data: () => ({version: AI_CONSENT_VERSION, choice: "granted", updatedAtMs: 1})}),
      set: (_ref: unknown, value: {persona: {textingFrequency: string}}) => {
        snapshots.push(value.persona.textingFrequency);
      },
    } as unknown as Transaction);
  });
  const mirror = t.mock.method(lifeClock, "mirrorToLifeClock", async () => undefined);
  for (const frequency of ["low", "high", "medium"]) {
    assert.deepEqual(await setProactiveContext.run(request(frequency)), {ok: true});
  }
  assert.deepEqual(snapshots, ["low", "high", "medium"]);
  assert.deepEqual(mirror.mock.calls.map((call) => call.arguments), [
    ["frequency-test", {textingFrequency: "low"}],
    ["frequency-test", {textingFrequency: "high"}],
    ["frequency-test", {textingFrequency: "medium"}],
  ]);
});

test("invalid or unauthenticated changes never reach persistence", async (t) => {
  const write = t.mock.method(db, "doc", () => {
    throw new Error("Must not persist invalid requests");
  });
  const mirror = t.mock.method(lifeClock, "mirrorToLifeClock", async () => undefined);
  await assert.rejects(() => setProactiveContext.run(request("constant")), {code: "invalid-argument"});
  await assert.rejects(() => setProactiveContext.run({data: request("low").data} as CallableRequest), {code: "unauthenticated"});
  assert.equal(write.mock.callCount(), 0);
  assert.equal(mirror.mock.callCount(), 0);
});

test("scheduler sync failures are returned instead of reporting success", async (t) => {
  t.mock.method(db, "runTransaction", async (body: (tx: Transaction) => Promise<void>) => {
    await body({
      get: async () => ({data: () => ({version: AI_CONSENT_VERSION, choice: "granted", updatedAtMs: 1})}),
      set: () => undefined,
    } as unknown as Transaction);
  });
  const failure = new Error("Scheduler unavailable");
  t.mock.method(lifeClock, "mirrorToLifeClock", async () => {
    throw failure;
  });
  await assert.rejects(() => setProactiveContext.run(request("low")), failure);
});


test("context uploads without consent never save content or enable scheduling", async (t) => {
  let writes = 0;
  t.mock.method(db, "runTransaction", async (body: (tx: Transaction) => Promise<void>) => {
    await body({
      get: async () => ({data: () => undefined}),
      set: () => {
        writes++;
      },
    } as unknown as Transaction);
  });
  const mirror = t.mock.method(lifeClock, "mirrorToLifeClock", async () => undefined);
  await assert.rejects(() => setProactiveContext.run(request("low")), {code: "permission-denied"});
  assert.equal(writes, 0);
  assert.equal(mirror.mock.callCount(), 0);
});
