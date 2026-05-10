import {onSchedule} from "firebase-functions/v2/scheduler";
import {getFirestore, Timestamp, FieldValue} from "firebase-admin/firestore";
import {getMessaging} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";
import {randomUUID} from "node:crypto";
import {fireProbability, pickArchetype} from "./probability.js";
import {LifeClockDoc, ProactiveMood} from "./types.js";
import {
  TICK_INTERVAL_MIN,
  currentLocalHour,
  nextRegularTick,
  nextTickAfterFire,
} from "./lifeClockOps.js";

const PING_TTL_MIN = 60;
// FCM error codes that mean "this stored token will never deliver." Anything
// else (server-unavailable, internal-error, quota) gets retried on the next
// tick. `mismatched-credential` covers tokens minted against a different
// Firebase project, which Google's API gateway returns as a 401 with the
// generic "missing OAuth credential" wording — see
// firebase-admin's `MessagingClientErrorCode`.
const TERMINAL_TOKEN_ERRORS = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-argument",
  "messaging/invalid-registration-token",
  "messaging/mismatched-credential",
  "messaging/sender-id-mismatch",
]);
// Bounded fan-out per cron run. Big enough that latency for thousands of
// due users stays well inside the 540s timeout; small enough that we don't
// flood Firestore with thousands of parallel writes.
const USER_EVAL_CONCURRENCY = 50;

export const tickProactiveLifeClock = onSchedule(
  {
    region: "us-central1",
    schedule: `every ${TICK_INTERVAL_MIN} minutes`,
    memory: "256MiB",
    timeoutSeconds: 540,
  },
  async () => {
    const db = getFirestore();
    const nowMs = Date.now();

    // Filter at the query layer instead of reading every user doc. Users
    // whose nextTickAt is in the future (sleeping, mid-cooldown, freshly
    // seeded) don't appear at all. Requires a single-field exemption on
    // the `lifeClock` collection group for `nextTickAt` — declared in
    // firestore.indexes.json.
    const dueSnap = await db
      .collectionGroup("lifeClock")
      .where("nextTickAt", "<=", Timestamp.fromMillis(nowMs))
      .get();

    let evaluated = 0;
    let fired = 0;
    for (let i = 0; i < dueSnap.docs.length; i += USER_EVAL_CONCURRENCY) {
      const chunk = dueSnap.docs.slice(i, i + USER_EVAL_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map((doc) => evaluateLifeClockDoc(doc, nowMs))
      );
      results.forEach((r, idx) => {
        if (r.status === "fulfilled") {
          evaluated++;
          if (r.value.fired) fired++;
        } else {
          logger.warn("tickProactiveLifeClock: user eval failed", {
            uid: chunk[idx].ref.parent.parent?.id,
            err: String(r.reason),
          });
        }
      });
    }
    logger.info("tickProactiveLifeClock: done", {
      due: dueSnap.size,
      evaluated,
      fired,
    });
  }
);

interface TickResult {
  fired: boolean;
}

async function evaluateLifeClockDoc(
  doc: FirebaseFirestore.QueryDocumentSnapshot,
  nowMs: number
): Promise<TickResult> {
  const uid = doc.ref.parent.parent?.id;
  if (!uid) return {fired: false};

  const lc = doc.data() as LifeClockDoc;
  const userTimeZone = lc.userTimeZone ?? "UTC";
  const slideForward = () => doc.ref.update({
    nextTickAt: Timestamp.fromMillis(nextRegularTick(nowMs, userTimeZone)),
    lastTickAt: Timestamp.fromMillis(nowMs),
  });

  // No FCM token = can't deliver. Whoever registers a token next will
  // mirror it back via mirrorToLifeClock.
  if (!lc.fcmToken) {
    await slideForward();
    return {fired: false};
  }

  const localHour = currentLocalHour(nowMs, userTimeZone);
  const minsSinceLastFire = lc.lastFireAt ?
    (nowMs - lc.lastFireAt.toMillis()) / 60_000 :
    Number.POSITIVE_INFINITY;
  const textingFrequency = lc.textingFrequency ?? "medium";
  const mood = (lc.mood as ProactiveMood | undefined) ?? "neutral";

  const p = fireProbability({
    textingFrequency,
    localHour,
    minsSinceLastFire,
    unansweredFiresInRow: lc.unansweredFiresInRow ?? 0,
    mood,
  });

  if (Math.random() >= p) {
    await slideForward();
    return {fired: false};
  }

  // FIRE.
  const archetype = pickArchetype();
  const pingId = randomUUID();
  const db = getFirestore();
  const pingRef = db.doc(`users/${uid}/proactivePings/${pingId}`);
  await pingRef.set({
    pingId,
    archetype,
    livedEventId: null, // Phase 4 pre-selects for archetypes that need a seed.
    status: "queued",
    createdAt: Timestamp.fromMillis(nowMs),
    claimedAt: null,
    deliveredAt: null,
    expiresAt: Timestamp.fromMillis(nowMs + PING_TTL_MIN * 60_000),
  });

  try {
    await getMessaging().send({
      token: lc.fcmToken,
      data: {kind: "proactive", pingId},
      apns: {
        // Silent / background push: APNs delivers without alerting the
        // user; the iOS app wakes via didReceiveRemoteNotification.
        headers: {"apns-push-type": "background", "apns-priority": "5"},
        payload: {aps: {"content-available": 1}},
      },
    });
  } catch (err) {
    const errCode = (err as {code?: string})?.code ?? "unknown";
    logger.warn("tickProactiveLifeClock: FCM send failed", {uid, errCode, err: String(err)});

    // Terminal token errors — the stored fcmToken will never recover. Clear
    // it so subsequent ticks skip this user (the `!lc.fcmToken` guard above)
    // until the iOS app re-registers via `registerFcmToken`. Without this,
    // each broken UID burns three Firestore writes per cron run forever.
    if (TERMINAL_TOKEN_ERRORS.has(errCode)) {
      await Promise.all([
        doc.ref.update({fcmToken: FieldValue.delete()}),
        db.doc(`users/${uid}/fcmTokens/main`).delete(),
      ]).catch((cleanupErr) => {
        logger.warn("tickProactiveLifeClock: token cleanup failed", {
          uid,
          cleanupErr: String(cleanupErr),
        });
      });
    }

    await pingRef.update({status: "expired"}).catch(() => undefined);
    await slideForward();
    return {fired: false};
  }

  await doc.ref.update({
    nextTickAt: Timestamp.fromMillis(nextTickAfterFire(nowMs, userTimeZone)),
    lastTickAt: Timestamp.fromMillis(nowMs),
    lastFireAt: Timestamp.fromMillis(nowMs),
    unansweredFiresInRow: (lc.unansweredFiresInRow ?? 0) + 1,
  });

  logger.info("tickProactiveLifeClock: fired", {uid, pingId, archetype, p, localHour});
  return {fired: true};
}
