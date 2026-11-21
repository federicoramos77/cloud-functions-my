import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {randomUUID} from "node:crypto";
import {FieldValue, Timestamp, getFirestore} from "firebase-admin/firestore";
import OpenAI from "openai";
import {buildSystemPrompt, PersonaContextBlock} from "./buildSystemPrompt.js";
import {gapMarker, tailTimingLine, turnStartISO} from "./historyTiming.js";
import {
  ChatBubble,
  ChatHistoryItem,
  ChatRequest,
  ChatResponse,
  ChatResponseDocBubble,
  ChatSelfFactCandidate,
  ChatUserFactCandidate,
  MAX_HISTORY,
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
import {
  DAILY_IMAGE_CAP,
  DAILY_MESSAGE_CAP,
  isoToday,
  OutfitAnchorMap,
} from "./usage.js";
import {sendChatBubblePush} from "../push/sendChatBubblePush.js";
import {readFcmToken} from "../push/fcmTokenManagement.js";
import {makeReplicateClient} from "../persona/personaImageGen.js";
import {attachChatPhoto} from "./chatPhotoAttach.js";
import {recordChatExchange} from "../proactive/contextHistory.js";
import {claimResponseDoc} from "./claimResponse.js";
import {updateIfExists} from "./updateIfExists.js";
import {CHAT_MODEL, CHAT_REASONING} from "./chatModel.js";
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");
// Cap on inbound persona self-facts. Client also caps locally; server cap
// is a defensive belt-and-suspenders.
const MAX_PERSONA_SELF_FACTS = 100;
// The iOS client deletes the doc once bubbles are persisted to SwiftData;
// the 7-day TTL on `expiresAt` covers users who open the app long after the
// reply landed (or never collect it).
const RESPONSE_DOC_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Presence freshness window: we treat the user as "in foreground" only if
// their iOS app updated the presence doc within this window. Anything
// staler is treated as backgrounded so a force-killed install doesn't
// silently swallow notifications.
const PRESENCE_FRESH_WINDOW_MS = 10_000;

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

type Msg = OpenAI.Responses.EasyInputMessage;

function historyMessage(m: ChatHistoryItem): Msg {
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
}

const ISO_8601_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// The regex alone accepts impossible dates ("2026-13-45T99:99:99Z"), which
// make Intl.DateTimeFormat throw further down.
function isValidISO(value: string): boolean {
  return ISO_8601_WITH_OFFSET.test(value) && !Number.isNaN(Date.parse(value));
}

export function validateChatRequest(raw: unknown): ChatRequest {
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
    if (typeof h.sentAtISO === "string" && isValidISO(h.sentAtISO.trim())) {
      entry.sentAtISO = h.sentAtISO.trim();
    }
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
  if (!isValidISO(userNowISO)) {
    throw new HttpsError("invalid-argument", "userNowISO must be ISO 8601 with offset.");
  }

  const lastMessageRaw = data.lastMessageISO;
  let lastMessageISO: string | undefined;
  if (typeof lastMessageRaw === "string" && lastMessageRaw.trim().length > 0) {
    const trimmed = lastMessageRaw.trim();
    if (!isValidISO(trimmed)) {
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

export const chat = onCall<unknown, Promise<ChatResponse>>(
  {
    region: "us-central1",
    secrets: [OPENAI_API_KEY, REPLICATE_API_TOKEN],
    // Server now paces bubbles end-to-end *and* runs the optional photo
    // follow-up inline (so the bytes land on the response doc and survive
    // client backgrounding). Base case ~5s LLM + up to 4×8s bubble delays
    // + 10-30s photo gen + push round-trips. 600s gives generous headroom.
    timeoutSeconds: 600,
    memory: "512MiB",
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const input = validateChatRequest(request.data);

    // Look up the persona's timezone. Personas created before this field
    // landed don't have one — resolve from currentCity using the user's
    // timezone as fallback and write back fire-and-forget.
    const docRef = getFirestore().doc(`users/${uid}/persona/main`);
    const usageRef = getFirestore().doc(`users/${uid}/usage/main`);
    const [personaSnap, usageSnap] = await Promise.all([
      docRef.get(),
      usageRef.get(),
    ]);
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
      lastMessageISO: input.lastMessageISO,
      turnStartISO: turnStartISO(input.history),
      tailTimingLine: tailTimingLine(input.history, input.userNowISO, input.userTimezone) ?? undefined,
    };

    const usageData = (usageSnap.data() ?? {}) as {
      dailyMessages?: Record<string, number>;
      dailyImages?: Record<string, number>;
    };
    const today = isoToday();
    const messagesToday = usageData.dailyMessages?.[today] ?? 0;
    const imagesToday = usageData.dailyImages?.[today] ?? 0;

    // The doc key is the client-supplied userMessageId. iOS attaches its
    // snapshot listener on this path BEFORE invoking the callable, so each
    // per-bubble update fires the listener in real time instead of all at
    // once when the callable returns. Both sides agree on the key without
    // a kickoff round-trip.
    const responseId = input.userMessageId;
    const responseRef = getFirestore().doc(`users/${uid}/chatResponses/${responseId}`);
    const claim = await claimResponseDoc(
      responseRef,
      input.userMessageId,
      Date.now(),
      RESPONSE_DOC_TTL_MS,
      messagesToday >= DAILY_MESSAGE_CAP
    );
    if (claim.kind === "alreadyClaimed") {
      logger.info("chat: already claimed", {uid, responseId});
      return {ok: true, responseId, alreadyClaimed: true};
    }
    if (claim.kind === "capped") {
      logger.warn("chat: daily message cap hit", {uid, messagesToday});
      // No response doc — the client surfaces the error from the callable.
      return {
        ok: false,
        errorCode: "daily_message_limit",
        errorMessage: "Your friend is taking a break, try again tomorrow.",
      };
    }

    updateIfExists(getFirestore().doc(`users/${uid}/lifeClock/main`), {
      lastUserActivityAt: FieldValue.serverTimestamp(),
      unansweredFiresInRow: 0,
    })
      .catch((err) => logger.warn("chat: lifeClock kickoff stamp failed", {uid, err: String(err)}));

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
      responseId,
      historyLen: input.history.length,
      personaName: input.persona.displayName,
      memoriesLen: input.memories?.length ?? 0,
      personaSelfFactsLen: input.personaSelfFacts?.length ?? 0,
    });

    // Multimodal-friendly shape. A history entry that carries image bytes
    // (only the unanswered tail does) goes up as a `content` array so
    // the chat model can actually look at the photo. Everything else stays as
    // a plain string; a long silence between two items adds a system gap
    // marker. We type as the SDK's `EasyInputMessage` because it allows both
    // `string` and array content and accepts the `assistant` role we use for
    // replayed history items.
    const messages: Msg[] = [
      {role: "system", content: systemPrompt},
      ...input.history.flatMap((m, i): Msg[] => {
        const previous = input.history[i - 1];
        const marker = previous?.sentAtISO && m.sentAtISO ?
          gapMarker(previous.sentAtISO, m.sentAtISO, input.userTimezone) :
          null;
        return marker ? [{role: "system", content: marker}, historyMessage(m)] : [historyMessage(m)];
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
        model: CHAT_MODEL,
        input: messages,
        stream: false,
        user: uid,
        reasoning: CHAT_REASONING,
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
      await markResponseError(
        responseRef,
        "model_error",
        "Couldn't generate a reply. Try again."
      );
      return {ok: true, responseId};
    }

    if (!parsed) {
      await markResponseError(
        responseRef,
        "model_error",
        "Couldn't parse the reply. Try again."
      );
      return {ok: true, responseId};
    }

    const bubbles: ChatBubble[] = parsed.bubbles
      .map((text) => sanitizeForChat(text))
      .filter((text) => text.length > 0)
      .map((text) => ({id: randomUUID(), text}));

    const {scene: photoScene, framing} = sanitizePhotoScene(parsed.photoScene);

    if (bubbles.length === 0 && !photoScene) {
      await markResponseError(
        responseRef,
        "empty_reply",
        "Got an empty reply from the model."
      );
      return {ok: true, responseId};
    }

    // Switch to delivery: the listener can render bubbles as they're
    // appended without misinterpreting an empty array as "still thinking".
    await responseRef.update({
      status: "delivering",
      updatedAt: FieldValue.serverTimestamp(),
    });

    // Keep the local mirror so each Firestore write replaces `bubbles`
    // wholesale — `arrayUnion` of structurally-identical objects can dedup
    // surprisingly, and a partial array is what the listener's diff
    // expects anyway.
    const deliveredBubbles: ChatResponseDocBubble[] = [];
    const personaName = personaDoc?.displayName ?? input.persona.displayName;
    // Fetched once per turn — the token doesn't change mid-delivery, so a
    // per-bubble re-read would just burn Firestore reads.
    const fcmToken = await readFcmToken(uid);

    for (let i = 0; i < bubbles.length; i++) {
      const bubble = bubbles[i];
      const delayMs = typingDelayMs(bubble.text.length);
      await sleep(delayMs);

      const docBubble: ChatResponseDocBubble = {
        id: bubble.id,
        text: bubble.text,
        sequence: i,
        deliveredAtMs: Date.now(),
      };
      deliveredBubbles.push(docBubble);
      // The last bubble's bubbles[] write is folded into the final
      // status:"done" update below — saves one Firestore round-trip per
      // turn at the cost of having the listener see the last bubble and
      // the done state in the same snapshot (which is fine; the iOS
      // listener emits bubbles before honoring done).
      const isLastBubble = i === bubbles.length - 1;
      if (!isLastBubble) {
        await responseRef.update({
          bubbles: deliveredBubbles,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      // Send a push only when the user is *not* foreground. Foreground
      // bubbles render directly from the listener; doubling them up with a
      // banner would feel wrong.
      if (fcmToken) {
        const presenceFresh = await isPresenceForeground(uid);
        if (!presenceFresh) {
          await sendChatBubblePush(uid, fcmToken, {
            responseId,
            bubbleId: bubble.id,
            title: personaName,
            text: bubble.text,
          });
        }
      }
    }

    // Daily image cap is enforced in the system prompt directive, but a
    // model that ignores it would otherwise burn a generation we can't ship.
    // Backstop here: drop the photoIntent silently if we're over the cap.
    const willGenerateImage = !!photoScene && imagesToday < DAILY_IMAGE_CAP;

    // Final write — bubbles + facts + optional photo intent + done. The
    // client observes `done`, persists bubbles to SwiftData. When
    // photoIntent is set, the doc carries `image: null` so the iOS
    // listener knows to keep waiting for the follow-up `.update()` that
    // writes `image: {...}` (or `imageFailed: true`).
    const finalUpdate: Record<string, unknown> = {
      status: "done",
      bubbles: deliveredBubbles,
      userFactCandidates: parsed.userFactCandidates,
      selfFactCandidates: parsed.selfFactCandidates,
      updatedAt: FieldValue.serverTimestamp(),
    };
    let photoIntentId: string | null = null;
    if (willGenerateImage && photoScene) {
      photoIntentId = randomUUID();
      finalUpdate.photoIntent = {
        id: photoIntentId,
        scene: photoScene,
        framing,
      };
      finalUpdate.image = null;
    }
    await responseRef.update(finalUpdate);

    // Photo bubbles don't go through the per-bubble loop above, so they'd
    // arrive silently when the user is backgrounded — no push, just the photo
    // showing up the next time they open the app. Send a dedicated push so
    // the image gets the same notification treatment as a text bubble.
    if (photoIntentId && fcmToken) {
      const presenceFresh = await isPresenceForeground(uid);
      if (!presenceFresh) {
        await sendChatBubblePush(uid, fcmToken, {
          responseId,
          bubbleId: photoIntentId,
          title: personaName,
          text: framing === "pov" ? "📷 Photo" : "📷 Selfie",
        });
      }
    }

    // Photo generation runs server-side, inline. Bytes are written to
    // `chatResponses/{responseId}.image` so iOS picks them up via the
    // existing snapshot listener even when the app is backgrounded — the
    // legacy HTTPS-callable path lost the bytes if the client connection
    // dropped mid-call. Awaited so the function instance lives until the
    // write commits; Cloud Functions v2 doesn't guarantee execution after
    // the response is sent, so fire-and-forget would be unsafe here.
    if (willGenerateImage && photoIntentId && photoScene && personaDoc) {
      const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());
      const usageImagePayload = (usageSnap.data() ?? {}) as {
        outfitAnchors?: OutfitAnchorMap;
      };
      await attachChatPhoto({
        uid,
        responseRef,
        usageRef,
        usageData: usageImagePayload,
        personaDoc,
        persona: input.persona,
        intentId: photoIntentId,
        scene: photoScene,
        framing,
        openai: getOpenAI(),
        replicate,
      });
    }

    // Bump per-day message counter + lifetime total, stamp lastInteractionAt
    // for the cleanup cron, and reset the proactive scheduler's quiet-row
    // counter. createdAt is set once via a transaction so re-writes don't
    // keep moving it forward. Each promise self-reports failures so a single
    // bad write doesn't suppress the others.
    await Promise.all([
      usageRef.set({
        dailyMessages: {[today]: FieldValue.increment(1)},
        userMessagesSent: FieldValue.increment(1),
      }, {merge: true})
        .catch((err) => logger.warn("chat: usage update failed", {uid, err: String(err)})),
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
      })
        .catch((err) => logger.warn("chat: user touch failed", {uid, err: String(err)})),
      getFirestore()
        .doc(`users/${uid}/lifeClock/main`)
        .set({
          lastUserActivityAt: FieldValue.serverTimestamp(),
          unansweredFiresInRow: 0,
        }, {merge: true})
        .catch((err) => logger.warn("chat: lifeClock update failed", {uid, err: String(err)})),
      // The stored snapshot only refreshes when the app backgrounds; without
      // this, the next proactive ping is written blind to this whole exchange.
      recordChatExchange(uid, input.history, deliveredBubbles.map((bubble) => bubble.text))
        .catch((err) => logger.warn("chat: context history update failed", {uid, err: String(err)})),
    ]);

    logger.info("chat: complete", {
      uid,
      openAIResponseId,
      responseId,
      bubbleCount: bubbles.length,
      userFactCandidateCount: parsed.userFactCandidates.length,
      selfFactCandidateCount: parsed.selfFactCandidates.length,
      hasPhotoIntent: !!photoScene,
    });

    return {ok: true, responseId};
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

// Per-bubble pacing. Mirrors the algorithm the iOS client used to apply
// locally (`ChatPlayback.typingDelay`): linear in bubble length plus
// jitter, clamped so a one-word bubble still buys ~1.6s of typing
// indicator and a paragraph never blocks a turn for more than 8s.
function typingDelayMs(charCount: number): number {
  const base = 1.2;
  const perChar = 0.10;
  const minSec = 1.6;
  const maxSec = 8.0;
  const jitterMin = 0.9;
  const jitterMax = 1.25;
  const jitter = jitterMin + Math.random() * (jitterMax - jitterMin);
  const raw = (base + charCount * perChar) * jitter;
  const clamped = Math.max(minSec, Math.min(maxSec, raw));
  return clamped * 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Treat the user as foreground only when the iOS app's most recent
// presence write is recent. A force-killed install with a stale `true`
// flag would otherwise silently swallow notifications.
async function isPresenceForeground(uid: string): Promise<boolean> {
  try {
    const snap = await getFirestore()
      .doc(`users/${uid}/presence/main`)
      .get();
    const data = snap.data();
    if (!data) return false;
    if (data.inForeground !== true) return false;
    const updatedAt = data.updatedAt;
    const updatedAtMs =
      updatedAt && typeof updatedAt.toMillis === "function" ?
        (updatedAt as Timestamp).toMillis() :
        0;
    return Date.now() - updatedAtMs <= PRESENCE_FRESH_WINDOW_MS;
  } catch (err) {
    logger.warn("chat: presence read failed; treating as background", {
      uid,
      err: String(err),
    });
    return false;
  }
}

async function markResponseError(
  responseRef: FirebaseFirestore.DocumentReference,
  errorCode: string,
  errorMessage: string
): Promise<void> {
  await updateIfExists(responseRef, {
    status: "error",
    errorCode,
    errorMessage,
    updatedAt: FieldValue.serverTimestamp(),
  })
    .catch((err) => {
      logger.warn("chat: failed to write error to response doc", {
        err: String(err),
      });
    });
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
  "    DEDUP: before emitting, check the \"What you remember about this user\" block above.",
  "    If the new fact restates something already there, even with different wording",
  "    (e.g. \"likes Men I Trust\" vs an existing \"is interested in Men I Trust\"),",
  "    DO NOT emit it. Only emit genuinely new information.",
  "  selfFactCandidates: array of {text, kind, importance} objects, 0 to 3 entries.",
  "    Decide whether YOU just said anything new about yourself that is NOT already in your backstory",
  "    or in the \"Things you've already told this person\" block above. New self-facts go here so",
  "    you stay consistent in future conversations.",
  "    kind is one of: \"identity\" (name slots like mom's name, school name),",
  "    \"anecdote\" (a past event or story), \"preference\" (an opinion or taste),",
  "    \"ongoing\" (a current life thread like training for a marathon).",
  "    Do NOT include facts that contradict your backstory or earlier self-facts. Empty array if nothing new.",
  "    DEDUP: before emitting, scan your backstory and the \"Things you've already told this person\"",
  "    block. If the new self-fact restates something already there, even with different wording,",
  "    DO NOT emit it. Only emit genuinely new information.",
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
