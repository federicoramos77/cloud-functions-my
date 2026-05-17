import {test} from "node:test";
import assert from "node:assert/strict";
import {HttpsError} from "firebase-functions/v2/https";
import {validateContextBundle} from "./validateProactiveContext.js";

function validPersona() {
  return {
    displayName: "Alex",
    relationship: "friend",
    age: 28,
    gender: "nonbinary",
    personalityTraits: ["warm", "curious"],
    interests: ["coffee", "hiking"],
    textingStyle: "casual",
    textingFrequency: "medium",
  };
}

function validRaw() {
  return {
    persona: validPersona(),
    history: [
      {role: "user", text: "hey"},
      {role: "assistant", text: "hi"},
    ],
    memories: ["likes oat milk"],
    personaSelfFacts: ["mom is named Carla"],
    localNow: {iso: "2026-05-17T12:00:00Z", hour: 12},
  };
}

test("validateContextBundle: accepts a well-formed bundle", () => {
  const out = validateContextBundle(validRaw());
  assert.equal(out.persona.displayName, "Alex");
  assert.equal(out.history.length, 2);
  assert.deepEqual(out.memories, ["likes oat milk"]);
  assert.deepEqual(out.personaSelfFacts, ["mom is named Carla"]);
  assert.equal(out.localNow.hour, 12);
});

test("validateContextBundle: drops blank and non-string memories", () => {
  const raw = validRaw();
  raw.memories = ["", "  ", "real one", 42 as unknown as string, "  trim me  "];
  const out = validateContextBundle(raw);
  assert.deepEqual(out.memories, ["real one", "trim me"]);
});

test("validateContextBundle: drops history items with bad role or non-string text", () => {
  const raw = validRaw();
  raw.history = [
    {role: "user", text: "ok"},
    {role: "system" as unknown as "user", text: "nope"},
    {role: "assistant", text: 99 as unknown as string},
    {role: "assistant", text: "fine"},
  ];
  const out = validateContextBundle(raw);
  assert.deepEqual(out.history, [
    {role: "user", text: "ok"},
    {role: "assistant", text: "fine"},
  ]);
});

test("validateContextBundle: clamps history to last 40 turns", () => {
  const raw = validRaw();
  raw.history = Array.from({length: 60}, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text: `m${i}`,
  }));
  const out = validateContextBundle(raw);
  assert.equal(out.history.length, 40);
  // Newest 40 are kept — first kept is index 20.
  assert.equal(out.history[0].text, "m20");
  assert.equal(out.history[39].text, "m59");
});

test("validateContextBundle: tolerates missing personaSelfFacts", () => {
  const raw = validRaw() as Record<string, unknown>;
  delete raw.personaSelfFacts;
  const out = validateContextBundle(raw);
  assert.deepEqual(out.personaSelfFacts, []);
});

test("validateContextBundle: rejects non-object input", () => {
  assert.throws(() => validateContextBundle(null), (err) => err instanceof HttpsError);
  assert.throws(() => validateContextBundle("nope"), (err) => err instanceof HttpsError);
});

test("validateContextBundle: rejects missing persona", () => {
  const raw = validRaw() as Record<string, unknown>;
  delete raw.persona;
  assert.throws(
    () => validateContextBundle(raw),
    (err) => err instanceof HttpsError && err.message.includes("persona")
  );
});

test("validateContextBundle: rejects blank displayName", () => {
  const raw = validRaw();
  raw.persona.displayName = "   ";
  assert.throws(
    () => validateContextBundle(raw),
    (err) => err instanceof HttpsError && err.message.includes("displayName")
  );
});

test("validateContextBundle: rejects invalid relationship", () => {
  const raw = validRaw();
  raw.persona.relationship = "stranger" as unknown as "friend";
  assert.throws(
    () => validateContextBundle(raw),
    (err) => err instanceof HttpsError && err.message.includes("relationship")
  );
});

test("validateContextBundle: rejects invalid texting style/frequency", () => {
  const a = validRaw();
  a.persona.textingStyle = "telegraphic" as unknown as "casual";
  assert.throws(() => validateContextBundle(a), (err) => err instanceof HttpsError);

  const b = validRaw();
  b.persona.textingFrequency = "constant" as unknown as "medium";
  assert.throws(() => validateContextBundle(b), (err) => err instanceof HttpsError);
});

test("validateContextBundle: rejects missing or out-of-range localNow", () => {
  const a = validRaw() as Record<string, unknown>;
  delete a.localNow;
  assert.throws(() => validateContextBundle(a), (err) => err instanceof HttpsError);

  const b = validRaw();
  b.localNow.hour = 25;
  assert.throws(() => validateContextBundle(b), (err) => err instanceof HttpsError);

  const c = validRaw();
  c.localNow.iso = "";
  assert.throws(() => validateContextBundle(c), (err) => err instanceof HttpsError);
});

test("validateContextBundle: drops integer-rejected age", () => {
  const raw = validRaw();
  raw.persona.age = 28.5 as number;
  const out = validateContextBundle(raw);
  assert.equal(out.persona.age, undefined);
});
