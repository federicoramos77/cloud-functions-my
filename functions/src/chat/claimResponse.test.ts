import {test} from "node:test";
import assert from "node:assert/strict";
import {Timestamp} from "firebase-admin/firestore";
import {claimResponseDoc, decideClaim, toExistingResponse} from "./claimResponse.js";

const now = Date.parse("2026-11-14T12:00:00Z");
const min = 60_000;

test("missing doc is created", () => assert.deepEqual(decideClaim(undefined, now), {kind: "create"}));

for (const status of ["generating", "delivering"]) {
  test(`fresh ${status} is already claimed`, () =>
    assert.deepEqual(decideClaim({status, claimedAtMs: now - 2 * min, attempt: 1}, now), {kind: "alreadyClaimed"}));
  test(`stale ${status} is reclaimed`, () =>
    assert.deepEqual(decideClaim({status, claimedAtMs: now - 12 * min, attempt: 1}, now), {kind: "reclaim", attempt: 2}));
}

test("done is never reclaimed, however old", () =>
  assert.deepEqual(decideClaim({status: "done", claimedAtMs: now - 2 * 24 * 60 * min}, now), {kind: "alreadyClaimed"}));
test("error is reclaimed with attempt + 1", () =>
  assert.deepEqual(decideClaim({status: "error", claimedAtMs: now - min, attempt: 2}, now), {kind: "reclaim", attempt: 3}));
test("legacy doc without attempt reclaims as attempt 2", () =>
  assert.deepEqual(decideClaim({status: "error"}, now), {kind: "reclaim", attempt: 2}));
test("generating without a timestamp is treated as stale", () =>
  assert.deepEqual(decideClaim({status: "generating"}, now), {kind: "reclaim", attempt: 2}));

test("toExistingResponse: undefined data yields undefined", () =>
  assert.equal(toExistingResponse(undefined), undefined));
test("toExistingResponse: claimedAt is preferred over createdAt", () =>
  assert.deepEqual(
    toExistingResponse({
      status: "generating",
      attempt: 2,
      claimedAt: Timestamp.fromMillis(now - min),
      createdAt: Timestamp.fromMillis(now - 5 * min),
    }),
    {status: "generating", attempt: 2, claimedAtMs: now - min}
  ));
test("toExistingResponse: legacy doc falls back to createdAt", () =>
  assert.deepEqual(
    toExistingResponse({status: "error", createdAt: Timestamp.fromMillis(now - 5 * min)}),
    {status: "error", attempt: undefined, claimedAtMs: now - 5 * min}
  ));
test("toExistingResponse: no timestamps leaves claimedAtMs undefined", () =>
  assert.equal(toExistingResponse({status: "generating"})?.claimedAtMs, undefined));

function fakeRef(data: Record<string, unknown> | undefined) {
  const writes: Record<string, unknown>[] = [];
  const tx = {
    get: async () => ({data: () => data}),
    set: (_ref: unknown, value: Record<string, unknown>) => writes.push(value),
  };
  const ref = {firestore: {runTransaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)}};
  return {ref: ref as unknown as FirebaseFirestore.DocumentReference, writes};
}

test("claimResponseDoc: create writes a full generating doc", async () => {
  const {ref, writes} = fakeRef(undefined);
  const decision = await claimResponseDoc(ref, "msg-1", now, 7 * 24 * 60 * min, false);
  assert.deepEqual(decision, {kind: "create"});
  assert.equal(writes.length, 1);
  assert.equal(writes[0].responseId, "msg-1");
  assert.equal(writes[0].userMessageId, "msg-1");
  assert.equal(writes[0].status, "generating");
  assert.equal(writes[0].attempt, 1);
  assert.deepEqual(writes[0].bubbles, []);
  assert.equal((writes[0].claimedAt as Timestamp).toMillis(), now);
  assert.equal((writes[0].expiresAt as Timestamp).toMillis(), now + 7 * 24 * 60 * min);
});

test("claimResponseDoc: reclaim overwrites with attempt + 1", async () => {
  const {ref, writes} = fakeRef({status: "error", attempt: 1});
  const decision = await claimResponseDoc(ref, "msg-1", now, min, false);
  assert.deepEqual(decision, {kind: "reclaim", attempt: 2});
  assert.equal(writes[0].attempt, 2);
});

test("claimResponseDoc: fresh claim writes nothing", async () => {
  const {ref, writes} = fakeRef({status: "generating", attempt: 1, claimedAt: Timestamp.fromMillis(now - min)});
  assert.deepEqual(await claimResponseDoc(ref, "msg-1", now, min, false), {kind: "alreadyClaimed"});
  assert.equal(writes.length, 0);
});

test("claimResponseDoc: capped turn without a doc is refused and writes nothing", async () => {
  const {ref, writes} = fakeRef(undefined);
  assert.deepEqual(await claimResponseDoc(ref, "msg-1", now, min, true), {kind: "capped"});
  assert.equal(writes.length, 0);
});

test("claimResponseDoc: capped retry of a live claim still attaches", async () => {
  const {ref, writes} = fakeRef({status: "generating", attempt: 1, claimedAt: Timestamp.fromMillis(now - min)});
  assert.deepEqual(await claimResponseDoc(ref, "msg-1", now, min, true), {kind: "alreadyClaimed"});
  assert.equal(writes.length, 0);
});

test("claimResponseDoc: capped retry of a finished turn still attaches", async () => {
  const {ref, writes} = fakeRef({status: "done", attempt: 1, claimedAt: Timestamp.fromMillis(now - min)});
  assert.deepEqual(await claimResponseDoc(ref, "msg-1", now, min, true), {kind: "alreadyClaimed"});
  assert.equal(writes.length, 0);
});

test("claimResponseDoc: capped turn with an errored doc is refused, not reclaimed", async () => {
  const {ref, writes} = fakeRef({status: "error", attempt: 1});
  assert.deepEqual(await claimResponseDoc(ref, "msg-1", now, min, true), {kind: "capped"});
  assert.equal(writes.length, 0);
});
