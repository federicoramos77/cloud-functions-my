import {test} from "node:test";
import assert from "node:assert/strict";
import {
  prettyTzLabel,
  formatTimeOfDay,
  dayPart,
  holiday,
  bucketMinutesSinceLastMessage,
  describeGap,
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

test("describeGap returns null for mid-flow gaps under 60 minutes", () => {
  const last = "2026-05-13T13:00:00Z";
  const now = "2026-05-13T13:30:00Z";
  assert.equal(describeGap(last, now, "Europe/Madrid"), null);
});

test("describeGap flags overnight late-night → morning as a session boundary", () => {
  // User local tz Buenos Aires (UTC-3). Last message 2026-05-12 23:30 local
  // (= 2026-05-13 02:30Z). Now 2026-05-13 09:00 local (= 12:00Z).
  const last = "2026-05-13T02:30:00Z";
  const now = "2026-05-13T12:00:00Z";
  const tz = "America/Argentina/Buenos_Aires";
  const gap = describeGap(last, now, tz);
  assert.ok(gap !== null);
  assert.equal(gap?.isSessionBoundary, true);
  assert.equal(gap?.label, "late last night");
});

test("describeGap labels yesterday-evening → today as 'last night'", () => {
  // Madrid (UTC+2 in May). Last 2026-05-12 19:00 local (17:00Z). Now
  // 2026-05-13 10:00 local (08:00Z).
  const last = "2026-05-12T17:00:00Z";
  const now = "2026-05-13T08:00:00Z";
  const gap = describeGap(last, now, "Europe/Madrid");
  assert.equal(gap?.label, "last night");
  assert.equal(gap?.isSessionBoundary, true);
});

test("describeGap labels yesterday-afternoon → today as 'yesterday'", () => {
  const last = "2026-05-12T13:00:00Z";
  const now = "2026-05-13T11:00:00Z";
  const gap = describeGap(last, now, "Europe/Madrid");
  assert.equal(gap?.label, "yesterday");
  assert.equal(gap?.isSessionBoundary, true);
});

test("describeGap returns non-boundary for short same-day gaps", () => {
  const last = "2026-05-13T10:00:00Z";
  const now = "2026-05-13T12:30:00Z";
  const gap = describeGap(last, now, "Europe/Madrid");
  assert.equal(gap?.label, "a couple of hours ago");
  assert.equal(gap?.isSessionBoundary, false);
});

test("describeGap flags long same-day gaps as session boundaries", () => {
  // 7 hours apart, same Madrid calendar day.
  const last = "2026-05-13T06:00:00Z"; // 08:00 local
  const now = "2026-05-13T13:00:00Z"; // 15:00 local
  const gap = describeGap(last, now, "Europe/Madrid");
  assert.equal(gap?.label, "earlier today");
  assert.equal(gap?.isSessionBoundary, true);
});

test("describeGap returns multi-day labels with boundary flag", () => {
  assert.deepEqual(
    describeGap("2026-05-10T12:00:00Z", "2026-05-13T12:00:00Z", "Europe/Madrid"),
    {label: "3 days ago", isSessionBoundary: true}
  );
  assert.deepEqual(
    describeGap("2026-05-03T12:00:00Z", "2026-05-13T12:00:00Z", "Europe/Madrid"),
    {label: "a week ago", isSessionBoundary: true}
  );
  assert.deepEqual(
    describeGap("2026-04-27T12:00:00Z", "2026-05-13T12:00:00Z", "Europe/Madrid"),
    {label: "2 weeks ago", isSessionBoundary: true}
  );
});

test("describeGap uses local tz for date rollover, not UTC", () => {
  // Buenos Aires (UTC-3). 2026-05-13 02:00 UTC = 2026-05-12 23:00 local.
  // 2026-05-13 04:00 UTC = 2026-05-13 01:00 local. So in local time this
  // is an overnight gap (yesterday → today), even though the absolute
  // delta is only 2h.
  const last = "2026-05-13T02:00:00Z";
  const now = "2026-05-13T04:00:00Z";
  const gap = describeGap(last, now, "America/Argentina/Buenos_Aires");
  assert.equal(gap?.isSessionBoundary, true);
  assert.equal(gap?.label, "late last night");
});
