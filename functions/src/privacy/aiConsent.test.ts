import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeApp} from "firebase-admin/app";
import {getFirestore, Transaction} from "firebase-admin/firestore";
import {CallableRequest} from "firebase-functions/v2/https";
import {
  AI_CONSENT_VERSION, AIConsentRecord, hasAIConsent, validateAIConsent,
  consentCheckedFetch, setAIConsent,
} from "./aiConsent.js";
import {moderate} from "../moderation/moderate.js";
import {onboardCreatePersona} from "../persona/onboardCreatePersona.js";
import {regeneratePersonaImages} from "../persona/regeneratePersonaImages.js";

initializeApp({projectId: "demo-ai-consent"});
const db = getFirestore();
const granted: AIConsentRecord = {
  version: AI_CONSENT_VERSION, choice: "granted", updatedAtMs: 1000,
};

test("only a current affirmative record authorizes AI", () => {
  for (const value of [undefined, {}, {...granted, version: "old"},
    {...granted, choice: "withdrawn"}, {...granted, choice: "declined"},
    {...granted, updatedAtMs: undefined}, {...granted, updatedAtMs: NaN}]) {
    assert.equal(hasAIConsent(value), false);
  }
  assert.equal(hasAIConsent(granted), true);
});

test("old grants and malformed records cannot be submitted", () => {
  for (const value of [null, {}, {...granted, choice: true},
    {...granted, updatedAtMs: -1}, {...granted, updatedAtMs: 1.5}]) {
    assert.throws(() => validateAIConsent(value), {code: "invalid-argument"});
  }
  assert.throws(() => validateAIConsent({...granted, version: "old"}), {code: "failed-precondition"});
  assert.equal(validateAIConsent({...granted, version: "old", choice: "withdrawn"}).choice, "withdrawn");
  assert.deepEqual(validateAIConsent({...granted, privateContent: "must not be stored"}), granted);
});

test("provider transport blocks missing consent, later stages and retries after withdrawal", async () => {
  let permitted = false;
  let transmissions = 0;
  const transport = consentCheckedFetch("user", async (uid) => {
    assert.equal(uid, "user");
    if (!permitted) throw new Error("No permission");
  }, async () => {
    transmissions++;
    return new Response("ok");
  });
  await assert.rejects(() => transport("https://provider.example", {method: "POST", body: "private input"}));
  assert.equal(transmissions, 0);
  permitted = true;
  await transport("https://provider.example");
  permitted = false;
  await assert.rejects(() => transport("https://provider.example"));
  await assert.rejects(() => transport("https://provider.example"));
  assert.equal(transmissions, 1);
  permitted = true;
  await transport("https://provider.example");
  assert.equal(transmissions, 2);
});

test("moderation and image endpoints reject before touching a provider or starting a job", async (t) => {
  t.mock.method(db, "doc", (path: string) => {
    assert.equal(path, "users/user/privacy/aiConsent");
    return {get: async () => ({data: () => undefined})};
  });
  const request = {auth: {uid: "user"}, data: {text: "private input"}} as CallableRequest;
  await assert.rejects(() => moderate.run(request), {code: "permission-denied"});
  await assert.rejects(() => onboardCreatePersona.run(request), {code: "permission-denied"});
  await assert.rejects(() => regeneratePersonaImages.run(request), {code: "permission-denied"});
});

test("withdrawal erases proactive context and a delayed grant cannot override it", async (t) => {
  let stored: AIConsentRecord | undefined;
  const deleted: string[] = [];
  t.mock.method(db, "runTransaction", async (body: (tx: Transaction) => Promise<void>) => {
    await body({
      get: async () => ({data: () => stored}),
      set: (_ref: unknown, data: AIConsentRecord) => {
        stored = data;
      },
      delete: (ref: {path: string}) => {
        deleted.push(ref.path);
      },
    } as unknown as Transaction);
  });
  const send = (data: AIConsentRecord) => setAIConsent.run({auth: {uid: "user"}, data} as CallableRequest);
  await send(granted);
  await send({...granted, choice: "withdrawn", updatedAtMs: 2000});
  assert.equal(hasAIConsent(stored), false);
  assert.deepEqual(deleted, ["users/user/proactiveContext/main"]);
  await assert.rejects(() => send(granted), {code: "failed-precondition"});
  assert.equal(stored?.choice, "withdrawn");
  await send({...granted, updatedAtMs: 3000});
  assert.equal(hasAIConsent(stored), true);
  await assert.rejects(() => setAIConsent.run({data: granted} as CallableRequest), {code: "unauthenticated"});
});
