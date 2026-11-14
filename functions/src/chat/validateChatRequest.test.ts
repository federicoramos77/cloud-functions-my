import {test} from "node:test";
import assert from "node:assert/strict";
import {validateChatRequest} from "./chat.js";

const base = (sentAtISO?: string) => ({
  userMessageId: "m1",
  persona: {
    displayName: "Mira",
    relationship: "friend",
    gender: "woman",
    textingStyle: "casual",
    textingFrequency: "medium",
  },
  history: [{role: "user", text: "hey", sentAtISO}],
  userTimezone: "Europe/Madrid",
  userNowISO: "2026-11-14T10:00:00+01:00",
});

test("valid sentAtISO is kept", () => {
  const req = validateChatRequest(base("2026-11-14T10:00:00+01:00"));
  assert.equal(req.history[0].sentAtISO, "2026-11-14T10:00:00+01:00");
});

test("invalid sentAtISO is dropped, request still validates", () => {
  const req = validateChatRequest(base("yesterday"));
  assert.equal(req.history.length, 1);
  assert.equal(req.history[0].sentAtISO, undefined);
});

test("missing sentAtISO stays undefined", () => {
  assert.equal(validateChatRequest(base()).history[0].sentAtISO, undefined);
});

test("regex-valid but impossible sentAtISO is dropped, request still validates", () => {
  const req = validateChatRequest(base("2026-13-45T99:99:99Z"));
  assert.equal(req.history.length, 1);
  assert.equal(req.history[0].sentAtISO, undefined);
});
