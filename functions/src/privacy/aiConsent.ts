import {getFirestore, Timestamp} from "firebase-admin/firestore";
import {HttpsError, onCall} from "firebase-functions/v2/https";

export interface AIConsentRecord {
  version: string;
  choice: "granted" | "declined" | "withdrawn";
  updatedAtMs: number;
}

export function validateAIConsent(data: unknown): AIConsentRecord {
  const record = data as Partial<AIConsentRecord> | null;
  if (!record || typeof record !== "object" ||
      typeof record.version !== "string" || !record.version.trim() || record.version.length > 64 ||
      !["granted", "declined", "withdrawn"].includes(record.choice ?? "") ||
      typeof record.updatedAtMs !== "number" ||
      !Number.isSafeInteger(record.updatedAtMs) || record.updatedAtMs <= 0) {
    throw new HttpsError("invalid-argument", "Invalid AI permission record.");
  }
  return {
    version: record.version,
    choice: record.choice as AIConsentRecord["choice"],
    updatedAtMs: record.updatedAtMs,
  };
}

/** Records the app's explicit choice; existing AI endpoints never read this.
 * Keep account metadata outside the persona tree so existing cleanup stays unchanged.
 */
export const setAIConsent = onCall(
  {region: "us-central1", timeoutSeconds: 15, memory: "256MiB"},
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
    const record = validateAIConsent(request.data);
    const db = getFirestore();
    const ref = db.doc(`aiConsentRecords/${uid}`);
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
        // Clear saved scheduled input once when the app records a refusal.
        // Already-running work can finish; there is no per-request consent check.
        tx.delete(db.doc(`users/${uid}/proactiveContext/main`));
      }
    });
    return {ok: true};
  }
);
