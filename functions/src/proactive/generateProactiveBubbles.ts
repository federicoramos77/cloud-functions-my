import {consentCheckedFetch} from "../privacy/aiConsent.js";
import {randomUUID} from "node:crypto";
import {defineSecret} from "firebase-functions/params";
import OpenAI from "openai";
import {buildProactiveSystemPrompt} from "./buildProactiveSystemPrompt.js";
import {
  ProactiveArchetype,
  ProactiveBubble,
  ProactiveImageHint,
} from "./types.js";
import {PersonaContext} from "../chat/types.js";

export const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const OPENAI_MODEL = "gpt-5.4-mini";

function getOpenAI(uid: string): OpenAI {
  return new OpenAI({
    apiKey: OPENAI_API_KEY.value(),
    fetch: consentCheckedFetch(uid),
  });
}

export interface GenerateProactiveBubblesArgs {
  persona: PersonaContext;
  archetype: ProactiveArchetype;
  // Already resolved by the caller from the lifeClock doc (or null when
  // archetype != "lived-experience"). The helper doesn't touch Firestore.
  livedEvent: {summary: string; tag: string} | null;
  history: Array<{role: "user" | "assistant"; text: string}>;
  memories: string[];
  personaSelfFacts: string[];
  // Forwarded to OpenAI's `user` field for per-end-user abuse tracking.
  uid: string;
}

export interface GenerateProactiveBubblesResult {
  bubbles: ProactiveBubble[];
  // Present when `archetype === "photo-moment"` and the model emitted a
  // `[snap: ...]` line. Server-internal only — the cron consumes it to
  // drive image gen and never persists it on the response doc.
  imageHint: ProactiveImageHint | null;
  // For logging only — useful when traces need to match back to OpenAI's
  // request log.
  openAIResponseId: string;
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
 * event, history) and handles persistence after this returns.
 */
export async function generateProactiveBubbles(
  args: GenerateProactiveBubblesArgs
): Promise<GenerateProactiveBubblesResult> {
  const systemPrompt = buildProactiveSystemPrompt(
    args.persona,
    args.archetype,
    args.livedEvent,
    args.memories,
    args.personaSelfFacts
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
        "Output 1-3 bubbles separated by blank lines. No preamble.",
    },
  ];

  let fullText = "";
  let openAIResponseId = "";
  try {
    const stream = await getOpenAI(args.uid).responses.create({
      model: OPENAI_MODEL,
      input: messages,
      stream: true,
      user: args.uid,
    });
    for await (const event of stream) {
      switch (event.type) {
      case "response.output_text.delta":
        fullText += event.delta;
        break;
      case "response.completed":
        openAIResponseId = event.response.id;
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

  // Strip the `[snap: ...]` marker (if any) before bubble splitting so it
  // never lands inside a user-visible bubble. Only the photo-moment
  // archetype is instructed to emit it; bubbles from other archetypes
  // will never contain one.
  const {cleaned, imageHint} = extractSnapMarker(fullText);

  const bubbleTexts = splitIntoBubbles(cleaned);
  if (bubbleTexts.length === 0) {
    throw new ProactiveGenerationError("Empty model output.");
  }

  const bubbles: ProactiveBubble[] = bubbleTexts.map((text, idx) => ({
    id: randomUUID(),
    text,
    // Pacing baseline: ~1.4s for the first bubble, then per-bubble extra
    // proportional to length (capped). Client may override on display.
    displayDelayMs: 1400 + idx * Math.min(2200, 200 + text.length * 28),
  }));

  return {bubbles, imageHint, openAIResponseId};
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
