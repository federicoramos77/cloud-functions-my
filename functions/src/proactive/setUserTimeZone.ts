import {onCall, HttpsError} from "firebase-functions/v2/https";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {SetUserTimeZoneRequest, SetUserTimeZoneResponse} from "./types.js";
import {mirrorToLifeClock} from "./lifeClockOps.js";

// Returns true if `tz` is recognised by the Node ICU runtime. Avoids a
// hardcoded allow-list; the runtime catalogue tracks IANA updates better.
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", {timeZone: tz});
    return true;
  } catch {
    return false;
  }
}

function validate(raw: unknown): SetUserTimeZoneRequest {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Request must be an object.");
  }
  const data = raw as Record<string, unknown>;
  const tz = String(data.timeZone ?? "").trim();
  if (!tz || tz.length > 80) {
    throw new HttpsError("invalid-argument", "timeZone is required (≤ 80 chars).");
  }
  if (!isValidTimeZone(tz)) {
    throw new HttpsError("invalid-argument", "timeZone must be a valid IANA name.");
  }
  return {timeZone: tz};
}

// Stamps the user's IANA time zone onto their persona doc. The proactive
// scheduler reads this on every tick to project the local-hour curve. The
// device fires this on every foreground transition where the local TZ
// differs from what's stored.
export const setUserTimeZone = onCall(
  {region: "us-central1"},
  async (request): Promise<SetUserTimeZoneResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    const input = validate(request.data);
    // Persona doc is the source of truth; lifeClock mirror lets the
    // scheduler pick the right local-hour curve without a follow-up read.
    await Promise.all([
      getFirestore()
        .doc(`users/${uid}/persona/main`)
        .set(
          {
            userTimeZone: input.timeZone,
            updatedAt: FieldValue.serverTimestamp(),
          },
          {merge: true}
        ),
      mirrorToLifeClock(uid, {userTimeZone: input.timeZone}),
    ]);
    return {ok: true};
  }
);
