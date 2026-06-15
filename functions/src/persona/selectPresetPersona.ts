import {onCall, HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {buildPresetSelectionDoc} from "./buildPresetSelection.js";
import {PresetPersonaDoc} from "./presetTypes.js";
import {mirrorToLifeClock} from "../proactive/lifeClockOps.js";

/**
 * Apply a chosen preset persona to the caller's `persona/main`. Fast (no
 * generation): read the public preset doc, map it, `set` it (full overwrite,
 * no `job`), and seed the lifeClock so proactive pings work.
 *
 * Deliberately does NOT bump `users/{uid}.personasCreated` — selecting a
 * preset must not consume the one free custom-create (that counter is bumped
 * only by `onboardCreatePersona`).
 */
export const selectPresetPersona = onCall(
  {region: "us-central1", memory: "256MiB"},
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");

    const data = (request.data ?? {}) as Record<string, unknown>;
    const presetId = String(data.presetId ?? "").trim();
    if (presetId.length === 0) {
      throw new HttpsError("invalid-argument", "presetId is required.");
    }
    const userTimezone = String(data.userTimezone ?? "").trim();

    const presetSnap = await getFirestore()
      .doc(`presetPersonas/${presetId}`)
      .get();
    if (!presetSnap.exists) {
      throw new HttpsError("not-found", "Unknown preset.");
    }
    const preset = presetSnap.data() as PresetPersonaDoc;

    const selection = buildPresetSelectionDoc(preset, userTimezone);
    const now = FieldValue.serverTimestamp();

    // Full overwrite (set, not merge): a fresh persona is born here, so drop
    // any prior fields/job — mirrors onboardCreatePersona's `set`.
    await getFirestore()
      .doc(`users/${uid}/persona/main`)
      .set({...selection, createdAt: now, updatedAt: now});

    await mirrorToLifeClock(uid, {
      textingFrequency: selection.textingFrequency,
      userTimeZone: selection.timezone,
    });

    logger.info("selectPresetPersona: applied", {uid, presetId});

    // Return the descriptor so iOS can save straight into SwiftData without a
    // doc round-trip. iOS fills createdAt/updatedAt locally (= now).
    return {personaId: "main", ...selection};
  }
);
