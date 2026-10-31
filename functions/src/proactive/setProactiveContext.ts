import {hasAIConsent} from "../privacy/aiConsent.js";
import {onCall, HttpsError} from "firebase-functions/v2/https";
import {getFirestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {mirrorToLifeClock} from "./lifeClockOps.js";
import {validateContextBundle} from "./validateProactiveContext.js";
import {ProactiveContextDoc, SetProactiveContextResponse} from "./types.js";

// 30h covers a normal sleep + the next day's first wake before the user
// re-opens the app. Anything older than that and the cron should treat
// the snapshot as too stale to drive a proactive message (the user's
// situation has likely changed) — it'll wait for the next backgrounding
// to refresh.
const CONTEXT_TTL_MS = 30 * 60 * 60 * 1000;

/**
 * Persists a fresh proactive context snapshot at
 * `users/{uid}/proactiveContext/main`. Called by iOS on
 * `scenePhase` → `.background` so the cron has the latest chat tail,
 * memories, and persona self-facts to generate from when it decides to
 * fire. The doc is overwritten on every call (no history of snapshots
 * is kept), and the TTL policy on `expiresAt` reaps any orphans.
 */
export const setProactiveContext = onCall(
  {region: "us-central1", timeoutSeconds: 30, memory: "256MiB"},
  async (request): Promise<SetProactiveContextResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const bundle = validateContextBundle(request.data);
    const now = Timestamp.now();
    const doc: ProactiveContextDoc = {
      persona: bundle.persona,
      history: bundle.history,
      memories: bundle.memories,
      personaSelfFacts: bundle.personaSelfFacts ?? [],
      localNow: bundle.localNow,
      updatedAt: now,
      expiresAt: Timestamp.fromMillis(now.toMillis() + CONTEXT_TTL_MS),
    };

    const db = getFirestore();
    await db.runTransaction(async (tx) => {
      const consent = await tx.get(db.doc(`users/${uid}/privacy/aiConsent`));
      if (!hasAIConsent(consent.data())) {
        throw new HttpsError("permission-denied", "AI data-sharing permission is required.");
      }
      tx.set(db.doc(`users/${uid}/proactiveContext/main`), doc);
    });
    // The local persona is authoritative. Settings can change the pace
    // after creation, so refresh the scheduler's mirror on every snapshot.
    // Only this preference changes; cooldowns and unanswered counts survive.
    await mirrorToLifeClock(uid, {
      textingFrequency: bundle.persona.textingFrequency,
    });

    logger.info("[proactiveContext] set", {
      uid,
      historyLen: bundle.history.length,
      memoryCount: bundle.memories.length,
      selfFactCount: doc.personaSelfFacts.length,
    });
    return {ok: true};
  }
);
