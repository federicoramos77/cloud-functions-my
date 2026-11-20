import {test} from "node:test";
import assert from "node:assert/strict";
import {isActiveChatResponse} from "./activeChat.js";

const now = Date.parse("2026-11-14T12:00:00Z");
const min = 60_000;

for (const status of ["generating", "delivering"]) {
  test(`fresh ${status} is active`, () =>
    assert.equal(isActiveChatResponse({status, claimedAtMs: now - 2 * min}, now), true));
  test(`${status} older than the claim window is not active`, () =>
    assert.equal(isActiveChatResponse({status, claimedAtMs: now - 12 * min}, now), false));
  test(`${status} without a timestamp is not active`, () =>
    assert.equal(isActiveChatResponse({status}, now), false));
}

for (const status of ["done", "error"]) {
  test(`${status} is not active`, () =>
    assert.equal(isActiveChatResponse({status, claimedAtMs: now - min}, now), false));
}
