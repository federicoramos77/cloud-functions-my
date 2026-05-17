import {getFirestore} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

// `mismatched-credential` covers tokens minted against a different
// Firebase project, which Google's API gateway returns as a 401 with the
// generic "missing OAuth credential" wording — see firebase-admin's
// `MessagingClientErrorCode`.
//
// `third-party-auth-error` is the trickiest entry. The Admin SDK uses it
// both for a missing project-level APNs key AND for per-token failures
// like APNs returning BadDeviceToken (common after a sandbox ↔ production
// reinstall on the same device). We treat it as terminal because: (a) the
// project-level case fires for ALL users at once and `sendPersonaReadyPush`
// would also break — easy to spot in logs, the operator gets paged; and
// (b) the per-token case is the only path that can self-heal by clearing
// the broken token and letting the iOS app re-register a fresh one.
export const TERMINAL_TOKEN_ERRORS = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-argument",
  "messaging/invalid-registration-token",
  "messaging/mismatched-credential",
  "messaging/sender-id-mismatch",
  "messaging/third-party-auth-error",
]);

/**
 * Reads the FCM token uploaded via `registerFcmToken`. Returns undefined
 * when the doc is missing, the field is missing, or the read itself
 * fails — push delivery is best-effort and every caller must already
 * tolerate that.
 */
export async function readFcmToken(uid: string): Promise<string | undefined> {
  try {
    const snap = await getFirestore().doc(`users/${uid}/fcmTokens/main`).get();
    return snap.data()?.token as string | undefined;
  } catch (err) {
    logger.warn("[push] fcmToken read failed", {uid, err: String(err)});
    return undefined;
  }
}

/**
 * Deletes `users/{uid}/fcmTokens/main` when an FCM send fails with an
 * error code in `TERMINAL_TOKEN_ERRORS`. No-op for transient codes.
 * Subsequent sends bail out at the `!token` guard until the iOS app
 * re-registers a fresh token. `logTag` identifies the caller in the
 * cleanup-failure log line.
 */
export async function deleteStaleFcmTokenIfTerminal(
  uid: string,
  errCode: string,
  logTag: string
): Promise<void> {
  if (!TERMINAL_TOKEN_ERRORS.has(errCode)) return;
  try {
    await getFirestore().doc(`users/${uid}/fcmTokens/main`).delete();
  } catch (cleanupErr) {
    logger.warn(`[${logTag}] token cleanup failed`, {
      uid,
      cleanupErr: String(cleanupErr),
    });
  }
}
