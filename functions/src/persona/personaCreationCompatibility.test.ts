import {test} from "node:test";
import assert from "node:assert/strict";
import {CallableRequest} from "firebase-functions/v2/https";
import * as consent from "../privacy/aiConsent.js";
import * as creation from "./customCreation.js";
import {onboardCreatePersona} from "./onboardCreatePersona.js";

// Matches the pre-Live-Activity app payload, including the absent requestID.
const legacyInput = {
  displayName: "Mira", relationship: "friend", age: 28, gender: "woman",
  personalityTraits: ["kind", "curious"], interests: ["music"],
  textingStyle: "warm", textingFrequency: "medium",
  appearancePrompt: "Brown hair and green eyes", userTimezone: "Europe/Berlin",
};
const request = (data: unknown) => ({data, auth: {uid: "compatibility-test"}} as CallableRequest);

test("callable accepts old payloads and assigns a server request ID", async (t) => {
  t.mock.method(consent, "requireAIConsent", async () => undefined);
  const ids: string[] = [];
  const stopped = new Error("Stop before paid generation");
  t.mock.method(creation, "beginCustomCreation", async (uid: string, id: string) => {
    assert.equal(uid, "compatibility-test");
    assert.match(id, /^[a-f0-9-]{36}$/);
    ids.push(id);
    throw stopped;
  });
  await assert.rejects(async () => onboardCreatePersona.run(request(legacyInput)), stopped);
  await assert.rejects(async () => onboardCreatePersona.run(request(legacyInput)), stopped);
  assert.notEqual(ids[0], ids[1]);
});

test("current payload uses the same allowance gate and preserves its request ID", async (t) => {
  t.mock.method(consent, "requireAIConsent", async () => undefined);
  const stopped = new Error("Stop before paid generation");
  t.mock.method(creation, "beginCustomCreation", async (uid: string, id: string) => {
    assert.equal(uid, "compatibility-test");
    assert.equal(id, "client-request-1");
    throw stopped;
  });
  await assert.rejects(async () => onboardCreatePersona.run(request({
    ...legacyInput, requestID: "client-request-1", creationPolicy: "legacy",
  })), stopped);
});

test("malformed request IDs are rejected before generation", async (t) => {
  t.mock.method(consent, "requireAIConsent", async () => undefined);
  const begin = t.mock.method(creation, "beginCustomCreation", async () => {
    assert.fail("Invalid requests must not reserve an allowance or start generation");
  });
  for (const requestID of [null, "", "a/b", 123, "a".repeat(81)]) {
    await assert.rejects(async () => onboardCreatePersona.run(request({
      ...legacyInput, requestID,
    })), {code: "invalid-argument"});
  }
  assert.equal(begin.mock.callCount(), 0);
});

test("callable requires authentication", async () => {
  for (const callable of [onboardCreatePersona]) {
    await assert.rejects(async () => callable.run({data: legacyInput} as CallableRequest), {code: "unauthenticated"});
  }
});
