import OpenAI from "openai";
import {NoveltyJudge} from "./composeProactiveMessage.js";
import {lastUserMessage, messagesSinceUserReply} from "./novelty.js";

const JUDGE_MODEL = "gpt-5.4-mini";

const JUDGE_INSTRUCTIONS = [
  "You check texts someone is about to send to a friend who hasn't replied to their last messages.",
  "For each numbered text, decide whether it gives the friend something they didn't already have.",
  "",
  "New: a question not already asked, a concrete suggestion or fact, an update about the sender's own life, " +
    "or a different topic.",
  "Not new: restating or rephrasing an earlier message, reacting again to the same thing, another " +
    "compliment, agreement or bit of enthusiasm about the same thing (even about a different aspect of it), " +
    "or repeating back what the friend told you as an opinion.",
  "Judge each text on its own: a new question doesn't make the praise next to it new.",
  "Answer in JSON with one verdict per text, in order.",
].join("\n");

export function makeNoveltyJudge(openai: OpenAI, uid: string): NoveltyJudge {
  return async (history, candidate) => {
    const friendSaid = lastUserMessage(history);
    const prompt = [
      ...(friendSaid ? ["The friend's last message:", friendSaid, ""] : []),
      "Sent since, still unanswered:",
      ...messagesSinceUserReply(history).map((message) => `- ${message}`),
      "",
      "About to send:",
      ...candidate.map((message, index) => `${index + 1}. ${message}`),
    ].join("\n");

    const result = await openai.responses.create({
      model: JUDGE_MODEL,
      input: [
        {role: "system", content: JUDGE_INSTRUCTIONS},
        {role: "user", content: prompt},
      ],
      stream: false,
      user: uid,
      text: {
        format: {
          type: "json_schema",
          name: "novelty_verdicts",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["verdicts"],
            properties: {
              verdicts: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["reason", "addsSomethingNew"],
                  properties: {
                    // Comes before the verdict so the model reasons first.
                    reason: {type: "string"},
                    addsSomethingNew: {type: "boolean"},
                  },
                },
              },
            },
          },
        },
      },
    });
    const {verdicts} = JSON.parse(result.output_text) as {verdicts: Array<{addsSomethingNew: unknown}>};
    if (!Array.isArray(verdicts) || verdicts.some((verdict) => typeof verdict.addsSomethingNew !== "boolean")) {
      throw new Error("Novelty judge returned an unexpected shape.");
    }
    return verdicts.map((verdict) => verdict.addsSomethingNew as boolean);
  };
}
