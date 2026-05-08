import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {randomUUID} from "node:crypto";
import {FieldValue, getFirestore} from "firebase-admin/firestore";
import OpenAI from "openai";
import {buildSystemPrompt} from "./buildSystemPrompt.js";
import {
  ChatBubble,
  ChatHistoryItem,
  ChatMemoryCandidate,
  ChatRequest,
  ChatResponse,
  PersonaContext,
} from "./types.js";
import {
  Gender,
  GENDERS,
  PersonaBackstory,
  Relationship,
  RELATIONSHIPS,
  TextingFrequency,
  TextingStyle,
  TEXTING_FREQUENCIES,
  TEXTING_STYLES,
} from "../persona/types.js";
import {extractPhotoIntent} from "./photoPrompt.js";
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const OPENAI_MODEL = "gpt-5.4";
// Cap the rolling history we feed the model — older context gets truncated
// from the front. The client may send more, but we only forward the tail.
const MAX_HISTORY = 40;

let openAIClient: OpenAI | undefined;
function getOpenAI(): OpenAI {
  if (!openAIClient) {
    openAIClient = new OpenAI({apiKey: OPENAI_API_KEY.value()});
  }
  return openAIClient;
}

function validate(raw: unknown): ChatRequest {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Chat input must be an object.");
  }
  const data = raw as Record<string, unknown>;

  const userMessageId = String(data.userMessageId ?? "").trim();
  if (!userMessageId) {
    throw new HttpsError("invalid-argument", "userMessageId is required.");
  }

  const personaRaw = data.persona;
  if (personaRaw === null || typeof personaRaw !== "object") {
    throw new HttpsError("invalid-argument", "persona is required.");
  }
  const p = personaRaw as Record<string, unknown>;

  const displayName = String(p.displayName ?? "").trim();
  if (!displayName) {
    throw new HttpsError("invalid-argument", "persona.displayName is required.");
  }
  if (!RELATIONSHIPS.has(p.relationship as Relationship)) {
    throw new HttpsError("invalid-argument", "persona.relationship is invalid.");
  }
  if (!GENDERS.has(p.gender as Gender)) {
    throw new HttpsError("invalid-argument", "persona.gender is invalid.");
  }
  if (!TEXTING_STYLES.has(p.textingStyle as TextingStyle)) {
    throw new HttpsError("invalid-argument", "persona.textingStyle is invalid.");
  }
  if (!TEXTING_FREQUENCIES.has(p.textingFrequency as TextingFrequency)) {
    throw new HttpsError("invalid-argument", "persona.textingFrequency is invalid.");
  }

  const traits = Array.isArray(p.personalityTraits) ? p.personalityTraits.map(String) : [];
  const interests = Array.isArray(p.interests) ? p.interests.map(String) : [];
  const age = typeof p.age === "number" && Number.isInteger(p.age) ? p.age : undefined;
  const backstory = parseBackstory(p.backstory);

  const persona: PersonaContext = {
    displayName,
    relationship: p.relationship as Relationship,
    age,
    gender: p.gender as Gender,
    personalityTraits: traits,
    interests,
    textingStyle: p.textingStyle as TextingStyle,
    textingFrequency: p.textingFrequency as TextingFrequency,
    backstory,
  };

  const historyRaw = Array.isArray(data.history) ? data.history : [];
  const history: ChatHistoryItem[] = [];
  for (const item of historyRaw) {
    if (item === null || typeof item !== "object") continue;
    const h = item as Record<string, unknown>;
    if ((h.role !== "user" && h.role !== "assistant") || typeof h.text !== "string") continue;
    const entry: ChatHistoryItem = {role: h.role, text: h.text};
    if (h.role === "user" &&
        typeof h.imageBase64 === "string" &&
        typeof h.imageMimeType === "string" &&
        h.imageMimeType.startsWith("image/")) {
      // ~10MB raw equivalent. The client downscales to 1024px JPEG q0.7
      // (~150-300KB) so anything close to this cap is malformed input.
      if (h.imageBase64.length > 16_000_000) {
        throw new HttpsError("invalid-argument", "Image too large.");
      }
      entry.imageBase64 = h.imageBase64;
      entry.imageMimeType = h.imageMimeType;
    }
    history.push(entry);
  }

  if (history.length === 0 || history[history.length - 1].role !== "user") {
    throw new HttpsError("invalid-argument", "history must end with a user message.");
  }

  const memoriesRaw = Array.isArray(data.memories) ? data.memories : [];
  const memories: string[] = memoriesRaw
    .filter((m): m is string => typeof m === "string")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  return {
    userMessageId,
    persona,
    history: history.slice(-MAX_HISTORY),
    memories,
  };
}

function emptyError(code: string, message: string): ChatResponse {
  return {
    ok: false,
    bubbles: [],
    memoryCandidates: [],
    responseId: "",
    errorCode: code,
    errorMessage: message,
  };
}

export const chat = onCall<unknown, Promise<ChatResponse>>(
  {
    region: "us-central1",
    secrets: [OPENAI_API_KEY],
    timeoutSeconds: 120,
    memory: "512MiB",
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const input = validate(request.data);
    const systemPrompt = buildSystemPrompt(input.persona, input.memories);

    logger.info("chat: starting", {
      uid,
      userMessageId: input.userMessageId,
      historyLen: input.history.length,
      personaName: input.persona.displayName,
      memoriesLen: input.memories?.length ?? 0,
    });

    // Multimodal-friendly shape. A history entry that carries image bytes
    // (only the latest user turn ever does) goes up as a `content` array so
    // gpt-5.4-mini can actually look at the photo. Everything else stays as
    // a plain string for minimal payload. We type as the SDK's
    // `EasyInputMessage` because it allows both `string` and array content
    // and accepts the `assistant` role we use for replayed history items.
    type Msg = OpenAI.Responses.EasyInputMessage;
    const messages: Msg[] = [
      {role: "system", content: systemPrompt},
      ...input.history.map((m): Msg => {
        if (m.imageBase64 && m.imageMimeType) {
          return {
            role: m.role,
            content: [
              {type: "input_text", text: m.text || ""},
              {
                type: "input_image",
                image_url: `data:${m.imageMimeType};base64,${m.imageBase64}`,
                detail: "auto",
              },
            ],
          };
        }
        return {role: m.role, content: m.text};
      }),
    ];

    let fullText = "";
    let openAIResponseId = "";

    try {
      const result = await getOpenAI().responses.create({
        model: OPENAI_MODEL,
        input: messages,
        stream: false,
        user: uid,
        reasoning: {effort: "low"},
      });
      fullText = result.output_text ?? "";
      openAIResponseId = result.id;
    } catch (err) {
      logger.error("chat: OpenAI call failed", err);
      return emptyError("model_error", "Couldn't generate a reply. Try again.");
    }

    const {cleaned: textForBubbles, scene: photoScene} =
      extractPhotoIntent(fullText);
    const bubbles: ChatBubble[] = splitIntoBubbles(textForBubbles).map((text) => ({
      id: randomUUID(),
      text,
    }));
    if (bubbles.length === 0 && !photoScene) {
      return emptyError("empty_reply", "Got an empty reply from the model.");
    }

    const response: ChatResponse = {
      ok: true,
      bubbles,
      memoryCandidates: [],
      responseId: openAIResponseId || `local-${randomUUID().slice(0, 8)}`,
    };

    if (photoScene) {
      response.photoIntent = {id: randomUUID(), scene: photoScene};
    }

    // Memory extraction runs synchronously but never throws — failure just
    // returns an empty list. Bundling it in the same response saves a round
    // trip; the client handles the empty case.
    const lastUserMessage = input.history[input.history.length - 1].text;
    response.memoryCandidates = await extractMemoryCandidates({
      userMessage: lastUserMessage,
      assistantReply: bubbles.map((b) => b.text).join("\n"),
      existingMemories: input.memories ?? [],
      personaName: input.persona.displayName,
      uid,
    });

    // Signal the proactive scheduler that the user is engaged right now —
    // resets `unansweredFiresInRow` so the persona doesn't keep escalating
    // restraint, and stamps `lastUserActivityAt` for any future heuristics.
    // Best-effort: a Firestore failure here must never break a chat turn.
    try {
      await getFirestore()
        .doc(`users/${uid}/lifeClock/main`)
        .set(
          {
            lastUserActivityAt: FieldValue.serverTimestamp(),
            unansweredFiresInRow: 0,
          },
          {merge: true}
        );
    } catch (err) {
      logger.warn("chat: lifeClock update failed", {uid, err: String(err)});
    }

    logger.info("chat: complete", {
      uid,
      openAIResponseId,
      bubbleCount: bubbles.length,
      memoryCandidateCount: response.memoryCandidates.length,
      hasPhotoIntent: !!response.photoIntent,
    });
    return response;
  }
);

/**
 * Lightweight second OpenAI call to extract 0–3 standalone facts about the
 * user from the just-completed turn. Importance is a 0.0–1.0 score the
 * client uses for its cap-50 eviction policy. Returns an empty array on any
 * error — extraction is best-effort and must never break a chat turn.
 *
 * `existingMemories` is passed so the model can avoid suggesting facts the
 * client already has (the client also dedups, but suppressing here saves a
 * pointless round-trip and prevents a wasted "memory saved" flicker).
 */
async function extractMemoryCandidates(params: {
  userMessage: string;
  assistantReply: string;
  existingMemories: string[];
  personaName: string;
  uid: string;
}): Promise<ChatMemoryCandidate[]> {
  const {userMessage, assistantReply, existingMemories, personaName, uid} = params;

  const existingBlock = existingMemories.length === 0 ?
    "(none yet)" :
    existingMemories.map((m) => `- ${m}`).join("\n");

  const extractorPrompt = [
    `You extract long-term memory facts about the USER from a single chat turn. The user is texting with ${personaName}, a person they know.`,
    "Output ONLY a JSON object with a `memories` array.",
    "",
    "Each entry: {\"text\": string, \"importance\": number}",
    `  - text: short declarative sentence about the user, written from ${personaName}'s point of view. e.g. "Has a dog named Maple, age 5".`,
    "  - importance: 0.0 to 1.0",
    "",
    "Importance rubric:",
    "  0.9 to 1.0 — core identity (name, family, where they live, big life context)",
    "  0.6 to 0.8 — durable preference, ongoing project, relationship, job",
    "  0.3 to 0.5 — passing interest or recent activity",
    "  0.0 to 0.2 — trivial; probably won't matter next week",
    "",
    "Rules:",
    "- Output 0 to 3 entries. Empty array if nothing is worth remembering.",
    `- Facts MUST be about the user, never about ${personaName}.`,
    `- When you must refer to the chat partner in the fact, use the name "${personaName}".`,
    "- NEVER use \"the assistant\", \"assistant\", \"AI\", \"the bot\", \"the model\", or any generic role label.",
    `  ${personaName} is a real person to this user.`,
    "- Do NOT invent facts. Only extract what the user explicitly stated.",
    "- Do NOT repeat facts that already appear in the existing memories list.",
    "- Prefer concise, self-contained sentences a stranger could understand.",
    "- Never include sensitive info the user didn't share willingly.",
    "",
    "Existing memories (do not repeat):",
    existingBlock,
    "",
    "User said:",
    userMessage,
    "",
    `${personaName} replied:`,
    assistantReply,
  ].join("\n");

  try {
    const result = await getOpenAI().responses.create({
      model: OPENAI_MODEL,
      input: [
        {role: "system", content: "You are a precise JSON-only memory extractor."},
        {role: "user", content: extractorPrompt},
      ],
      stream: false,
      user: uid,
      reasoning: {effort: "low"},
      text: {
        format: {
          type: "json_schema",
          name: "memory_extraction",
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["memories"],
            properties: {
              memories: {
                type: "array",
                maxItems: 3,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["text", "importance"],
                  properties: {
                    text: {type: "string", minLength: 1, maxLength: 200},
                    importance: {type: "number", minimum: 0, maximum: 1},
                  },
                },
              },
            },
          },
          strict: true,
        },
      },
    });

    const raw = result.output_text;
    if (!raw) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger.warn("memory extraction: bad JSON", {uid, raw: raw.slice(0, 200)});
      return [];
    }

    if (parsed === null || typeof parsed !== "object") return [];
    const obj = parsed as {memories?: unknown};
    if (!Array.isArray(obj.memories)) return [];

    const out: ChatMemoryCandidate[] = [];
    for (const item of obj.memories) {
      if (item === null || typeof item !== "object") continue;
      const m = item as Record<string, unknown>;
      const text = typeof m.text === "string" ? m.text.trim() : "";
      const importance = typeof m.importance === "number" ? m.importance : NaN;
      if (text.length === 0 || !Number.isFinite(importance)) continue;
      const clamped = Math.max(0, Math.min(1, importance));
      out.push({text, importance: clamped});
      if (out.length >= 3) break;
    }
    return out;
  } catch (err) {
    logger.warn("memory extraction failed", {uid, err: String(err)});
    return [];
  }
}

// Defensive parse: if any required field is missing or wrong-typed we drop
// the whole backstory so a half-populated object can't leak into the prompt.
// Anything malformed at this layer is upstream's bug, not the model's.
function parseBackstory(raw: unknown): PersonaBackstory | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const stringFields = ["birthday", "birthplace", "currentCity", "family", "education", "career"] as const;
  for (const f of stringFields) {
    if (typeof o[f] !== "string" || (o[f] as string).trim().length === 0) return undefined;
  }
  if (!Array.isArray(o.formativeMoments) || !Array.isArray(o.quirks)) return undefined;
  const formativeMoments = o.formativeMoments
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim());
  const quirks = o.quirks
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim());
  if (formativeMoments.length === 0 || quirks.length === 0) return undefined;
  return {
    birthday: (o.birthday as string).trim(),
    birthplace: (o.birthplace as string).trim(),
    currentCity: (o.currentCity as string).trim(),
    family: (o.family as string).trim(),
    education: (o.education as string).trim(),
    career: (o.career as string).trim(),
    formativeMoments,
    quirks,
  };
}

// Splits the model's reply into one or more bubbles. The system prompt asks
// the model to use blank lines between messages when it wants to send
// multiple bubbles. Any single-newline content stays in the same bubble.
function splitIntoBubbles(text: string): string[] {
  return text
    .split(/\n\s*\n+/)
    .map(sanitizeForChat)
    .filter((s) => s.length > 0);
}

// Strips the typographic marks that betray AI authorship in casual texting,
// plus codepoints that reach iOS as a missing-glyph "[?]" box. The system
// prompt forbids these too; this is the backstop because models don't
// reliably honor "never" rules.
//
// Strip ranges (in order):
// - Unpaired UTF-16 surrogates from a delta split mid-emoji.
// - Object/replacement chars: U+FFFC, U+FFFD.
// - BMP Private Use Area: U+E000–U+F8FF — font-private, iOS shows .notdef
//   for any code point here. THIS is the range that has been showing as
//   "[?]" boxes in chat (the original sanitizer's comment claimed this
//   was stripped but the regex actually missed it).
// - Tag characters: U+E0020–U+E007F. Used in regional-indicator flag
//   composition; orphaned tags render as boxes.
// - Variation selectors (text presentation): U+FE00–U+FE0E. These force a
//   monochrome text glyph on a base char that often has no text form on
//   iOS, producing a box. U+FE0F (emoji presentation) is kept because
//   stripping it would break legitimate emoji rendering.
// - Supplementary Private Use Areas: planes 15 + 16 (U+F0000–U+10FFFD).
function sanitizeForChat(text: string): string {
  return text
    // Unpaired UTF-16 surrogates (delta split mid-emoji).
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(^|[^\uD800-\uDBFF])([\uDC00-\uDFFF])/g, "$1")
    // Object/replacement chars: U+FFFC, U+FFFD.
    .replace(/[\u{FFFC}\u{FFFD}]/gu, "")
    // BMP Private Use Area: U+E000-U+F8FF. iOS shows .notdef ("[?]") for
    // any codepoint here. Standalone-emitted by some models.
    .replace(/[\u{E000}-\u{F8FF}]/gu, "")
    // Tag characters: U+E0020-U+E007F. Used in regional flag composition;
    // orphaned tags render as boxes.
    .replace(/[\u{E0020}-\u{E007F}]/gu, "")
    // Variation selectors (text presentation, U+FE00-U+FE0E). Force a
    // monochrome text glyph on a base char that often has no text form on
    // iOS, producing a box. U+FE0F (emoji presentation) is kept because
    // legitimate emoji rendering needs it.
    .replace(/[\u{FE00}-\u{FE0E}]/gu, "")
    // Emoji modifiers (skin tones U+1F3FB-U+1F3FF, hair-colour components
    // U+1F9B0-U+1F9B3). These are valid only as part of a known ZWJ
    // sequence; standalone or wrong-base they render as a box. The system
    // prompt forbids them, this is the backstop.
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/[\u{1F9B0}-\u{1F9B3}]/gu, "")
    // Regional indicator symbols (U+1F1E6-U+1F1FF). These pair to form
    // flags; many country flags (Taiwan, Israel) don't render on iOS, and
    // an unpaired indicator never renders.
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "")
    // Supplementary Private Use Areas: planes 15+16 (U+F0000-U+10FFFD).
    .replace(/[\u{F0000}-\u{10FFFD}]/gu, "")
    .normalize("NFC")
    // Em/en-dashes betray AI authorship in casual texting; rewrite or
    // strip.
    .replace(/\s+[\u{2014}\u{2013}]\s+/gu, ", ")
    .replace(/[\u{2014}\u{2013}]/gu, "-")
    // Curly typographic quotes -> straight ASCII.
    .replace(/[\u{2018}\u{2019}]/gu, "'")
    .replace(/[\u{201C}\u{201D}]/gu, "\"")
    .trim();
}

