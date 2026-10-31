import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeApp} from "firebase-admin/app";
import {getFirestore, Transaction} from "firebase-admin/firestore";
import {CallableRequest} from "firebase-functions/v2/https";
import {AIConsentRecord, validateAIConsent, setAIConsent} from "./aiConsent.js";

initializeApp({projectId: "demo-ai-consent"});
const db = getFirestore();
const granted: AIConsentRecord = {
  version: "2026-10-31.1", choice: "granted", updatedAtMs: 1000,
};

test("registration validates metadata and strips user content and claimed identity", () => {
  for (const value of [null, {}, {...granted, choice: true},
    {...granted, version: ""}, {...granted, version: " "}, {...granted, version: "x".repeat(65)},
    {...granted, updatedAtMs: -1}, {...granted, updatedAtMs: 1.5},
    {...granted, updatedAtMs: NaN}, {...granted, updatedAtMs: Infinity}]) {
    assert.throws(() => validateAIConsent(value), {code: "invalid-argument"});
  }
  assert.deepEqual(validateAIConsent({
    ...granted, privateContent: "must not be stored", uid: "another-user",
  }), granted);
  // The server records the disclosure version. Only the app decides whether
  // that version authorizes a new action; backend rollout order cannot gate AI.
  assert.deepEqual(validateAIConsent({...granted, version: "older-disclosure"}), {
    ...granted, version: "older-disclosure",
  });
});

test("registration requires authentication before accessing storage", async (t) => {
  const doc = t.mock.method(db, "doc", () => {
    assert.fail("Unauthenticated requests must not access Firestore");
  });
  await assert.rejects(() => setAIConsent.run({data: granted} as CallableRequest), {code: "unauthenticated"});
  assert.equal(doc.mock.callCount(), 0);
});

test("registration scopes metadata to the caller and orders explicit choices", async (t) => {
  let stored: (AIConsentRecord & {receivedAt?: unknown}) | undefined;
  const deleted: string[] = [];
  const written: string[] = [];
  t.mock.method(db, "runTransaction", async (body: (tx: Transaction) => Promise<void>) => {
    await body({
      get: async (ref: {path: string}) => {
        assert.equal(ref.path, "aiConsentRecords/user");
        return {data: () => stored};
      },
      set: (ref: {path: string}, data: typeof stored) => {
        written.push(ref.path);
        stored = data;
      },
      delete: (ref: {path: string}) => {
        deleted.push(ref.path);
      },
    } as unknown as Transaction);
  });
  const send = (data: unknown) => setAIConsent.run({auth: {uid: "user"}, data} as CallableRequest);
  assert.deepEqual(await send({...granted, uid: "victim", message: "private"}), {ok: true});
  assert.deepEqual(written, ["aiConsentRecords/user"]);
  assert.ok(stored);
  assert.deepEqual(Object.keys(stored).sort(), ["choice", "receivedAt", "updatedAtMs", "version"]);
  assert.deepEqual(deleted, []);
  const withdrawal = {...granted, choice: "withdrawn", updatedAtMs: 2000};
  await send(withdrawal);
  assert.equal(stored?.choice, "withdrawn");
  assert.deepEqual(deleted, ["users/user/proactiveContext/main"]);
  await assert.rejects(() => send(granted), {code: "failed-precondition"});
  await assert.rejects(() => send({...withdrawal, choice: "granted"}), {code: "failed-precondition"});
  await assert.rejects(() => send({...withdrawal, version: "different"}), {code: "failed-precondition"});
  await send(withdrawal); // Safe retry also clears any late context upload.
  assert.equal(stored?.choice, "withdrawn");
  await send({...granted, updatedAtMs: 3000});
  assert.equal(stored?.choice, "granted");
  await send({...granted, choice: "declined", updatedAtMs: 4000});
  assert.equal(stored?.choice, "declined");
  assert.deepEqual(deleted, Array(3).fill("users/user/proactiveContext/main"));
});
