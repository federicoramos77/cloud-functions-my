import {getFirestore, Timestamp} from "firebase-admin/firestore";
import {HttpsError, onCall} from "firebase-functions/v2/https";

export const AI_CONSENT_VERSION = "2026-10-31.1";

export interface AIConsentRecord {
  version: string;
  choice: "granted" | "declined" | "withdrawn";
  updatedAtMs: number;
}

export function hasAIConsent(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const record = data as Partial<AIConsentRecord>;
  return record.version === AI_CONSENT_VERSION &&
    record.choice === "granted" &&
    typeof record.updatedAtMs === "number" &&
    Number.isFinite(record.updatedAtMs) && record.updatedAtMs > 0;
}

export function validateAIConsent(data: unknown): AIConsentRecord {
  const record = data as Partial<AIConsentRecord> | null;
  if (!record || typeof record !== "object" ||
      typeof record.version !== "string" || record.version.length > 64 ||
      !["granted", "declined", "withdrawn"].includes(record.choice ?? "") ||
      typeof record.updatedAtMs !== "number" ||
      !Number.isSafeInteger(record.updatedAtMs) || record.updatedAtMs <= 0) {
    throw new HttpsError("invalid-argument", "Invalid AI permission record.");
  }
  if (record.choice === "granted" && record.version !== AI_CONSENT_VERSION) {
    throw new HttpsError("failed-precondition", "Review the updated AI disclosure.");
  }
  return {
    version: record.version,
    choice: record.choice as AIConsentRecord["choice"],
    updatedAtMs: record.updatedAtMs,
  };
}

export async function requireAIConsent(uid: string): Promise<void> {
  const snapshot = await getFirestore().doc(`users/${uid}/privacy/aiConsent`).get();
  if (!hasAIConsent(snapshot.data())) {
    throw new HttpsError("permission-denied", "AI data-sharing permission is required.");
  }
}

/** Recheck immediately before every provider request, including SDK retries
 * and later stages of long-running image jobs. Never cache authorization.
 */
export function consentCheckedFetch(
  uid: string,
  check: (uid: string) => Promise<void> = requireAIConsent,
  fetcher: typeof fetch = fetch
): typeof fetch {
  return async (input, init) => {
    await check(uid);
    return fetcher(input, init);
  };
}

export const setAIConsent = onCall(
  {region: "us-central1", timeoutSeconds: 15, memory: "256MiB"},
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
    const record = validateAIConsent(request.data);
    const db = getFirestore();
    const ref = db.doc(`users/${uid}/privacy/aiConsent`);
    await db.runTransaction(async (tx) => {
      const previous = (await tx.get(ref)).data() as AIConsentRecord | undefined;
      if (previous && previous.updatedAtMs > record.updatedAtMs) {
        throw new HttpsError("failed-precondition", "A newer permission choice is already saved.");
      }
      if (previous && previous.updatedAtMs === record.updatedAtMs &&
          (previous.choice !== record.choice || previous.version !== record.version)) {
        throw new HttpsError("failed-precondition", "Permission choice conflicts with the saved record.");
      }
      tx.set(ref, {...record, receivedAt: Timestamp.now()});
      if (record.choice !== "granted") {
        // Remove the saved input as well as blocking all future provider calls.
        tx.delete(db.doc(`users/${uid}/proactiveContext/main`));
      }
    });
    return {ok: true};
  }
);
