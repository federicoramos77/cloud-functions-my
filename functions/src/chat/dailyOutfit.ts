import * as logger from "firebase-functions/logger";
import OpenAI from "openai";
import {PersonaWardrobe} from "../persona/types.js";

const OUTFIT_MODEL = "gpt-5.4-mini";
const MAX_OUTFIT_LEN = 200;

/**
 * Asks gpt-5.4-mini to pick today's outfit for a persona, seeded with
 * their wardrobe profile + the persona-local date. Caller is responsible
 * for caching the result on the usage doc.
 *
 * NEVER throws. On any failure, returns the first sentence of the
 * wardrobe profile (clamped to 200 chars) so the chat photo still ships
 * — just with less daily variety.
 */
export async function pickDailyOutfit(args: {
  openai: OpenAI;
  wardrobe: PersonaWardrobe;
  personaToday: string; // "YYYY-MM-DD"
  uid: string;
}): Promise<string> {
  const {openai, wardrobe, personaToday, uid} = args;
  const date = new Date(personaToday + "T12:00:00Z"); // noon-UTC anchor; only used for weekday
  const weekday = date.toLocaleDateString("en-US", {weekday: "long", timeZone: "UTC"});

  const prompt = [
    `Today is ${weekday}, ${personaToday}.`,
    "Here is the persona's wardrobe profile:",
    wardrobe.profile,
    "",
    "Pick one specific outfit they're wearing today. One sentence. Present",
    "tense. Concrete garments (top + bottom + shoes, plus one accessory or",
    "layer if it fits). Coherent with the wardrobe profile. No brand names.",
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
      logger.warn("pickDailyOutfit: empty output, using fallback", {uid, personaToday});
      return fallbackOutfitFromProfile(wardrobe.profile);
    }
    const parsed = JSON.parse(raw) as {outfit?: unknown};
    if (typeof parsed.outfit !== "string" || !parsed.outfit.trim()) {
      logger.warn("pickDailyOutfit: bad JSON shape, using fallback", {uid, personaToday});
      return fallbackOutfitFromProfile(wardrobe.profile);
    }
    const outfit = parsed.outfit.trim().slice(0, MAX_OUTFIT_LEN);
    logger.info("pickDailyOutfit: generated", {uid, personaToday, outfitLen: outfit.length});
    return outfit;
  } catch (err) {
    logger.warn("pickDailyOutfit: LLM call failed, using fallback", {uid, personaToday, err: String(err)});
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
