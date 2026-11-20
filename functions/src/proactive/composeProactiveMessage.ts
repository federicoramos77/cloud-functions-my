import {HistoryTurn} from "../chat/types.js";
import {ProactiveDraft} from "./generateProactiveBubbles.js";
import {messagesSinceUserReply} from "./novelty.js";
import {ProactiveImageHint} from "./types.js";

export type NoveltyJudge = (history: HistoryTurn[], candidate: string[]) => Promise<boolean[]>;

export type ProactiveDecision =
  | {kind: "send"; bubbleTexts: string[]; imageHint: ProactiveImageHint | null}
  | {kind: "skip"; reason: "model-abstained" | "not-novel" | "judge-unavailable"};

export async function composeProactiveMessage(
  history: HistoryTurn[],
  draft: ProactiveDraft | null,
  judge: NoveltyJudge
): Promise<ProactiveDecision> {
  if (!draft) return {kind: "skip", reason: "model-abstained"};
  if (messagesSinceUserReply(history).length === 0) return {kind: "send", ...draft};

  const verdicts = await judge(history, draft.bubbleTexts).catch(() => null);
  if (verdicts?.length !== draft.bubbleTexts.length) return {kind: "skip", reason: "judge-unavailable"};

  const novel = draft.bubbleTexts.filter((_, index) => verdicts[index]);
  if (novel.length === 0) return {kind: "skip", reason: "not-novel"};
  return {kind: "send", bubbleTexts: novel, imageHint: draft.imageHint};
}
