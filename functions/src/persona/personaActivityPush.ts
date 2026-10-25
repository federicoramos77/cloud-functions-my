import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {getMessaging} from "firebase-admin/messaging";
import {onCall, HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {personaActivityPayload, PersonaActivityPhase} from "./personaActivityPayload.js";

/** Always read the current state, including when token registration arrives after completion. */
export async function pushPersonaActivity(uid: string, requestID: string): Promise<void> {
  try {
    const data = (await getFirestore().doc(`users/${uid}/personaCreateRequests/${requestID}`).get()).data();
    if (!data?.liveActivityToken || !data?.fcmToken) return;
    const phase: PersonaActivityPhase = data.status === "succeeded" ? "ready" :
      data.status === "failed" ? "failed" : data.status === "cancelled" ? "cancelled" :
        data.activityPhase === "portraits" ? "portraits" : "generating";
    // Emulator checks must not deliver real pushes.
    if (process.env.FUNCTIONS_EMULATOR === "true") return;
    await getMessaging().send(personaActivityPayload({
      fcmToken: data.fcmToken,
      liveActivityToken: data.liveActivityToken,
      phase,
      headshotBase64: data.headshotBase64,
      nowSeconds: Math.floor(Date.now() / 1000),
    }));
  } catch {
    // Push transport never changes the outcome of the user's creation.
    logger.warn("Persona Live Activity push could not be delivered", {uid, requestID});
  }
}

export async function updatePersonaActivityStage(uid: string, requestID: string): Promise<void> {
  try {
    const ref = getFirestore().doc(`users/${uid}/personaCreateRequests/${requestID}`);
    await getFirestore().runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      if (snapshot.data()?.status === "running") tx.update(ref, {activityPhase: "portraits"});
    });
    await pushPersonaActivity(uid, requestID);
  } catch {
    logger.warn("Persona Live Activity stage update failed", {uid, requestID});
  }
}

export const registerPersonaActivity = onCall({region: "us-central1"}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
  const {requestID, liveActivityToken, fcmToken} = request.data ?? {};
  if (typeof requestID !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(requestID) ||
      typeof liveActivityToken !== "string" || !/^[a-f0-9]{32,512}$/.test(liveActivityToken) ||
      typeof fcmToken !== "string" || fcmToken.length < 20 || fcmToken.length > 2048) {
    throw new HttpsError("invalid-argument", "Invalid Live Activity registration.");
  }
  // Registration can precede beginCustomCreation; it doesn't reserve or
  // consume the creation allowance. Every record is scoped to the caller.
  await getFirestore().doc(`users/${uid}/personaCreateRequests/${requestID}`).set({
    liveActivityToken, fcmToken, activityRegisteredAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  await pushPersonaActivity(uid, requestID);
  return {ok: true};
});
