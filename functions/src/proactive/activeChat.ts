import {getFirestore} from "firebase-admin/firestore";
import {CLAIM_STALE_MS, ExistingResponse, toExistingResponse} from "../chat/claimResponse.js";

export function isActiveChatResponse(doc: ExistingResponse, nowMs: number): boolean {
  if (doc.status !== "generating" && doc.status !== "delivering") return false;
  return doc.claimedAtMs !== undefined && nowMs - doc.claimedAtMs < CLAIM_STALE_MS;
}

export async function hasActiveChatResponse(uid: string, nowMs: number): Promise<boolean> {
  const snap = await getFirestore()
    .collection(`users/${uid}/chatResponses`)
    .where("status", "in", ["generating", "delivering"])
    .get();
  return snap.docs.some((doc) => {
    const existing = toExistingResponse(doc.data());
    return existing !== undefined && isActiveChatResponse(existing, nowMs);
  });
}
