import {test} from "node:test";
import assert from "node:assert/strict";
import {resolvePersonaTimezone} from "./resolveTimezone.js";

test("resolves a major city by full string", () => {
  const tz = resolvePersonaTimezone("Buenos Aires, Argentina", "UTC");
  assert.equal(tz, "America/Argentina/Buenos_Aires");
});

test("resolves when only the city is given", () => {
  const tz = resolvePersonaTimezone("Tokyo", "UTC");
  assert.equal(tz, "Asia/Tokyo");
});

test("resolves city + country in either order", () => {
  const tz = resolvePersonaTimezone("Lisbon, Portugal", "UTC");
  assert.equal(tz, "Europe/Lisbon");
});

test("falls back when the city is unknown", () => {
  const tz = resolvePersonaTimezone("Atlantis", "Europe/Madrid");
  assert.equal(tz, "Europe/Madrid");
});

test("falls back when the city is empty", () => {
  const tz = resolvePersonaTimezone("", "Europe/Madrid");
  assert.equal(tz, "Europe/Madrid");
});

test("uses UTC as the ultimate fallback when fallback is also empty", () => {
  const tz = resolvePersonaTimezone("Atlantis", "");
  assert.equal(tz, "UTC");
});
