import {ChatHistoryItem, HistoryTurn, MAX_HISTORY} from "../chat/types.js";

function lastUserIndex(history: HistoryTurn[]): number {
  return history.map((turn) => turn.role).lastIndexOf("user");
}

export function lastUserMessage(history: HistoryTurn[]): string | undefined {
  return history[lastUserIndex(history)]?.text;
}

export function messagesSinceUserReply(history: HistoryTurn[]): string[] {
  return history.slice(lastUserIndex(history) + 1).map((turn) => turn.text);
}

export function appendSentMessages(history: HistoryTurn[], sent: string[]): HistoryTurn[] {
  const appended = sent.map((text): HistoryTurn => ({role: "assistant", text}));
  return [...history, ...appended].slice(-MAX_HISTORY);
}

const PHOTO_PLACEHOLDER = "[I sent a photo]";

export function historyAfterChatReply(chatHistory: ChatHistoryItem[], replyTexts: string[]): HistoryTurn[] {
  const textOnly = chatHistory
    .map((turn): HistoryTurn => ({
      role: turn.role,
      text: turn.text || (turn.imageBase64 ? PHOTO_PLACEHOLDER : ""),
    }))
    .filter((turn) => turn.text.length > 0);
  return appendSentMessages(textOnly, replyTexts);
}
