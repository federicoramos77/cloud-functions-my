import * as logger from "firebase-functions/logger";
import {HttpsError} from "firebase-functions/v2/https";
import OpenAI from "openai";
import {PersonaInput, PersonaWardrobe} from "./types.js";

const WARDROBE_MODEL = "gpt-5.4-mini";

const GENDER_NOUN: Record<string, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "non-binary person",
};

/**
 * One LLM call that produces a coherent wardrobe for a persona. Runs in
 * parallel with `generateBackstory` at onboarding under the same wall
 * clock as the reference-image generation. Also called standalone during
 * the legacy-user backfill path in `generateChatPhoto`.
 *
 * Failure mode: throws. New onboardings abort rather than persist a
 * persona doc missing wardrobe. The backfill path catches and degrades.
 */
export async function generateWardrobe(args: {
  input: PersonaInput;
  uid: string;
  openai: OpenAI;
}): Promise<PersonaWardrobe> {
  const {input, uid, openai} = args;
  const noun = GENDER_NOUN[input.gender] ?? "person";
  const traits = input.personalityTraits.join(", ") || "(unspecified)";
  const interests = input.interests.join(", ") || "(unspecified)";

  const prompt = [
    `Generate a coherent personal wardrobe for ${input.displayName}, a ${input.age}-year-old ${noun}.`,
    `Personality: ${traits}.`,
    `Interests: ${interests}.`,
    `Physical appearance description (for gender-presentation hint): ${input.appearancePrompt}.`,
    "",
    "Hard constraints:",
    "- No brand names ever (no Nike, Patagonia, Lululemon, etc).",
    "- Avoid one-note stereotype outfits (\"all black because she's an artist\",",
    "  \"yoga pants and Starbucks because she's a mom\"). Specific, varied,",
    "  lived-in.",
    "- Match the gender-presentation implied by personality + appearance.",
    "- Profile is prose, 2-4 sentences. Cover everyday default, cool-weather",
    "  layering, and a going-out alternative.",
    "- Each sceneOutfit is one sentence, present-tense, concrete garments.",
    "  Coherent with the overall profile (a punk-leaning persona's formal",
    "  outfit is not a tuxedo; a corporate persona's gym outfit is not raver",
    "  pants).",
    "",
    "Format constraints:",
    "- Use straight ASCII apostrophes and quotes (' and \"), never curly.",
    "- Never use em-dashes (—) or en-dashes (–). Use commas, periods,",
    "  or split sentences.",
  ].join("\n");

  let result;
  try {
    result = await openai.responses.create({
      model: WARDROBE_MODEL,
      input: [
        {role: "system", content: "You are a precise JSON-only wardrobe stylist."},
        {role: "user", content: prompt},
      ],
      stream: false,
      user: uid,
      text: {
        format: {
          type: "json_schema",
          name: "persona_wardrobe",
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["profile", "sceneOutfits"],
            properties: {
              profile: {type: "string", minLength: 80, maxLength: 500},
              sceneOutfits: {
                type: "object",
                additionalProperties: false,
                required: ["gym", "beach", "swim", "formal", "sleep"],
                properties: {
                  gym: {type: "string", minLength: 20, maxLength: 200},
                  beach: {type: "string", minLength: 20, maxLength: 200},
                  swim: {type: "string", minLength: 20, maxLength: 200},
                  formal: {type: "string", minLength: 20, maxLength: 200},
                  sleep: {type: "string", minLength: 20, maxLength: 200},
                },
              },
            },
          },
          strict: true,
        },
      },
    });
  } catch (err) {
    logger.error("generateWardrobe: OpenAI call failed", {uid, err: String(err)});
    throw new HttpsError("internal", "Could not generate persona wardrobe.");
  }

  const raw = result.output_text;
  if (!raw) {
    logger.error("generateWardrobe: empty output", {uid});
    throw new HttpsError("internal", "Persona wardrobe generation returned no text.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.error("generateWardrobe: bad JSON", {uid, raw: raw.slice(0, 300), err: String(err)});
    throw new HttpsError("internal", "Persona wardrobe generation returned invalid JSON.");
  }

  const wardrobe = coerceWardrobe(parsed);
  if (!wardrobe) {
    logger.error("generateWardrobe: coercion failed", {uid, raw: raw.slice(0, 300)});
    throw new HttpsError("internal", "Persona wardrobe generation produced an unusable result.");
  }
  return wardrobe;
}

/**
 * Validates the parsed wardrobe JSON. Returns a trimmed `PersonaWardrobe`
 * or `null` on any structural issue. Pure / synchronous so tests don't
 * need a stubbed OpenAI client.
 */
export function coerceWardrobe(parsed: unknown): PersonaWardrobe | null {
  if (parsed === null || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  const profile = typeof o.profile === "string" ? o.profile.trim() : "";
  if (!profile) return null;

  const so = o.sceneOutfits;
  if (so === null || typeof so !== "object") return null;
  const s = so as Record<string, unknown>;
  const keys: (keyof PersonaWardrobe["sceneOutfits"])[] = [
    "gym", "beach", "swim", "formal", "sleep",
  ];
  const sceneOutfits = {} as PersonaWardrobe["sceneOutfits"];
  for (const k of keys) {
    const v = s[k];
    if (typeof v !== "string" || !v.trim()) return null;
    sceneOutfits[k] = v.trim();
  }
  return {profile, sceneOutfits};
}
