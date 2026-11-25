import {test} from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {fingerprintPhoto, recordDistinctPhoto} from "./photoFingerprint.js";
import {OUTFIT_TTL_MS} from "./usage.js";

test("recompressing and resizing a delivered photo cannot make it a new attachment", async () => {
  const art = Buffer.from("<svg width=\"240\" height=\"320\"><rect width=\"240\" height=\"320\" fill=\"#8899aa\"/>" +
    "<circle cx=\"65\" cy=\"72\" r=\"54\" fill=\"#351d24\"/><path d=\"M30 300L130 90L210 280Z\" fill=\"#abc985\"/></svg>");
  const png = await sharp(art).png().toBuffer();
  const webp = await sharp(png).resize(160).webp({quality: 65}).toBuffer();
  const earlier = {...await fingerprintPhoto(png), responseId: "one", atMs: 10};
  const next = {...await fingerprintPhoto(webp), responseId: "two", atMs: 20};
  assert.equal(recordDistinctPhoto([earlier], next), null);
  assert.deepEqual(recordDistinctPhoto([earlier], {...next, atMs: 10 + OUTFIT_TTL_MS.default}),
    [{...next, atMs: 10 + OUTFIT_TTL_MS.default}]);
  assert.deepEqual(recordDistinctPhoto([earlier], {...next, responseId: "one"}), [{...next, responseId: "one"}]);
});

test("different colors or a materially different layout can share the same person and setting", () => {
  const original = {hash: "fff0000f0f0f5555", rgb: [120, 110, 100], responseId: "one", atMs: 0};
  for (const variant of [{rgb: [190, 130, 50]}, {hash: "00ff00ff0f0feeee"}]) {
    const next = {...original, ...variant, responseId: "two", atMs: 10};
    assert.deepEqual(recordDistinctPhoto([original], next), [original, next]);
  }
});
