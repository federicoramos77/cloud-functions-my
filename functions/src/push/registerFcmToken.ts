import {onCall, HttpsError} from "firebase-functions/v2/https";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {mirrorToLifeClock} from "../proactive/lifeClockOps.js";

interface RegisterFcmTokenRequest {
  token: string;
  appVersion: string;
}

interface RegisterFcmTokenResponse {
  ok: boolean;
}

function validate(raw: unknown): RegisterFcmTokenRequest {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Request must be an object.");
  }
  const data = raw as Record<string, unknown>;

  if (typeof data.token !== "string" || typeof data.appVersion !== "string") {
    throw new HttpsError("invalid-argument", "token and appVersion must be strings.");
  }

  const token = data.token.trim();
  if (!token || token.length > 500) {
    throw new HttpsError("invalid-argument", "token is required (≤ 500 chars).");
  }

  const appVersion = data.appVersion.trim();
  if (!appVersion || appVersion.length > 40) {
    throw new HttpsError("invalid-argument", "appVersion is required (≤ 40 chars).");
  }

  return {token, appVersion};
}

// One token slot per user — v1 is single-device. Reinstalls or device changes
// overwrite the existing entry.
export const registerFcmToken = onCall(
  {region: "us-central1"},
  async (request): Promise<RegisterFcmTokenResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const input = validate(request.data);

    // fcmTokens doc remains the source of truth (carries appVersion + the
    // updatedAt audit field); lifeClock mirror lets the proactive
    // scheduler issue silent pushes without a follow-up read.
    await Promise.all([
      getFirestore().doc(`users/${uid}/fcmTokens/main`).set({
        token: input.token,
        appVersion: input.appVersion,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true}),
      mirrorToLifeClock(uid, {fcmToken: input.token}),
    ]);

    return {ok: true};
  }
);
