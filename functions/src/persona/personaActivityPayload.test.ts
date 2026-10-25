import {test} from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {personaActivityPayload, personaActivityThumbnail} from "./personaActivityPayload.js";

const base = {fcmToken: "fcm", liveActivityToken: "apns", nowSeconds: 1_800_000_000};

test("running Live Activity has real stage and a stale deadline, not a fake percentage", () => {
  const payload = personaActivityPayload({...base, phase: "portraits"});
  const aps = payload.apns?.payload?.aps;
  assert.equal(aps?.event, "update");
  assert.deepEqual(aps?.["content-state"], {phase: "portraits"});
  assert.equal(aps?.["stale-date"], base.nowSeconds + 660);
});

test("ready ends the Live Activity with its thumbnail and a bounded dismissal time", () => {
  const payload = personaActivityPayload({...base, phase: "ready", headshotBase64: "a".repeat(2400)});
  const aps = payload.apns?.payload?.aps;
  assert.equal(aps?.event, "end");
  assert.equal(aps?.["dismissal-date"], base.nowSeconds + 900);
  assert.ok(Buffer.byteLength(JSON.stringify(aps)) < 3000);
  assert.equal((aps?.["content-state"] as Record<string, unknown>).headshotBase64, "a".repeat(2400));
});

test("oversized thumbnails are omitted; cancellation dismisses immediately", () => {
  const ready = personaActivityPayload({...base, phase: "ready", headshotBase64: "a".repeat(2401)});
  assert.deepEqual(ready.apns?.payload?.aps["content-state"], {phase: "ready"});
  const cancelled = personaActivityPayload({...base, phase: "cancelled"});
  assert.equal(cancelled.apns?.payload?.aps["dismissal-date"], base.nowSeconds);
});

test("headshot becomes a decodable JPEG small enough for ActivityKit", async () => {
  const input = await sharp({create: {width: 512, height: 512, channels: 3, background: "#c09ce9"}}).png().toBuffer();
  const encoded = await personaActivityThumbnail(input);
  assert.ok(encoded);
  const bytes = Buffer.from(encoded, "base64");
  assert.ok(bytes.length <= 1800);
  const image = await sharp(bytes).metadata();
  assert.equal(image.format, "jpeg");
  assert.equal(image.width, 96);
});
