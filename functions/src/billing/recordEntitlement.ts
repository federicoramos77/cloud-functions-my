import {onCall, HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {FieldValue, getFirestore, Timestamp} from "firebase-admin/firestore";
import {
  PREMIUM_PRODUCT_IDS,
  RecordEntitlementRequest,
  RecordEntitlementResponse,
} from "./types.js";

function validate(raw: unknown): RecordEntitlementRequest {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Body must be an object.");
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.active !== "boolean") {
    throw new HttpsError("invalid-argument", "active must be boolean.");
  }

  let productId: string | null = null;
  if (data.productId !== null && data.productId !== undefined) {
    if (typeof data.productId !== "string") {
      throw new HttpsError("invalid-argument", "productId must be string or null.");
    }
    if (!PREMIUM_PRODUCT_IDS.has(data.productId)) {
      throw new HttpsError("invalid-argument", "productId is not a known SKU.");
    }
    productId = data.productId;
  }

  let expiresAtMs: number | null = null;
  if (data.expiresAtMs !== null && data.expiresAtMs !== undefined) {
    if (typeof data.expiresAtMs !== "number" || !Number.isFinite(data.expiresAtMs)) {
      throw new HttpsError("invalid-argument", "expiresAtMs must be a finite number or null.");
    }
    expiresAtMs = data.expiresAtMs;
  }

  return {active: data.active, productId, expiresAtMs};
}

export const recordEntitlement = onCall<unknown, Promise<RecordEntitlementResponse>>(
  {region: "us-central1"},
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    const input = validate(request.data);
    const db = getFirestore();
    const expiresAt = input.expiresAtMs !== null ?
      Timestamp.fromMillis(input.expiresAtMs) :
      null;

    await Promise.all([
      db.doc(`users/${uid}/premium/state`).set({
        active: input.active,
        productId: input.productId,
        expiresAt,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true}),
      db.doc(`users/${uid}`).set({
        lastInteractionAt: FieldValue.serverTimestamp(),
      }, {merge: true}),
    ]);

    logger.info("recordEntitlement: stored", {
      uid,
      active: input.active,
      productId: input.productId,
    });
    return {ok: true};
  }
);
