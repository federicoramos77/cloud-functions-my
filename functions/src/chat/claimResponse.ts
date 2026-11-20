import {FieldValue, Timestamp} from "firebase-admin/firestore";

// Matches the client's 11 min stall window: a claim older than this is a
// dead instance (function timeout is 9 min), not a slow one.
export const CLAIM_STALE_MS = 11 * 60 * 1000;

export interface ExistingResponse {
  status: string;
  claimedAtMs?: number;
  attempt?: number;
}

export type ClaimDecision =
  | {kind: "create"}
  | {kind: "reclaim"; attempt: number}
  | {kind: "alreadyClaimed"};

export function toExistingResponse(
  data: FirebaseFirestore.DocumentData | undefined
): ExistingResponse | undefined {
  if (!data) return undefined;
  const claimedAt = (data.claimedAt ?? data.createdAt) as Timestamp | undefined;
  return {
    status: data.status as string,
    attempt: data.attempt as number | undefined,
    claimedAtMs: claimedAt?.toMillis(),
  };
}

export function decideClaim(
  existing: ExistingResponse | undefined,
  nowMs: number
): ClaimDecision {
  if (!existing) return {kind: "create"};
  const nextAttempt = (existing.attempt ?? 1) + 1;
  if (existing.status === "error") return {kind: "reclaim", attempt: nextAttempt};
  if (existing.status === "generating" || existing.status === "delivering") {
    const stale =
      existing.claimedAtMs === undefined ||
      nowMs - existing.claimedAtMs > CLAIM_STALE_MS;
    return stale ? {kind: "reclaim", attempt: nextAttempt} : {kind: "alreadyClaimed"};
  }
  return {kind: "alreadyClaimed"};
}

export type ClaimOutcome = ClaimDecision | {kind: "capped"};

// The cap applies only to a turn that would start generating: a retried
// kickoff of a turn already claimed or answered must attach, not be capped.
export async function claimResponseDoc(
  ref: FirebaseFirestore.DocumentReference,
  userMessageId: string,
  nowMs: number,
  ttlMs: number,
  capped: boolean
): Promise<ClaimOutcome> {
  return ref.firestore.runTransaction(async (tx): Promise<ClaimOutcome> => {
    const snap = await tx.get(ref);
    const decision = decideClaim(toExistingResponse(snap.data()), nowMs);
    if (decision.kind === "alreadyClaimed") return decision;
    if (capped) return {kind: "capped"};
    tx.set(ref, {
      responseId: userMessageId,
      userMessageId,
      status: "generating",
      attempt: decision.kind === "reclaim" ? decision.attempt : 1,
      claimedAt: Timestamp.fromMillis(nowMs),
      updatedAt: FieldValue.serverTimestamp(),
      bubbles: [],
      userFactCandidates: [],
      selfFactCandidates: [],
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(nowMs + ttlMs),
    });
    return decision;
  });
}
