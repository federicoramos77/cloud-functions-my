import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {randomUUID} from "node:crypto";
import {FieldValue, getFirestore} from "firebase-admin/firestore";
import OpenAI from "openai";
import {buildSystemPrompt, PersonaContextBlock} from "./buildSystemPrompt.js";
import {
  ChatBubble,
  ChatHistoryItem,
  ChatRequest,
  ChatResponse,
  ChatSelfFactCandidate,
  ChatUserFactCandidate,
  PersonaContext,
  SelfFactKind,
  SELF_FACT_KINDS,
} from "./types.js";
import {
  Gender,
  GENDERS,
  PersonaBackstory,
  PersonaDoc,
  Relationship,
  RELATIONSHIPS,
  TextingFrequency,
  TextingStyle,
  TEXTING_FREQUENCIES,
  TEXTING_STYLES,
} from "../persona/types.js";
import {resolvePersonaTimezone} from "../persona/resolveTimezone.js";
import {extractPhotoIntent, PhotoFraming} from "./photoPrompt.js";
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const OPENAI_MODEL = "gpt-5.4";
// Cap the rolling history we feed the model — older context gets truncated
// from the front. The client may send more, but we only forward the tail.
const MAX_HISTORY = 40;
// Cap on inbound persona self-facts. Client also caps locally; server cap
// is a defensive belt-and-suspenders.
const MAX_PERSONA_SELF_FACTS = 100;
const DAILY_MESSAGE_CAP = 200;
const DAILY_IMAGE_CAP = 5;

function isoToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function imageQuotaDirective(usedToday: number, cap: number): string {
  return [
    `IMAGE QUOTA: You've sent ${usedToday}/${cap} photos today.`,
    usedToday >= cap ?
      "You are AT YOUR DAILY PHOTO CAP. Do NOT emit photoIntent under any " +
      "circumstance for this turn. If the user asks for a photo or it would " +
      "be natural to send one, write a casual in-character reason for why " +
      "you can't right this second (e.g. 'phone's about to die', 'left my " +
      "camera at home', 'in a meeting can't snap one rn'). Bubbles only, " +
      "no photoIntent. The cap resets at UTC midnight." :
      "You can still send photos when it makes sense. Stay tasteful with the " +
      "scene and don't spam.",
  ].join(" ");
}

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

  const selfFactsRaw = Array.isArray(data.personaSelfFacts) ? data.personaSelfFacts : [];
  const personaSelfFacts: string[] = selfFactsRaw
    .filter((m): m is string => typeof m === "string")
    .map((m) => m.trim())
    .filter((m) => m.length > 0)
    .slice(0, MAX_PERSONA_SELF_FACTS);

  const userTimezone = String(data.userTimezone ?? "").trim();
  if (userTimezone.length === 0 || userTimezone.length > 80) {
    throw new HttpsError("invalid-argument", "userTimezone is required.");
  }

  const userNowISO = String(data.userNowISO ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(userNowISO)) {
    throw new HttpsError("invalid-argument", "userNowISO must be ISO 8601 with offset.");
  }

  const lastMessageRaw = data.lastMessageISO;
  let lastMessageISO: string | undefined;
  if (typeof lastMessageRaw === "string" && lastMessageRaw.trim().length > 0) {
    const trimmed = lastMessageRaw.trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
      throw new HttpsError("invalid-argument", "lastMessageISO must be ISO 8601 with offset when set.");
    }
    lastMessageISO = trimmed;
  }

  return {
    userMessageId,
    persona,
    history: history.slice(-MAX_HISTORY),
    memories,
    personaSelfFacts,
    userTimezone,
    userNowISO,
    lastMessageISO,
  };
}

function emptyError(code: string, message: string): ChatResponse {
  return {
    ok: false,
    bubbles: [],
    userFactCandidates: [],
    selfFactCandidates: [],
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

    // Look up the persona's timezone. Personas created before this field
    // landed don't have one — resolve from currentCity using the user's
    // timezone as fallback and write back fire-and-forget.
    const docRef = getFirestore().doc(`users/${uid}/persona/main`);
    const personaSnap = await docRef.get();
    const personaDoc = personaSnap.data() as PersonaDoc | undefined;
    let personaTimezone = personaDoc?.timezone;
    if (!personaTimezone) {
      const currentCity = personaDoc?.backstory?.currentCity ?? "";
      personaTimezone = resolvePersonaTimezone(currentCity, input.userTimezone);
      docRef
        .update({timezone: personaTimezone})
        .catch((err) => {
          logger.warn("chat: failed to backfill persona timezone", {uid, err: String(err)});
        });
    }

    const minutesSinceLastMessage = input.lastMessageISO ?
      Math.max(
        0,
        Math.floor(
          (new Date(input.userNowISO).getTime() - new Date(input.lastMessageISO).getTime()) / 60000
        )
      ) :
      undefined;

    const contextBlock: PersonaContextBlock = {
      personaTimezone,
      userTimezone: input.userTimezone,
      nowISO: input.userNowISO,
      minutesSinceLastMessage,
    };

    const usageRef = getFirestore().doc(`users/${uid}/usage/main`);
    const usageSnap = await usageRef.get();
    const usageData = (usageSnap.data() ?? {}) as {
      dailyMessages?: Record<string, number>;
      dailyImages?: Record<string, number>;
    };
    const today = isoToday();
    const messagesToday = usageData.dailyMessages?.[today] ?? 0;
    const imagesToday = usageData.dailyImages?.[today] ?? 0;

    if (messagesToday >= DAILY_MESSAGE_CAP) {
      logger.warn("chat: daily message cap hit", {uid, messagesToday});
      return emptyError(
        "daily_message_limit",
        "Your friend is taking a break, try again tomorrow."
      );
    }

    const systemPrompt = buildSystemPrompt(
      input.persona,
      input.memories,
      input.personaSelfFacts,
      input.history.length,
      contextBlock,
      imageQuotaDirective(imagesToday, DAILY_IMAGE_CAP)
    );

    logger.info("chat: starting", {
      uid,
      userMessageId: input.userMessageId,
      historyLen: input.history.length,
      personaName: input.persona.displayName,
      memoriesLen: input.memories?.length ?? 0,
      personaSelfFactsLen: input.personaSelfFacts?.length ?? 0,
    });

    // Multimodal-friendly shape. A history entry that carries image bytes
    // (only the latest user turn ever does) goes up as a `content` array so
    // gpt-5.4 can actually look at the photo. Everything else stays as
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

    // Append a hidden instruction telling the model exactly what shape the
    // structured output must take. Bubbles + photo intent + both fact
    // arrays in one call replaces the old pattern of a second extractor
    // round-trip.
    messages.push({role: "system", content: STRUCTURED_OUTPUT_DIRECTIVE});

    let parsed: StructuredChatOutput | null = null;
    let openAIResponseId = "";

    try {
      const result = await getOpenAI().responses.create({
        model: OPENAI_MODEL,
        input: messages,
        stream: false,
        user: uid,
        reasoning: {effort: "low"},
        text: {
          format: {
            type: "json_schema",
            name: "chat_turn",
            schema: CHAT_TURN_SCHEMA,
            strict: true,
          },
        },
      });
      openAIResponseId = result.id;
      const raw = result.output_text ?? "";
      parsed = parseStructuredOutput(raw, uid);
    } catch (err) {
      logger.error("chat: OpenAI call failed", err);
      return emptyError("model_error", "Couldn't generate a reply. Try again.");
    }

    if (!parsed) {
      return emptyError("model_error", "Couldn't parse the reply. Try again.");
    }

    const bubbles: ChatBubble[] = parsed.bubbles
      .map((text) => sanitizeForChat(text))
      .filter((text) => text.length > 0)
      .map((text) => ({id: randomUUID(), text}));

    const {scene: photoScene, framing} = sanitizePhotoScene(parsed.photoScene);

    if (bubbles.length === 0 && !photoScene) {
      return emptyError("empty_reply", "Got an empty reply from the model.");
    }

    const response: ChatResponse = {
      ok: true,
      bubbles,
      userFactCandidates: parsed.userFactCandidates,
      selfFactCandidates: parsed.selfFactCandidates,
      responseId: openAIResponseId || `local-${randomUUID().slice(0, 8)}`,
    };

    if (photoScene) {
      response.photoIntent = {id: randomUUID(), scene: photoScene, framing};
    }

    // Bump per-day message counter + lifetime total, and stamp
    // lastInteractionAt for the cleanup cron. createdAt is set once via
    // a transaction so re-writes don't keep moving it forward.
    try {
      await Promise.all([
        usageRef.set({
          dailyMessages: {[today]: FieldValue.increment(1)},
          userMessagesSent: FieldValue.increment(1),
        }, {merge: true}),
        getFirestore().runTransaction(async (tx) => {
          const userRef = getFirestore().doc(`users/${uid}`);
          const snap = await tx.get(userRef);
          const writes: Record<string, unknown> = {
            lastInteractionAt: FieldValue.serverTimestamp(),
          };
          if (!snap.exists || snap.get("createdAt") === undefined) {
            writes.createdAt = FieldValue.serverTimestamp();
          }
          tx.set(userRef, writes, {merge: true});
        }),
      ]);
    } catch (err) {
      logger.warn("chat: usage update failed", {uid, err: String(err)});
    }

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
      userFactCandidateCount: response.userFactCandidates.length,
      selfFactCandidateCount: response.selfFactCandidates.length,
      hasPhotoIntent: !!response.photoIntent,
    });
    return response;
  }
);

interface StructuredChatOutput {
  bubbles: string[];
  photoScene: string | null;
  userFactCandidates: ChatUserFactCandidate[];
  selfFactCandidates: ChatSelfFactCandidate[];
}

function parseStructuredOutput(raw: string, uid: string): StructuredChatOutput | null {
  if (!raw) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    logger.warn("chat: bad structured JSON", {uid, raw: raw.slice(0, 300), err: String(err)});
    return null;
  }
  if (obj === null || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;

  const bubblesRaw = Array.isArray(o.bubbles) ? o.bubbles : [];
  const bubbles: string[] = [];
  for (const b of bubblesRaw) {
    if (b === null || typeof b !== "object") continue;
    const text = (b as Record<string, unknown>).text;
    if (typeof text === "string") {
      const trimmed = text.trim();
      if (trimmed.length > 0) bubbles.push(trimmed);
    }
  }

  let photoScene: string | null = null;
  const piRaw = o.photoIntent;
  if (piRaw && typeof piRaw === "object") {
    const scene = (piRaw as Record<string, unknown>).scene;
    if (typeof scene === "string" && scene.trim().length > 0) {
      photoScene = scene.trim();
    }
  }

  const userFactCandidates: ChatUserFactCandidate[] = [];
  const ufcRaw = Array.isArray(o.userFactCandidates) ? o.userFactCandidates : [];
  for (const item of ufcRaw) {
    if (item === null || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const text = typeof m.text === "string" ? m.text.trim() : "";
    const importance = typeof m.importance === "number" ? m.importance : NaN;
    if (text.length === 0 || !Number.isFinite(importance)) continue;
    userFactCandidates.push({text, importance: clamp01(importance)});
    if (userFactCandidates.length >= 3) break;
  }

  const selfFactCandidates: ChatSelfFactCandidate[] = [];
  const sfcRaw = Array.isArray(o.selfFactCandidates) ? o.selfFactCandidates : [];
  for (const item of sfcRaw) {
    if (item === null || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const text = typeof m.text === "string" ? m.text.trim() : "";
    const importance = typeof m.importance === "number" ? m.importance : NaN;
    const kindRaw = typeof m.kind === "string" ? m.kind : "";
    if (text.length === 0 || !Number.isFinite(importance)) continue;
    if (!SELF_FACT_KINDS.has(kindRaw as SelfFactKind)) continue;
    selfFactCandidates.push({
      text,
      kind: kindRaw as SelfFactKind,
      importance: clamp01(importance),
    });
    if (selfFactCandidates.length >= 3) break;
  }

  return {bubbles, photoScene, userFactCandidates, selfFactCandidates};
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function sanitizePhotoScene(
  scene: string | null
): {scene: string | null; framing: PhotoFraming} {
  if (!scene) return {scene: null, framing: "selfie"};
  // Defensive: if the model fills both `photoIntent.scene` and inlines a
  // `[photo: ...]` marker in a bubble, we still want to honor the intent.
  // Run the same extractor logic on the scene field in case the model
  // wrapped it with the marker syntax — that also surfaces the explicit
  // framing tag if present.
  const extracted = extractPhotoIntent(scene);
  return {
    scene: extracted.scene ?? scene.trim(),
    framing: extracted.framing,
  };
}

const STRUCTURED_OUTPUT_DIRECTIVE = [
  "STRUCTURED OUTPUT (read carefully):",
  "Your reply MUST be a JSON object with these top-level keys:",
  "  bubbles: array of {text} objects, 1 to 4 entries. Each text is one chat bubble.",
  "    The text inside is what the user sees. Write naturally, like real texting.",
  "    Don't include the word \"bubble\" in the text. Don't number the bubbles.",
  "  photoIntent: object {scene} or null. Set when you'd send a photo with this reply.",
  "    The scene field is a short description (\"at my kitchen counter making coffee, soft morning light\");",
  "    do NOT describe your face/body/age/outfit (those are locked in automatically).",
  "    Set photoIntent to null when no photo.",
  "  userFactCandidates: array of {text, importance} objects, 0 to 3 entries.",
  "    Decide whether the USER said anything worth remembering long-term: durable preferences,",
  "    names of people in their life, ongoing situations. Importance 0.0 to 1.0.",
  "    0.9-1.0 core identity, 0.6-0.8 durable preference, 0.3-0.5 passing interest, 0.0-0.2 trivial.",
  "    Empty array if nothing worth keeping. Facts are about the USER, not about you.",
  "  selfFactCandidates: array of {text, kind, importance} objects, 0 to 3 entries.",
  "    Decide whether YOU just said anything new about yourself that is NOT already in your backstory",
  "    or in the \"Things you've already told this person\" block above. New self-facts go here so",
  "    you stay consistent in future conversations.",
  "    kind is one of: \"identity\" (name slots like mom's name, school name),",
  "    \"anecdote\" (a past event or story), \"preference\" (an opinion or taste),",
  "    \"ongoing\" (a current life thread like training for a marathon).",
  "    Do NOT include facts that contradict your backstory or earlier self-facts. Empty array if nothing new.",
  "    Self-facts are about YOU only.",
].join("\n");

const CHAT_TURN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["bubbles", "photoIntent", "userFactCandidates", "selfFactCandidates"],
  properties: {
    bubbles: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: {type: "string", minLength: 1, maxLength: 1200},
        },
      },
    },
    photoIntent: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["scene"],
          properties: {
            scene: {type: "string", minLength: 4, maxLength: 240},
          },
        },
        {type: "null"},
      ],
    },
    userFactCandidates: {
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
    selfFactCandidates: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "kind", "importance"],
        properties: {
          text: {type: "string", minLength: 1, maxLength: 800},
          kind: {type: "string", enum: ["identity", "anecdote", "preference", "ongoing"]},
          importance: {type: "number", minimum: 0, maximum: 1},
        },
      },
    },
  },
} as const;

// Defensive parse: if any required field is missing or wrong-typed we try to
// upgrade the legacy free-text family shape inline. This handles personas
// created before the structured-family migration so users don't lose their
// persona on deploy.
function parseBackstory(raw: unknown): PersonaBackstory | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const stringFields = ["birthday", "birthplace", "currentCity", "education", "career"] as const;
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

  const family = upgradeFamilyShape(o.family);
  if (!family) return undefined;

  const closeFriends = upgradeCloseFriendsShape(o.closeFriends);
  const currentRelationshipStatus = typeof o.currentRelationshipStatus === "string" ?
    o.currentRelationshipStatus.trim() :
    "";

  return {
    birthday: (o.birthday as string).trim(),
    birthplace: (o.birthplace as string).trim(),
    currentCity: (o.currentCity as string).trim(),
    family,
    education: (o.education as string).trim(),
    career: (o.career as string).trim(),
    closeFriends,
    currentRelationshipStatus,
    formativeMoments,
    quirks,
  };
}

// Accepts either the new structured family shape or the legacy `family: string`
// shape. For legacy strings, we synthesize a placeholder structure that the
// chat prompt still renders, with the original string preserved as `extended`.
// This is a best-effort upgrade — the persona can rewrite their family
// details next time they re-onboard or hit the regenerate flow. Returns null
// only when both shapes are unparseable.
function upgradeFamilyShape(raw: unknown): PersonaBackstory["family"] | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    return {
      mother: {
        name: "Mom",
        alive: true,
        occupation: "(unspecified)",
        relationship: trimmed,
      },
      father: {
        name: "Dad",
        alive: true,
        occupation: "(unspecified)",
        relationship: trimmed,
      },
      siblings: [],
      extended: trimmed,
    };
  }
  if (raw === null || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  const mother = parseParent(f.mother);
  const father = parseParent(f.father);
  if (!mother || !father) return null;
  const extended = typeof f.extended === "string" ? f.extended.trim() : "";
  const siblingsRaw = Array.isArray(f.siblings) ? f.siblings : [];
  const siblings: PersonaBackstory["family"]["siblings"] = [];
  for (const s of siblingsRaw) {
    if (s === null || typeof s !== "object") continue;
    const so = s as Record<string, unknown>;
    const name = typeof so.name === "string" ? so.name.trim() : "";
    const age = typeof so.age === "number" && Number.isInteger(so.age) ? so.age : NaN;
    const relationship = typeof so.relationship === "string" ? so.relationship.trim() : "";
    if (!name || !Number.isFinite(age) || !relationship) continue;
    siblings.push({name, age, relationship});
  }
  return {mother, father, siblings, extended};
}

function parseParent(raw: unknown): PersonaBackstory["family"]["mother"] | null {
  if (raw === null || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const name = typeof p.name === "string" ? p.name.trim() : "";
  const alive = typeof p.alive === "boolean" ? p.alive : true;
  const occupation = typeof p.occupation === "string" ? p.occupation.trim() : "";
  const relationship = typeof p.relationship === "string" ? p.relationship.trim() : "";
  if (!name || !occupation || !relationship) return null;
  return {name, alive, occupation, relationship};
}

function upgradeCloseFriendsShape(raw: unknown): PersonaBackstory["closeFriends"] {
  if (!Array.isArray(raw)) return [];
  const out: PersonaBackstory["closeFriends"] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    const name = typeof f.name === "string" ? f.name.trim() : "";
    const howMet = typeof f.howMet === "string" ? f.howMet.trim() : "";
    if (!name || !howMet) continue;
    out.push({name, howMet});
  }
  return out;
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
