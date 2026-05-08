import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {randomUUID} from "node:crypto";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import OpenAI from "openai";
import {buildProactiveSystemPrompt} from "./buildProactiveSystemPrompt.js";
import {
  LivedEvent,
  PROACTIVE_ARCHETYPES,
  ProactiveArchetype,
  ProactiveBubble,
  ProactiveImageHint,
  ProactiveMessageRequest,
  ProactiveMessageResponse,
  ProactivePingDoc,
} from "./types.js";
import {PersonaContext} from "../chat/types.js";
import {
  GENDERS,
  Gender,
  RELATIONSHIPS,
  Relationship,
  TEXTING_FREQUENCIES,
  TEXTING_STYLES,
  TextingFrequency,
  TextingStyle,
} from "../persona/types.js";

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const OPENAI_MODEL = "gpt-5.4-mini";
const MAX_HISTORY = 40;

let openAIClient: OpenAI | undefined;
function getOpenAI(): OpenAI {
  if (!openAIClient) {
    openAIClient = new OpenAI({apiKey: OPENAI_API_KEY.value()});
  }
  return openAIClient;
}

function validate(raw: unknown): ProactiveMessageRequest {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Request must be an object.");
  }
  const data = raw as Record<string, unknown>;

  const pingId = String(data.pingId ?? "").trim();
  if (!pingId) {
    throw new HttpsError("invalid-argument", "pingId is required.");
  }

  const ctxRaw = data.context;
  if (ctxRaw === null || typeof ctxRaw !== "object") {
    throw new HttpsError("invalid-argument", "context is required.");
  }
  const ctx = ctxRaw as Record<string, unknown>;

  const personaRaw = ctx.persona;
  if (personaRaw === null || typeof personaRaw !== "object") {
    throw new HttpsError("invalid-argument", "context.persona is required.");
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

  const persona: PersonaContext = {
    displayName,
    relationship: p.relationship as Relationship,
    age: typeof p.age === "number" && Number.isInteger(p.age) ? p.age : undefined,
    gender: p.gender as Gender,
    personalityTraits: Array.isArray(p.personalityTraits) ?
      p.personalityTraits.map(String) : [],
    interests: Array.isArray(p.interests) ? p.interests.map(String) : [],
    textingStyle: p.textingStyle as TextingStyle,
    textingFrequency: p.textingFrequency as TextingFrequency,
  };

  const historyRaw = Array.isArray(ctx.history) ? ctx.history : [];
  const history: Array<{role: "user" | "assistant"; text: string}> = [];
  for (const item of historyRaw) {
    if (item === null || typeof item !== "object") continue;
    const h = item as Record<string, unknown>;
    if ((h.role !== "user" && h.role !== "assistant") || typeof h.text !== "string") continue;
    history.push({role: h.role, text: h.text});
  }

  const memoriesRaw = Array.isArray(ctx.memories) ? ctx.memories : [];
  const memories: string[] = memoriesRaw
    .filter((m): m is string => typeof m === "string")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  const personaSelfFactsRaw = Array.isArray(ctx.personaSelfFacts) ? ctx.personaSelfFacts : [];
  const personaSelfFacts: string[] = personaSelfFactsRaw
    .filter((m): m is string => typeof m === "string")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  const localNowRaw = ctx.localNow;
  if (localNowRaw === null || typeof localNowRaw !== "object") {
    throw new HttpsError("invalid-argument", "context.localNow is required.");
  }
  const ln = localNowRaw as Record<string, unknown>;
  const iso = String(ln.iso ?? "").trim();
  const hour = typeof ln.hour === "number" ? ln.hour : NaN;
  if (!iso || !Number.isFinite(hour) || hour < 0 || hour > 23) {
    throw new HttpsError("invalid-argument", "localNow.iso and localNow.hour are required.");
  }

  return {
    pingId,
    context: {
      persona,
      history: history.slice(-MAX_HISTORY),
      memories,
      personaSelfFacts,
      localNow: {iso, hour},
    },
  };
}

interface ClaimResult {
  archetype: ProactiveArchetype;
  livedEventId: string | null;
}

export const proactiveMessage = onCall(
  {
    region: "us-central1",
    secrets: [OPENAI_API_KEY],
    timeoutSeconds: 60,
    memory: "512MiB",
  },
  async (request): Promise<ProactiveMessageResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const input = validate(request.data);
    const db = getFirestore();
    const pingRef = db.doc(`users/${uid}/proactivePings/${input.pingId}`);

    // Atomic claim: only one device wakeup can succeed per ping. Returns
    // null when the ping has already been claimed/delivered/expired or
    // doesn't exist (Firestore TTL may have already swept it).
    let claimed: ClaimResult | null;
    try {
      claimed = await db.runTransaction(async (tx): Promise<ClaimResult | null> => {
        const snap = await tx.get(pingRef);
        if (!snap.exists) return null;
        const data = snap.data() as ProactivePingDoc | undefined;
        if (!data) return null;
        if (data.status !== "queued") return null;
        const expiresAtMs = data.expiresAt?.toMillis?.() ?? 0;
        if (expiresAtMs && expiresAtMs < Date.now()) {
          tx.update(pingRef, {status: "expired"});
          return null;
        }
        if (!PROACTIVE_ARCHETYPES.has(data.archetype as ProactiveArchetype)) {
          tx.update(pingRef, {status: "expired"});
          return null;
        }
        tx.update(pingRef, {
          status: "claimed",
          claimedAt: FieldValue.serverTimestamp(),
        });
        return {
          archetype: data.archetype as ProactiveArchetype,
          livedEventId: data.livedEventId ?? null,
        };
      });
    } catch (err) {
      logger.error("proactiveMessage: claim transaction failed", err);
      throw new HttpsError("internal", "Couldn't claim ping.");
    }

    if (!claimed) {
      logger.info("proactiveMessage: alreadyClaimed", {uid, pingId: input.pingId});
      return {
        bubbles: [],
        imageHint: null,
        archetype: null,
        alreadyClaimed: true,
      };
    }

    // Resolve livedEvent if any. Phase 1 always has livedEventId === null
    // (the tick worker doesn't pre-select). Phase 4 wires this up.
    const livedEventId = claimed.livedEventId;
    let livedEvent: {summary: string; tag: string} | null = null;
    if (livedEventId) {
      try {
        const lcSnap = await db.doc(`users/${uid}/lifeClock/main`).get();
        const lc = lcSnap.data() as {livedEvents?: LivedEvent[]} | undefined;
        const ev = lc?.livedEvents?.find((e) => e.id === livedEventId);
        if (ev) livedEvent = {summary: ev.summary, tag: ev.tag};
      } catch (err) {
        logger.warn("proactiveMessage: lifeClock read failed", {uid, err: String(err)});
      }
    }

    const systemPrompt = buildProactiveSystemPrompt(
      input.context.persona,
      claimed.archetype,
      livedEvent,
      input.context.memories,
      input.context.personaSelfFacts ?? []
    );

    type Msg = {role: "system" | "user" | "assistant"; content: string};
    const messages: Msg[] = [
      {role: "system", content: systemPrompt},
      ...input.context.history.map((m): Msg => ({role: m.role, content: m.text})),
      // Synthetic kick-off: tells the model to produce its proactive opening
      // now without putting words in the user's mouth that they didn't say.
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
      const stream = await getOpenAI().responses.create({
        model: OPENAI_MODEL,
        input: messages,
        stream: true,
        user: uid,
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
          throw new HttpsError("internal", "Model failed to complete the message.");
        default:
          break;
        }
      }
    } catch (err) {
      logger.error("proactiveMessage: OpenAI streaming failed", {uid, err: String(err)});
      // Mark expired so a future tick can fire a fresh ping rather than
      // re-claiming this stuck one.
      await pingRef.update({status: "expired"}).catch(() => undefined);
      throw new HttpsError("internal", "Couldn't generate the message.");
    }

    const bubbles = splitIntoBubbles(fullText);
    if (bubbles.length === 0) {
      await pingRef.update({status: "expired"}).catch(() => undefined);
      throw new HttpsError("internal", "Empty model output.");
    }

    const out: ProactiveBubble[] = bubbles.map((text, idx) => ({
      id: randomUUID(),
      text,
      // Pacing baseline: ~1.4s for the first bubble, then per-bubble extra
      // proportional to length (capped). Client may override on display.
      displayDelayMs: 1400 + idx * Math.min(2200, 200 + text.length * 28),
    }));

    // Phase 1 doesn't emit an imageHint; Phase 3 wires server-side dice.
    const imageHint: ProactiveImageHint | null = null;

    // Mark delivered + (best-effort) flag the consumed livedEvent in
    // parallel — they're independent Firestore writes.
    const markDelivered = pingRef
      .update({
        status: "delivered",
        deliveredAt: FieldValue.serverTimestamp(),
      })
      .catch(() => undefined);

    const markLivedEvent = livedEventId ?
      db.runTransaction(async (tx) => {
        const lcRef = db.doc(`users/${uid}/lifeClock/main`);
        const snap = await tx.get(lcRef);
        if (!snap.exists) return;
        const data = snap.data() as {livedEvents?: LivedEvent[]} | undefined;
        if (!data?.livedEvents) return;
        const updated = data.livedEvents.map((ev) =>
          ev.id === livedEventId ? {...ev, used: true} : ev
        );
        tx.update(lcRef, {livedEvents: updated});
      }).catch((err) => {
        logger.warn("proactiveMessage: livedEvent mark-used failed", {uid, err: String(err)});
      }) :
      Promise.resolve();

    await Promise.all([markDelivered, markLivedEvent]);

    logger.info("proactiveMessage: complete", {
      uid,
      pingId: input.pingId,
      archetype: claimed.archetype,
      bubbleCount: out.length,
      openAIResponseId,
    });
    return {
      bubbles: out,
      imageHint,
      archetype: claimed.archetype,
      alreadyClaimed: false,
    };
  }
);

// Same regex split + sanitizer as chat.ts. Kept inline (vs extracted) so
// the proactive flow can be tweaked without coupling to the chat prompt's
// punctuation rules. If the two ever diverge meaningfully, that's a feature.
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
