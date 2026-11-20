import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {CallableRequest} from "firebase-functions/v2/https";
import {moderate} from "../moderation/moderate.js";

initializeApp({projectId: "demo-legacy-moderation"});
process.env.OPENAI_API_KEY = "test-only-no-provider";

test("legacy moderation needs no consent record and still returns moderation decisions", async (t) => {
  const doc = t.mock.method(getFirestore(), "doc", () => {
    assert.fail("Moderation must never read consent or other Firestore state");
  });
  let calls = 0;
  const provider = t.mock.method(globalThis, "fetch", async () => {
    const flagged = ++calls === 2;
    return new Response(JSON.stringify({
      id: "test", model: "omni-moderation-latest",
      results: [{flagged, categories: {violence: flagged}}],
    }), {status: 200, headers: {"Content-Type": "application/json"}});
  });
  const request = {auth: {uid: "legacy-user"}, data: {text: "Hello"}} as CallableRequest;
  assert.deepEqual(await moderate.run(request), {flagged: false, categories: []});
  assert.deepEqual(await moderate.run(request), {flagged: true, categories: ["violence"]});
  assert.equal(provider.mock.callCount(), 2);
  assert.equal(doc.mock.callCount(), 0);
});
