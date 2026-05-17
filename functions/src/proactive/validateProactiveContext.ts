import {HttpsError} from "firebase-functions/v2/https";
import {ProactiveContextBundle} from "./types.js";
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

const MAX_HISTORY = 40;

/**
 * Validates and normalises an inbound proactive context bundle from iOS.
 * Strips unknown fields, trims strings, drops blank entries, and clamps
 * `history` to the last `MAX_HISTORY` turns. Throws HttpsError on any
 * structural problem so the caller can return the message verbatim to
 * the client.
 */
export function validateContextBundle(raw: unknown): ProactiveContextBundle {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Context bundle must be an object.");
  }
  const ctx = raw as Record<string, unknown>;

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
    if ((h.role !== "user" && h.role !== "assistant") ||
        typeof h.text !== "string") continue;
    history.push({role: h.role, text: h.text});
  }

  const memoriesRaw = Array.isArray(ctx.memories) ? ctx.memories : [];
  const memories: string[] = memoriesRaw
    .filter((m): m is string => typeof m === "string")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  const personaSelfFactsRaw = Array.isArray(ctx.personaSelfFacts) ?
    ctx.personaSelfFacts : [];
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
    throw new HttpsError(
      "invalid-argument",
      "localNow.iso and localNow.hour are required."
    );
  }

  return {
    persona,
    history: history.slice(-MAX_HISTORY),
    memories,
    personaSelfFacts,
    localNow: {iso, hour},
  };
}
