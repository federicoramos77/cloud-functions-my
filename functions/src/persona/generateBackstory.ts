import * as logger from "firebase-functions/logger";
import {HttpsError} from "firebase-functions/v2/https";
import OpenAI from "openai";
import {PersonaBackstory, PersonaInput} from "./types.js";

const BACKSTORY_MODEL = "gpt-5.4-mini";

const RELATIONSHIP_LINE: Record<string, string> = {
  friend: "the user's close friend",
  partner: "the user's romantic partner",
  mentor: "the user's mentor (a little older, wiser)",
  sibling: "the user's sibling",
};

const GENDER_NOUN: Record<string, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "non-binary person",
};

/**
 * One OpenAI call that fleshes out a persona's past life: birthday, hometown,
 * family, education, current job, formative moments, quirks. Strict json_schema
 * keeps the output usable without parser fallbacks.
 *
 * Failure mode: throws. Onboarding aborts rather than persisting a persona
 * doc that's missing a backstory — there's no later moment to backfill, and
 * a "shaped but empty" persona is exactly the failure mode we want to avoid.
 */
export async function generateBackstory(args: {
  input: PersonaInput;
  uid: string;
  openai: OpenAI;
}): Promise<PersonaBackstory> {
  const {input, uid, openai} = args;

  const noun = GENDER_NOUN[input.gender] ?? "person";
  const role = RELATIONSHIP_LINE[input.relationship] ?? "the user's chat partner";
  const traits = input.personalityTraits.join(", ");
  const interests = input.interests.join(", ");
  const currentYear = new Date().getUTCFullYear();
  const birthYear = currentYear - input.age;

  const prompt = [
    `Generate a coherent past life for ${input.displayName}, a ${input.age}-year-old ${noun} who is ${role}.`,
    `Personality: ${traits || "(unspecified)"}.`,
    `Interests: ${interests || "(unspecified)"}.`,
    "",
    "Hard constraints:",
    `- Year of birth MUST be ${birthYear} (current year ${currentYear} minus age ${input.age}).`,
    "- Day and month: pick something that feels right; avoid Jan 1 unless it fits.",
    "- Family, education, and career must be plausible for a person of this age.",
    "  No 5-year careers for a 22-year-old; no PhDs for a 19-year-old.",
    "- Birthplace and current city may match or differ. Keep both real-sounding.",
    "",
    "Voice and quality:",
    "- Concrete, specific details. Names of family members, what parents do for work,",
    "  what school they went to and what they studied, where they work now and how",
    "  they feel about it.",
    "- Avoid tropes (\"loved books from a young age\", \"always knew she wanted to...\").",
    "- 2 to 3 formative moments: real-feeling life events, not bullet-point platitudes.",
    "- 1 to 2 quirks: small, specific, weird-in-a-charming-way habits.",
    "- All entries should feel coherent with the personality and interests above,",
    "  but not be a one-to-one restatement of them.",
    "",
    "Format constraints:",
    "- birthday: ISO 8601 date \"YYYY-MM-DD\".",
    "- family / education / career: 1 to 2 sentences each.",
    "- formativeMoments: each entry is one short sentence.",
    "- quirks: each entry is a short phrase.",
    "- Use straight ASCII apostrophes and quotes (' and \"), never curly ones.",
    "- Never use em-dashes (—) or en-dashes (–). Use commas, periods, or split sentences.",
  ].join("\n");

  let result;
  try {
    result = await openai.responses.create({
      model: BACKSTORY_MODEL,
      input: [
        {role: "system", content: "You are a precise JSON-only persona biographer."},
        {role: "user", content: prompt},
      ],
      stream: false,
      user: uid,
      text: {
        format: {
          type: "json_schema",
          name: "persona_backstory",
          schema: {
            type: "object",
            additionalProperties: false,
            required: [
              "birthday",
              "birthplace",
              "currentCity",
              "family",
              "education",
              "career",
              "formativeMoments",
              "quirks",
            ],
            properties: {
              birthday: {
                type: "string",
                pattern: "^\\d{4}-\\d{2}-\\d{2}$",
              },
              birthplace: {type: "string", minLength: 2, maxLength: 80},
              currentCity: {type: "string", minLength: 2, maxLength: 80},
              family: {type: "string", minLength: 10, maxLength: 280},
              education: {type: "string", minLength: 10, maxLength: 200},
              career: {type: "string", minLength: 10, maxLength: 280},
              formativeMoments: {
                type: "array",
                minItems: 2,
                maxItems: 3,
                items: {type: "string", minLength: 8, maxLength: 160},
              },
              quirks: {
                type: "array",
                minItems: 1,
                maxItems: 2,
                items: {type: "string", minLength: 4, maxLength: 100},
              },
            },
          },
          strict: true,
        },
      },
    });
  } catch (err) {
    logger.error("generateBackstory: OpenAI call failed", {uid, err: String(err)});
    throw new HttpsError("internal", "Could not generate persona backstory.");
  }

  const raw = result.output_text;
  if (!raw) {
    logger.error("generateBackstory: empty output", {uid});
    throw new HttpsError("internal", "Persona backstory generation returned no text.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.error("generateBackstory: bad JSON", {uid, raw: raw.slice(0, 500), err: String(err)});
    throw new HttpsError("internal", "Persona backstory generation returned invalid JSON.");
  }

  const backstory = coerceBackstory(parsed, birthYear, uid);
  if (!backstory) {
    throw new HttpsError("internal", "Persona backstory generation produced an unusable result.");
  }
  return backstory;
}

// The strict json_schema enforces shape, but the model is allowed to fudge
// the year inside the YYYY-MM-DD pattern. We clamp to the correct year here
// rather than retrying — easier to always succeed than to handle a retry
// loop in the onboarding critical path.
function coerceBackstory(parsed: unknown, expectedYear: number, uid: string): PersonaBackstory | null {
  if (parsed === null || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;

  const birthdayRaw = typeof o.birthday === "string" ? o.birthday : "";
  const m = birthdayRaw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  let birthday = birthdayRaw;
  const yearOut = Number(m[1]);
  if (yearOut !== expectedYear) {
    logger.warn("generateBackstory: clamping birth year", {
      uid,
      modelYear: yearOut,
      expectedYear,
    });
    birthday = `${expectedYear}-${m[2]}-${m[3]}`;
  }

  if (typeof o.birthplace !== "string" || typeof o.currentCity !== "string") return null;
  if (typeof o.family !== "string" || typeof o.education !== "string" || typeof o.career !== "string") return null;
  if (!Array.isArray(o.formativeMoments) || !Array.isArray(o.quirks)) return null;

  const formativeMoments = o.formativeMoments.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  const quirks = o.quirks.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  if (formativeMoments.length < 2 || quirks.length < 1) return null;

  return {
    birthday,
    birthplace: o.birthplace.trim(),
    currentCity: o.currentCity.trim(),
    family: o.family.trim(),
    education: o.education.trim(),
    career: o.career.trim(),
    formativeMoments: formativeMoments.map((s) => s.trim()),
    quirks: quirks.map((s) => s.trim()),
  };
}
