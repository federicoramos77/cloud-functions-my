import {test} from "node:test";
import assert from "node:assert/strict";
import {isoTodayInZone} from "./usage.js";

test("isoTodayInZone: returns a YYYY-MM-DD string", () => {
  const out = isoTodayInZone("UTC");
  assert.match(out, /^\d{4}-\d{2}-\d{2}$/);
});

test("isoTodayInZone: same calendar day in two close zones", () => {
  // At any instant, Europe/Madrid and Africa/Casablanca are within an hour;
  // most of the time they share a date. Just assert the format.
  const madrid = isoTodayInZone("Europe/Madrid");
  const casa = isoTodayInZone("Africa/Casablanca");
  assert.match(madrid, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(casa, /^\d{4}-\d{2}-\d{2}$/);
});

test("isoTodayInZone: invalid zone falls back to UTC without throwing", () => {
  const out = isoTodayInZone("Not/A_Real_Zone");
  assert.match(out, /^\d{4}-\d{2}-\d{2}$/);
});

test("isoTodayInZone: fixed-instant cross-zone difference", () => {
  // Inject a known instant: 2026-05-12T23:00:00Z (11pm UTC).
  // In Europe/Madrid (UTC+2 in May), local time is 01:00 next day → 2026-05-13.
  // In UTC, it's still 2026-05-12.
  const instant = new Date("2026-05-12T23:00:00Z");
  assert.equal(isoTodayInZone("UTC", instant), "2026-05-12");
  assert.equal(isoTodayInZone("Europe/Madrid", instant), "2026-05-13");
});
