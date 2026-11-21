import {randomUUID} from "node:crypto";
import {defineSecret} from "firebase-functions/params";
import OpenAI from "openai";
import {buildProactiveSystemPrompt, SKIP_MARKER} from "./buildProactiveSystemPrompt.js";
import {messagesSinceUserReply} from "./novelty.js";
import {
  ProactiveArchetype,
  ProactiveBubble,
  ProactiveImageHint,
} from "./types.js";
import {HistoryTurn, PersonaContext} from "../chat/types.js";
import {CHAT_MODEL, CHAT_REASONING} from "../chat/chatModel.js";

export const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

let openAIClient: OpenAI | undefined;
export function getOpenAI(): OpenAI {
  if (!openAIClient) {
    openAIClient = new OpenAI({apiKey: OPENAI_API_KEY.value()});
  }
  return openAIClient;
}

export interface GenerateProactiveBubblesArgs {
  persona: PersonaContext;
  archetype: ProactiveArchetype;
  // Already resolved by the caller from the lifeClock doc (or null when
  // archetype != "lived-experience"). The helper doesn't touch Firestore.
  livedEvent: {summary: string; tag: string} | null;
  history: HistoryTurn[];
  memories: string[];
  personaSelfFacts: string[];
  // Forwarded to OpenAI's `user` field for per-end-user abuse tracking.
  uid: string;
}

export interface ProactiveDraft {
  bubbleTexts: string[];
  // Present when `archetype === "photo-moment"` and the model emitted a
  // `[snap: ...]` line. Server-internal only — the cron consumes it to
  // drive image gen and never persists it on the response doc.
  imageHint: ProactiveImageHint | null;
}

/**
 * Thrown when bubble generation can't produce a usable result. Callers
 * decide how to respond (callable → HttpsError; cron → log + slide
 * nextTickAt forward without firing).
 */
export class ProactiveGenerationError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "ProactiveGenerationError";
  }
}

/**
 * Streams a proactive opening from OpenAI's Responses API and splits the
 * result into client-paced bubbles. Pure transform: no Firestore reads
 * or writes — the caller resolves inputs (persona, archetype, lived
 * event, history) and handles persistence after this returns. Resolves to
 * null when the persona chooses to stay quiet.
 */
export async function generateProactiveBubbles(
  args: GenerateProactiveBubblesArgs
): Promise<ProactiveDraft | null> {
  const systemPrompt = buildProactiveSystemPrompt(
    args.persona,
    args.archetype,
    args.livedEvent,
    args.memories,
    args.personaSelfFacts,
    messagesSinceUserReply(args.history)
  );

  type Msg = {role: "system" | "user" | "assistant"; content: string};
  const messages: Msg[] = [
    {role: "system", content: systemPrompt},
    ...args.history.map((m): Msg => ({role: m.role, content: m.text})),
    // Synthetic kick-off: tells the model to produce its proactive
    // opening now without putting words in the user's mouth that they
    // didn't say.
    {
      role: "user",
      content:
        "[system] Please write your proactive opening message now, " +
        "following the archetype directive in the system prompt above. " +
        `Output 1-3 bubbles separated by blank lines, or exactly ${SKIP_MARKER} ` +
        "if you have nothing new to say. No preamble.",
    },
  ];

  let fullText = "";
  try {
    const stream = await getOpenAI().responses.create({
      model: CHAT_MODEL,
      input: messages,
      stream: true,
      user: args.uid,
      reasoning: CHAT_REASONING,
    });
    for await (const event of stream) {
      switch (event.type) {
      case "response.output_text.delta":
        fullText += event.delta;
        break;
      case "response.failed":
      case "response.incomplete":
        throw new ProactiveGenerationError(
          "Model failed to complete the message."
        );
      default:
        break;
      }
    }
  } catch (err) {
    if (err instanceof ProactiveGenerationError) throw err;
    throw new ProactiveGenerationError("Couldn't generate the message.", err);
  }

  const draft = parseProactiveOutput(fullText);
  if (draft?.bubbleTexts.length === 0) {
    throw new ProactiveGenerationError("Empty model output.");
  }
  return draft;
}

export function parseProactiveOutput(text: string): ProactiveDraft | null {
  const {cleaned, imageHint} = extractSnapMarker(text);
  const bubbleTexts = splitIntoBubbles(cleaned);
  if (bubbleTexts.some((bubble) => SKIP_PATTERN.test(bubble))) {
    return null;
  }
  return {bubbleTexts, imageHint};
}

const SKIP_PATTERN = /^\[\s*skip\s*\]$/i;

export function toProactiveBubbles(bubbleTexts: string[]): ProactiveBubble[] {
  return bubbleTexts.map((text, idx) => ({
    id: randomUUID(),
    text,
    // Pacing baseline: ~1.4s for the first bubble, then per-bubble extra
    // proportional to length (capped). Client may override on display.
    displayDelayMs: 1400 + idx * Math.min(2200, 200 + text.length * 28),
  }));
}

// Pulls the trailing `[snap: <scene>]` line out of the model output.
// Returns the cleaned text (marker removed, surrounding blank lines
// collapsed) and the extracted hint. Mirrors chat/extractPhotoIntent's
// shape but uses a distinct marker so the proactive parser doesn't drift
// with chat's framing rules (proactive v1 is always selfie-style).
function extractSnapMarker(text: string): {
  cleaned: string;
  imageHint: ProactiveImageHint | null;
} {
  const re = /\[snap:\s*([^\]\n]+?)\s*\]/i;
  const match = text.match(re);
  if (!match) return {cleaned: text, imageHint: null};
  const scene = match[1].trim();
  const cleaned = text
    .replace(/\[snap:\s*[^\]\n]+?\s*\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    cleaned,
    imageHint: scene.length > 0 ? {scene, caption: null} : null,
  };
}

// Same regex split + sanitizer as chat.ts. Kept inline (vs extracted) so
// the proactive flow can be tweaked without coupling to the chat
// prompt's punctuation rules — if the two ever diverge meaningfully,
// that's a feature.
function splitIntoBubbles(text: string): string[] {
  return text
    .split(/\n\s*\n+/)
    .map(sanitizeForChat)
    .filter((s) => s.length > 0);
}

function sanitizeForChat(text: string): string {
  return text
    .replace(/\s+[—–]\s+/g, ", ")
    .replace(/[—–]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, "\"")
    .trim();
}
