import {test} from "node:test";
import assert from "node:assert/strict";
import {updateIfExists} from "./updateIfExists.js";

function fakeRef(update: (data: Record<string, unknown>) => Promise<unknown>) {
  return {update} as unknown as FirebaseFirestore.DocumentReference;
}

test("updateIfExists: updates an existing doc", async () => {
  const writes: Record<string, unknown>[] = [];
  const ref = fakeRef(async (data) => writes.push(data));
  assert.equal(await updateIfExists(ref, {status: "error"}), true);
  assert.deepEqual(writes, [{status: "error"}]);
});

test("updateIfExists: a missing doc stays missing", async () => {
  const ref = fakeRef(async () => {
    throw Object.assign(new Error("NOT_FOUND"), {code: 5});
  });
  assert.equal(await updateIfExists(ref, {status: "error"}), false);
});

test("updateIfExists: other errors still surface", async () => {
  const ref = fakeRef(async () => {
    throw Object.assign(new Error("UNAVAILABLE"), {code: 14});
  });
  await assert.rejects(updateIfExists(ref, {status: "error"}), /UNAVAILABLE/);
});
