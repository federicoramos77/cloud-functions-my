import * as logger from "firebase-functions/logger";
import OpenAI from "openai";
import {PersonaWardrobe} from "../persona/types.js";
import {dayPartFromHour} from "./contextFormat.js";

const OUTFIT_MODEL = "gpt-5.4-mini";
const MAX_OUTFIT_LEN = 200;

/**
 * Asks gpt-5.4-mini to pick the persona's CURRENT outfit, seeded with
 * their wardrobe profile + the persona's local date and rough time of
 * day. Called once per outfit-TTL window per bucket (see
 * `OUTFIT_TTL_MS`), so consecutive calls within the same day get
 * different time-of-day contexts and naturally vary.
 *
 * Caller is responsible for caching the result on the usage doc.
 *
 * NEVER throws. On any failure, returns the first sentence of the
 * wardrobe profile (clamped to 200 chars) so the chat photo still ships
 * — just with less variety.
 */
export async function pickCurrentOutfit(args: {
  openai: OpenAI;
  wardrobe: PersonaWardrobe;
  personaToday: string; // "YYYY-MM-DD"
  personaLocalHour: number; // 0–23
  uid: string;
}): Promise<string> {
  const {openai, wardrobe, personaToday, personaLocalHour, uid} = args;
  const date = new Date(personaToday + "T12:00:00Z"); // noon-UTC anchor; only used for weekday
  const weekday = date.toLocaleDateString("en-US", {weekday: "long", timeZone: "UTC"});
  const timeOfDay = dayPartFromHour(personaLocalHour);
  const hh = String(personaLocalHour).padStart(2, "0");

  const prompt = [
    `Today is ${weekday}, ${personaToday}. Local time: ${timeOfDay} (${hh}:00).`,
    "Here is the persona's wardrobe profile:",
    wardrobe.profile,
    "",
    "Pick the specific outfit the persona is wearing RIGHT NOW. One",
    "sentence. Present tense. Concrete garments (top + bottom + shoes,",
    "plus one accessory or layer if it fits). Coherent with the wardrobe",
    "profile AND appropriate for the time of day (e.g., loungewear or",
    "workout gear early, day clothes midday, going-out or comfy at night).",
    "No brand names. Avoid repeating the most predictable default — vary",
    "across morning/afternoon/evening when the time of day differs.",
  ].join("\n");

  try {
    const result = await openai.responses.create({
      model: OUTFIT_MODEL,
      input: [
        {role: "system", content: "You pick a single coherent outfit for a fictional character. JSON only."},
        {role: "user", content: prompt},
      ],
      stream: false,
      user: uid,
      text: {
        format: {
          type: "json_schema",
          name: "daily_outfit",
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["outfit"],
            properties: {
              outfit: {type: "string", minLength: 20, maxLength: MAX_OUTFIT_LEN},
            },
            strict: true,
          },
        },
      },
    });
    const raw = result.output_text;
    if (!raw) {
      logger.warn("pickCurrentOutfit: empty output, using fallback", {uid, personaToday});
      return fallbackOutfitFromProfile(wardrobe.profile);
    }
    const parsed = JSON.parse(raw) as {outfit?: unknown};
    if (typeof parsed.outfit !== "string" || !parsed.outfit.trim()) {
      logger.warn("pickCurrentOutfit: bad JSON shape, using fallback", {uid, personaToday});
      return fallbackOutfitFromProfile(wardrobe.profile);
    }
    const outfit = parsed.outfit.trim().slice(0, MAX_OUTFIT_LEN);
    logger.info("pickCurrentOutfit: generated", {
      uid, personaToday, personaLocalHour, outfitLen: outfit.length,
    });
    return outfit;
  } catch (err) {
    logger.warn("pickCurrentOutfit: LLM call failed, using fallback", {
      uid, personaToday, personaLocalHour, err: String(err),
    });
    return fallbackOutfitFromProfile(wardrobe.profile);
  }
}

/**
 * Degraded fallback: first sentence of the profile, trimmed and clamped to
 * 200 chars. Exported for unit testing.
 */
export function fallbackOutfitFromProfile(profile: string): string {
  const firstSentence = profile.split(/[.!?]/)[0].trim();
  return firstSentence.slice(0, MAX_OUTFIT_LEN);
}
