import {test} from "node:test";
import assert from "node:assert/strict";
import {
  prettyTzLabel,
  formatTimeOfDay,
  dayPart,
  holiday,
  bucketMinutesSinceLastMessage,
} from "./contextFormat.js";

test("prettyTzLabel drops continent prefix and unders", () => {
  assert.equal(prettyTzLabel("America/Argentina/Buenos_Aires"), "Buenos Aires");
  assert.equal(prettyTzLabel("Europe/Madrid"), "Madrid");
  assert.equal(prettyTzLabel("Asia/Tokyo"), "Tokyo");
  assert.equal(prettyTzLabel("UTC"), "UTC");
});

test("formatTimeOfDay renders day-of-week + date + approx clock in given tz", () => {
  // 2026-05-09T14:00:00Z is 2026-05-09 11am in Buenos Aires (UTC-3)
  const out = formatTimeOfDay("2026-05-09T14:00:00Z", "America/Argentina/Buenos_Aires");
  assert.match(out, /Saturday/);
  assert.match(out, /May 9, 2026/);
  assert.match(out, /11(:00)?\s?(am|AM)/);
});

test("dayPart buckets reasonable hours", () => {
  // 4am local → late night
  assert.equal(dayPart("2026-05-09T07:00:00Z", "America/Argentina/Buenos_Aires"), "late night");
  // 8am local → morning
  assert.equal(dayPart("2026-05-09T11:00:00Z", "America/Argentina/Buenos_Aires"), "morning");
  // noon local → midday
  assert.equal(dayPart("2026-05-09T15:00:00Z", "America/Argentina/Buenos_Aires"), "midday");
  // 8pm local → evening
  assert.equal(dayPart("2026-05-09T23:00:00Z", "America/Argentina/Buenos_Aires"), "evening");
  // 11pm local → late evening
  assert.equal(dayPart("2026-05-10T02:00:00Z", "America/Argentina/Buenos_Aires"), "late evening");
});

test("holiday returns name on the day, null otherwise", () => {
  assert.equal(holiday("2026-12-24T15:00:00Z", "Europe/Madrid"), "Christmas Eve");
  assert.equal(holiday("2026-12-25T15:00:00Z", "Europe/Madrid"), "Christmas Day");
  assert.equal(holiday("2026-12-31T15:00:00Z", "Europe/Madrid"), "New Year's Eve");
  assert.equal(holiday("2027-01-01T15:00:00Z", "Europe/Madrid"), "New Year's Day");
  assert.equal(holiday("2026-02-14T15:00:00Z", "Europe/Madrid"), "Valentine's Day");
  assert.equal(holiday("2026-05-09T15:00:00Z", "Europe/Madrid"), null);
});

test("bucketMinutesSinceLastMessage produces natural-language buckets", () => {
  assert.equal(bucketMinutesSinceLastMessage(0), null);
  assert.equal(bucketMinutesSinceLastMessage(45), null);
  assert.equal(bucketMinutesSinceLastMessage(90), "a couple of hours ago");
  assert.equal(bucketMinutesSinceLastMessage(60 * 5), "earlier today");
  assert.equal(bucketMinutesSinceLastMessage(60 * 24 * 1.5), "yesterday");
  assert.equal(bucketMinutesSinceLastMessage(60 * 24 * 3), "3 days ago");
  assert.equal(bucketMinutesSinceLastMessage(60 * 24 * 10), "a week ago");
  assert.equal(bucketMinutesSinceLastMessage(60 * 24 * 20), "2 weeks ago");
  assert.equal(bucketMinutesSinceLastMessage(60 * 24 * 60), "over a month ago");
});
