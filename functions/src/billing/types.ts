import {Timestamp} from "firebase-admin/firestore";

export const PREMIUM_PRODUCT_IDS = new Set<string>([
  "premium.weekly",
  "premium.yearly",
]);

export interface RecordEntitlementRequest {
  active: boolean;
  productId: string | null;
  expiresAtMs: number | null;
}

export interface RecordEntitlementResponse {
  ok: true;
}

export interface PremiumStateDoc {
  active: boolean;
  productId: string | null;
  expiresAt: Timestamp | null;
  updatedAt: Timestamp;
}
