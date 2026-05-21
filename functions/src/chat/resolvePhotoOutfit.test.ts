import {test} from "node:test";
import assert from "node:assert/strict";
import {
  isAnchorFresh,
  OUTFIT_TTL_MS,
  OutfitAnchorEntry,
} from "./usage.js";
import {dayPartFromHour} from "./contextFormat.js";
import {currentLocalHour} from "../proactive/lifeClockOps.js";

test("isAnchorFresh: returns false when entry missing", () => {
  assert.equal(isAnchorFresh(undefined, "default", 1_000), false);
});

test("isAnchorFresh: returns false when outfit string empty", () => {
  const entry: OutfitAnchorEntry = {savedAtMs: 0, outfit: ""};
  assert.equal(isAnchorFresh(entry, "default", 0), false);
});

test("isAnchorFresh: default bucket fresh inside 4h, stale outside", () => {
  const ttl = OUTFIT_TTL_MS.default;
  const entry: OutfitAnchorEntry = {savedAtMs: 0, outfit: "blue jeans, white tee"};
  assert.equal(isAnchorFresh(entry, "default", ttl - 1), true);
  assert.equal(isAnchorFresh(entry, "default", ttl), false);
  assert.equal(isAnchorFresh(entry, "default", ttl + 1), false);
});

test("isAnchorFresh: gym bucket uses 24h TTL, not 4h", () => {
  const fourHours = 4 * 60 * 60 * 1000;
  const entry: OutfitAnchorEntry = {savedAtMs: 0, outfit: "tank top, shorts"};
  // Past 4h: default would expire, gym must not.
  assert.equal(isAnchorFresh(entry, "default", fourHours), false);
  assert.equal(isAnchorFresh(entry, "gym", fourHours), true);
});

test("dayPartFromHour: covers expected boundaries", () => {
  assert.equal(dayPartFromHour(2), "late night");
  assert.equal(dayPartFromHour(6), "early morning");
  assert.equal(dayPartFromHour(10), "morning");
  assert.equal(dayPartFromHour(13), "midday");
  assert.equal(dayPartFromHour(16), "afternoon");
  assert.equal(dayPartFromHour(20), "evening");
  assert.equal(dayPartFromHour(22), "late evening");
});

test("currentLocalHour: UTC noon is 12 in UTC", () => {
  const utcNoon = Date.UTC(2026, 4, 21, 12, 0, 0);
  assert.equal(currentLocalHour(utcNoon, "UTC"), 12);
});

test("currentLocalHour: UTC noon shifts in America/Los_Angeles", () => {
  const utcNoon = Date.UTC(2026, 4, 21, 12, 0, 0);
  // LA is UTC-7 in May (PDT) → 05:00 local.
  assert.equal(currentLocalHour(utcNoon, "America/Los_Angeles"), 5);
});
