import {randomUUID} from "node:crypto";
import {getFirestore, FieldValue, Timestamp} from "firebase-admin/firestore";
import {pushPersonaActivity} from "./personaActivityPush.js";
import {onCall, HttpsError} from "firebase-functions/v2/https";

// Longer than the callable's 600s maximum execution time. A killed function
// must not reserve the user's allowance forever.
const LEASE_MS = 11 * 60 * 1000;

export function creationRequestID(raw: unknown): string {
  if (raw === undefined) return randomUUID(); // Older app versions.
  if (typeof raw !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(raw)) {
    throw new HttpsError("invalid-argument", "Invalid creation request.");
  }
  return raw;
}

export async function beginCustomCreation(uid: string, id: string): Promise<void> {
  const db = getFirestore();
  const user = db.doc(`users/${uid}`);
  const persona = db.doc(`users/${uid}/persona/main`);
  const request = db.doc(`users/${uid}/personaCreateRequests/${id}`);
  await db.runTransaction(async (tx) => {
    const [userSnap, requestSnap] = await Promise.all([tx.get(user), tx.get(request)]);
    const data = userSnap.data();
    if ((data?.personasCreated ?? 0) >= 1) {
      throw new HttpsError("failed-precondition", "You've already created your one custom persona.");
    }
    if (requestSnap.data()?.status) {
      throw new HttpsError("failed-precondition", "This creation request has already been handled. Please try again.");
    }
    const active = data?.activePersonaCreate;
    if (active?.startedAt?.toMillis() > Date.now() - LEASE_MS) {
      throw new HttpsError("already-exists", "Your persona is still being created. Please wait for it to finish.");
    }
    const job = {id, kind: "create", status: "running", startedAt: Timestamp.now()};
    tx.set(user, {activePersonaCreate: {id, startedAt: job.startedAt}}, {merge: true});
    tx.set(request, {status: "running", startedAt: job.startedAt}, {merge: true});
    // Preserve the current persona until success. Cancelling must keep it usable.
    tx.set(persona, {job}, {merge: true});
  });
}

export async function finishCustomCreation(
  uid: string, id: string, descriptor: Record<string, unknown>, headshotBase64?: string
): Promise<void> {
  const db = getFirestore();
  const user = db.doc(`users/${uid}`);
  const persona = db.doc(`users/${uid}/persona/main`);
  const request = db.doc(`users/${uid}/personaCreateRequests/${id}`);
  await db.runTransaction(async (tx) => {
    const [userSnap, personaSnap, requestSnap] = await Promise.all([
      tx.get(user), tx.get(persona), tx.get(request),
    ]);
    if (userSnap.data()?.activePersonaCreate?.id !== id ||
        personaSnap.data()?.job?.id !== id || requestSnap.data()?.status !== "running") {
      throw new HttpsError("cancelled", "Persona creation was cancelled.");
    }
    if ((userSnap.data()?.personasCreated ?? 0) >= 1) {
      throw new HttpsError("failed-precondition", "You've already created your one custom persona.");
    }
    // Publish the persona and consume the allowance in the same transaction.
    tx.set(persona, {...descriptor, creationRequestID: id});
    tx.set(user, {
      personasCreated: FieldValue.increment(1),
      lastPersonaCreatedAt: FieldValue.serverTimestamp(),
      activePersonaCreate: FieldValue.delete(),
    }, {merge: true});
    tx.set(request, {status: "succeeded", ...(headshotBase64 ? {headshotBase64} : {})}, {merge: true});
  });
}

export async function failCustomCreation(uid: string, id: string, message: string): Promise<void> {
  const db = getFirestore();
  const user = db.doc(`users/${uid}`);
  const persona = db.doc(`users/${uid}/persona/main`);
  await db.runTransaction(async (tx) => {
    const [userSnap, personaSnap] = await Promise.all([tx.get(user), tx.get(persona)]);
    if (userSnap.data()?.activePersonaCreate?.id !== id) return;
    tx.set(user, {activePersonaCreate: FieldValue.delete()}, {merge: true});
    tx.set(db.doc(`users/${uid}/personaCreateRequests/${id}`), {status: "failed"}, {merge: true});
    if (personaSnap.data()?.job?.id === id) {
      tx.update(persona, {"job.status": "failed", "job.error": message});
    }
  });
}

export async function cancelCustomCreation(uid: string, id: string): Promise<{completed: boolean}> {
  const db = getFirestore();
  const user = db.doc(`users/${uid}`);
  const persona = db.doc(`users/${uid}/persona/main`);
  const request = db.doc(`users/${uid}/personaCreateRequests/${id}`);
  return db.runTransaction(async (tx) => {
    const [userSnap, personaSnap, requestSnap] = await Promise.all([
      tx.get(user), tx.get(persona), tx.get(request),
    ]);
    if (requestSnap.data()?.status === "succeeded") return {completed: true};
    // A tombstone also handles Cancel arriving before the create request.
    tx.set(request, {status: "cancelled"}, {merge: true});
    if (userSnap.data()?.activePersonaCreate?.id === id) {
      tx.set(user, {activePersonaCreate: FieldValue.delete()}, {merge: true});
    }
    if (personaSnap.data()?.job?.id === id) {
      if (personaSnap.data()?.displayName) {
        tx.update(persona, {job: FieldValue.delete()});
      } else {
        tx.delete(persona);
      }
    }
    return {completed: false};
  });
}

export const cancelPersonaCreation = onCall({region: "us-central1"}, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const id = creationRequestID(request.data?.requestID);
  const result = await cancelCustomCreation(request.auth.uid, id);
  await pushPersonaActivity(request.auth.uid, id);
  return result;
});
