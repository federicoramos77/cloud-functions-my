import {test} from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {makeComparisonProvider} from "./replicateComparison.js";

const spec = {model: "openai/example", version: "resolved-version", official: true};

test("an ambiguous prediction POST failure is not retried", async () => {
  let calls = 0;
  const provider = makeComparisonProvider("test-token", async () => {
    calls++;
    throw new Error("connection reset");
  });
  await assert.rejects(provider.generate(spec, {prompt: "test"}), /connection reset/);
  assert.equal(calls, 1);
});

test("HTTP failure reports the status without leaking the provider response body", async () => {
  const provider = makeComparisonProvider("test-token", async () =>
    new Response("sensitive diagnostic body", {status: 401}));
  await assert.rejects(provider.generate(spec, {prompt: "test"}), (err: Error) => {
    assert.match(err.message, /HTTP 401/);
    assert.ok(!err.message.includes("sensitive diagnostic"));
    return true;
  });
});

test("completed prediction downloads a decodable image and records actual version and timing", async () => {
  const png = await sharp({create: {
    width: 8, height: 8, channels: 3, background: "green",
  }}).png().toBuffer();
  const calls: string[] = [];
  const provider = makeComparisonProvider("test-token", async (url, init) => {
    calls.push(String(url));
    if (calls.length === 1) {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), {input: {prompt: "test"}});
      return Response.json({id: "prediction-1", status: "succeeded", version: "actual-version",
        output: ["https://replicate.delivery/example.png"], metrics: {predict_time: 3}});
    }
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    return new Response(new Uint8Array(png));
  });
  const result = await provider.generate(spec, {prompt: "test"});
  assert.equal(result.version, "actual-version");
  assert.equal(result.predictionId, "prediction-1");
  assert.equal(result.predictTimeSeconds, 3);
  assert.equal((await sharp(result.bytes).metadata()).format, "webp");
  assert.equal(calls.length, 2);
});
