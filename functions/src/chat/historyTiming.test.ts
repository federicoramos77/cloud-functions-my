import {test} from "node:test";
import assert from "node:assert/strict";
import {gapMarker, tailTimingLine} from "./historyTiming.js";
import {ChatHistoryItem} from "./types.js";

const tz = "Europe/Madrid";

test("under an hour → no marker", () =>
  assert.equal(gapMarker("2026-11-14T10:00:00Z", "2026-11-14T10:30:00Z", tz), null));
test("one hour same day → about 1 hour later", () =>
  assert.equal(gapMarker("2026-11-14T09:00:00Z", "2026-11-14T10:05:00Z", tz), "[about 1 hour later]"));
test("same day, 3h → about 3 hours later", () =>
  assert.equal(gapMarker("2026-11-14T09:00:00Z", "2026-11-14T12:10:00Z", tz), "[about 3 hours later]"));
test("overnight → the next day", () =>
  assert.equal(gapMarker("2026-11-13T21:00:00Z", "2026-11-14T07:00:00Z", tz), "[the next day]"));
test("2 calendar days → 2 days later", () =>
  assert.equal(gapMarker("2026-11-12T10:00:00Z", "2026-11-14T10:00:00Z", tz), "[2 days later]"));
test("3 calendar days → 3 days later", () =>
  assert.equal(gapMarker("2026-11-11T10:00:00Z", "2026-11-14T10:00:00Z", tz), "[3 days later]"));

const tail = (iso: string[]): ChatHistoryItem[] => [
  {role: "assistant", text: "night!", sentAtISO: "2026-11-13T21:00:00Z"},
  ...iso.map((s) => ({role: "user" as const, text: "hey", sentAtISO: s})),
];

test("fresh rapid tail → no line", () =>
  assert.equal(
    tailTimingLine(tail(["2026-11-14T10:00:00Z", "2026-11-14T10:00:20Z"]), "2026-11-14T10:00:30Z", tz),
    null
  ));

test("stranded overnight tail → line says when they wrote and how long ago", () => {
  const line = tailTimingLine(
    tail(["2026-11-13T21:40:00Z", "2026-11-13T21:43:00Z"]),
    "2026-11-14T07:43:00Z",
    tz
  );
  assert.ok(line);
  assert.match(line, /2 unanswered messages/);
  assert.match(line, /22:40/);
  assert.match(line, /10 hours ago/);
  assert.match(line, /40 minutes after your last reply/);
});

test("single stranded message uses 'at'", () => {
  const line = tailTimingLine(tail(["2026-11-13T21:40:00Z"]), "2026-11-14T07:43:00Z", tz);
  assert.ok(line);
  assert.match(line, /1 unanswered message at 22:40 their time/);
});

test("assistant item without timestamp → clause omitted", () => {
  const history: ChatHistoryItem[] = [
    {role: "assistant", text: "night!"},
    {role: "user", text: "hey", sentAtISO: "2026-11-13T21:40:00Z"},
  ];
  const line = tailTimingLine(history, "2026-11-14T07:43:00Z", tz);
  assert.ok(line);
  assert.doesNotMatch(line, /after your last reply/);
});

test("no timestamps (old client) → no line", () =>
  assert.equal(tailTimingLine([{role: "user", text: "hi"}], "2026-11-14T10:00:00Z", tz), null));
