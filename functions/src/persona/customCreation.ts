import {randomUUID} from "node:crypto";
import {getFirestore, FieldValue, Timestamp} from "firebase-admin/firestore";
import {pushPersonaActivity} from "./personaActivityPush.js";
import {onCall, HttpsError} from "firebase-functions/v2/https";

// Longer than the callable's 600s maximum execution time. A killed function
// must not reserve the user's allowance forever.
const LEASE_MS = 11 * 60 * 1000;
const SUBSCRIBER_MONTHLY_LIMIT = 10;

function monthlyCreations(data: FirebaseFirestore.DocumentData | undefined, month: string): number {
  return data?.personaCreationMonth === month ? data.personasCreatedThisMonth ?? 0 : 0;
}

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
    const [userSnap, requestSnap, premiumSnap] = await Promise.all([
      tx.get(user), tx.get(request), tx.get(user.collection("premium").doc("state")),
    ]);
    const data = userSnap.data();
    const premium = premiumSnap.data();
    // Older apps mirror active subscriptions without an expiry date.
    const subscribed = premium?.active === true && (premium.expiresAt == null ||
      (premium.expiresAt instanceof Timestamp && premium.expiresAt.toMillis() > Date.now()));
    if (!subscribed && (data?.personasCreated ?? 0) >= 1) {
      throw new HttpsError("failed-precondition", "You've used your free persona creation. Subscribe to create more custom personas.");
    }
    if (subscribed && monthlyCreations(data, new Date().toISOString().slice(0, 7)) >= SUBSCRIBER_MONTHLY_LIMIT) {
      throw new HttpsError("resource-exhausted", "You've reached your monthly persona creation allowance. Try again next month.");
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
    tx.set(request, {status: "running", startedAt: job.startedAt, subscriptionCreation: subscribed}, {merge: true});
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
    // Honor the subscription checked at admission even if it expires while
    // images are generating. Clients cannot write this request record.
    const subscribed = requestSnap.data()?.subscriptionCreation === true;
    const data = userSnap.data();
    const month = new Date().toISOString().slice(0, 7);
    const monthlyCount = monthlyCreations(data, month);
    if (!subscribed && (data?.personasCreated ?? 0) >= 1) {
      throw new HttpsError("failed-precondition", "You've used your free persona creation. Subscribe to create more custom personas.");
    }
    if (subscribed && monthlyCount >= SUBSCRIBER_MONTHLY_LIMIT) {
      throw new HttpsError("resource-exhausted", "You've reached your monthly persona creation allowance. Try again next month.");
    }
    // Publish the persona and consume the allowance in the same transaction.
    tx.set(persona, {...descriptor, creationRequestID: id});
    tx.set(user, {
      personasCreated: FieldValue.increment(1),
      personaCreationMonth: month,
      personasCreatedThisMonth: monthlyCount + 1,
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
