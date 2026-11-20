import {getFirestore} from "firebase-admin/firestore";
import {ChatHistoryItem, HistoryTurn} from "../chat/types.js";
import {appendSentMessages, historyAfterChatReply} from "./novelty.js";

const GRPC_NOT_FOUND = 5;

const contextRef = (uid: string) => getFirestore().doc(`users/${uid}/proactiveContext/main`);

// Both writers only update an existing context: a missing doc means consent was
// withdrawn or the snapshot expired, and recreating it would undo that.

export async function recordChatExchange(
  uid: string,
  chatHistory: ChatHistoryItem[],
  replyTexts: string[]
): Promise<void> {
  try {
    await contextRef(uid).update({history: historyAfterChatReply(chatHistory, replyTexts)});
  } catch (err) {
    if ((err as {code?: unknown}).code !== GRPC_NOT_FOUND) throw err;
  }
}

export async function recordProactiveSent(uid: string, sent: string[]): Promise<void> {
  const ref = contextRef(uid);
  await ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const history = (snap.get("history") as HistoryTurn[] | undefined) ?? [];
    tx.update(ref, {history: appendSentMessages(history, sent)});
  });
}
