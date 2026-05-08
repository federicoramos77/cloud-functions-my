import {getFirestore} from "firebase-admin/firestore";
import {getMessaging} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";

/**
 * Best-effort "your persona is ready" notification. Reads the FCM token the
 * iOS app uploaded via `registerFcmToken` (single-device, single doc) and
 * sends a banner push with `kind: "personaReady"` so the app can route taps
 * later if needed.
 *
 * All failures are swallowed — a missing token (permission denied, token
 * not yet uploaded, stale install) or a transient FCM error must never
 * fail the onboarding callable.
 */
export async function sendPersonaReadyPush(
  uid: string,
  displayName: string
): Promise<void> {
  try {
    const snap = await getFirestore()
      .doc(`users/${uid}/fcmTokens/main`)
      .get();
    const token = snap.data()?.token as string | undefined;
    if (!token) {
      logger.info("[push] personaReady skipped: no token", {uid});
      return;
    }
    await getMessaging().send({
      token,
      notification: {
        title: `${displayName} is ready`,
        body: "Tap to say hi.",
      },
      data: {kind: "personaReady"},
      apns: {payload: {aps: {sound: "default"}}},
    });
    logger.info("[push] personaReady sent", {uid});
  } catch (err) {
    logger.error("[push] personaReady failed", {uid, err});
  }
}
