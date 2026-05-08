import {randomUUID} from "node:crypto";
import * as logger from "firebase-functions/logger";
import {HttpsError} from "firebase-functions/v2/https";
import OpenAI from "openai";
import {
  PersonaBackstory,
  PersonaCloseFriend,
  PersonaFamily,
  PersonaInput,
  PersonaParent,
  PersonaSibling,
} from "./types.js";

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
 * family (named parents + named siblings), education, current job, close
 * friends, current relationship status, formative moments, quirks. Strict
 * json_schema keeps the output usable without parser fallbacks.
 *
 * The schema requires concrete names (mother.name, father.name, siblings[].name,
 * closeFriends[].name) — without this, the chat LLM downstream refuses
 * basic identity questions ("what are your parents' names?") as if they
 * were doxxing.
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

  // Re-rolls of the same persona produce different families/anecdotes
  // without us needing to expose a "regenerate" UI. The salt is dropped
  // into the prompt as flavoring; the model treats it as noise.
  const salt = randomUUID().slice(0, 8);

  const prompt = [
    `Generate a coherent past life for ${input.displayName}, a ${input.age}-year-old ${noun} who is ${role}.`,
    `Personality: ${traits || "(unspecified)"}.`,
    `Interests: ${interests || "(unspecified)"}.`,
    `Variation seed (use to vary names and details across re-rolls; do not mention): ${salt}.`,
    "",
    "Hard constraints:",
    `- Year of birth MUST be ${birthYear} (current year ${currentYear} minus age ${input.age}).`,
    "- Day and month: pick something that feels right; avoid Jan 1 unless it fits.",
    "- Family, education, and career must be plausible for a person of this age.",
    "  No 5-year careers for a 22-year-old; no PhDs for a 19-year-old.",
    "- Birthplace and current city may match or differ. Keep both real-sounding.",
    "",
    "Names (this matters):",
    "- Mother and father MUST have real first names. Same for siblings and close friends.",
    "- Names should be culturally consistent with each other and with the persona's likely background",
    "  (a Mexican-American persona's parents have culturally appropriate names; a Korean-American's",
    "  do too; a third-generation American can have any plausible mix). Do not ALWAYS default to",
    "  generic Anglo names like John/Mary/Sarah/Mike — vary them.",
    "- Use real first names only (no last names, no titles). \"Carla\", \"Beto\", not \"Mr. Smith\".",
    "- Avoid placeholders, joke names, or alliterative chains (\"Mary Smith and her sister Mindy Smith\").",
    "",
    "Voice and quality:",
    "- Concrete, specific details. Real first names for mother, father, siblings, close friends.",
    "  What parents do for work and how the persona feels about them.",
    "  Specific school names and what they studied. Specific employer name and how they feel about the job.",
    "- Avoid tropes (\"loved books from a young age\", \"always knew she wanted to...\").",
    "- 2 to 3 formative moments: real-feeling life events, not bullet-point platitudes.",
    "- 1 to 2 quirks: small, specific, weird-in-a-charming-way habits.",
    "- 2 to 4 close friends: each with a name and a one-line \"how we met\".",
    "- All entries should feel coherent with the personality and interests above,",
    "  but not be a one-to-one restatement of them.",
    "",
    "Format constraints:",
    "- birthday: ISO 8601 date \"YYYY-MM-DD\".",
    "- family.mother / family.father: real first name, what they do, and one short line about the relationship.",
    "- family.siblings: 0 to 3 entries; each with name, age, and a short relationship line.",
    "  Empty array is fine if the persona is plausibly an only child.",
    "- family.extended: 1 to 2 sentences for grandparents/aunts/uncles/cousins. Concrete if mentioned.",
    "- education / career: 1 to 2 sentences each, with school + employer NAMES.",
    "- closeFriends: 2 to 4 entries; each with name and a one-line \"how we met\" (8 to 100 chars).",
    "- currentRelationshipStatus: one short line (\"single\", \"dating Andres for two years\", \"divorced last year\").",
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
              "closeFriends",
              "currentRelationshipStatus",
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
              family: {
                type: "object",
                additionalProperties: false,
                required: ["mother", "father", "siblings", "extended"],
                properties: {
                  mother: parentSchema(),
                  father: parentSchema(),
                  siblings: {
                    type: "array",
                    minItems: 0,
                    maxItems: 3,
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["name", "age", "relationship"],
                      properties: {
                        name: {type: "string", minLength: 1, maxLength: 40},
                        age: {type: "integer", minimum: 0, maximum: 120},
                        relationship: {type: "string", minLength: 4, maxLength: 140},
                      },
                    },
                  },
                  extended: {type: "string", minLength: 0, maxLength: 280},
                },
              },
              education: {type: "string", minLength: 10, maxLength: 240},
              career: {type: "string", minLength: 10, maxLength: 280},
              closeFriends: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["name", "howMet"],
                  properties: {
                    name: {type: "string", minLength: 1, maxLength: 40},
                    howMet: {type: "string", minLength: 8, maxLength: 100},
                  },
                },
              },
              currentRelationshipStatus: {type: "string", minLength: 4, maxLength: 140},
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

function parentSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["name", "alive", "occupation", "relationship"],
    properties: {
      name: {type: "string", minLength: 1, maxLength: 40},
      alive: {type: "boolean"},
      occupation: {type: "string", minLength: 2, maxLength: 100},
      relationship: {type: "string", minLength: 4, maxLength: 200},
    },
  };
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
  if (typeof o.education !== "string" || typeof o.career !== "string") return null;
  if (typeof o.currentRelationshipStatus !== "string") return null;
  if (!Array.isArray(o.formativeMoments) || !Array.isArray(o.quirks)) return null;
  if (!Array.isArray(o.closeFriends)) return null;

  const family = coerceFamily(o.family);
  if (!family) return null;
  const closeFriends = coerceCloseFriends(o.closeFriends);
  if (closeFriends.length < 2) return null;

  const formativeMoments = o.formativeMoments.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  const quirks = o.quirks.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  if (formativeMoments.length < 2 || quirks.length < 1) return null;

  return {
    birthday,
    birthplace: o.birthplace.trim(),
    currentCity: o.currentCity.trim(),
    family,
    education: o.education.trim(),
    career: o.career.trim(),
    closeFriends,
    currentRelationshipStatus: o.currentRelationshipStatus.trim(),
    formativeMoments: formativeMoments.map((s) => s.trim()),
    quirks: quirks.map((s) => s.trim()),
  };
}

function coerceFamily(raw: unknown): PersonaFamily | null {
  if (raw === null || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  const mother = coerceParent(f.mother);
  const father = coerceParent(f.father);
  if (!mother || !father) return null;
  const extendedRaw = typeof f.extended === "string" ? f.extended.trim() : "";
  const siblingsRaw = Array.isArray(f.siblings) ? f.siblings : [];
  const siblings: PersonaSibling[] = [];
  for (const s of siblingsRaw) {
    if (s === null || typeof s !== "object") continue;
    const so = s as Record<string, unknown>;
    const name = typeof so.name === "string" ? so.name.trim() : "";
    const age = typeof so.age === "number" && Number.isInteger(so.age) ? so.age : NaN;
    const relationship = typeof so.relationship === "string" ? so.relationship.trim() : "";
    if (!name || !Number.isFinite(age) || !relationship) continue;
    siblings.push({name, age, relationship});
  }
  return {mother, father, siblings, extended: extendedRaw};
}

function coerceParent(raw: unknown): PersonaParent | null {
  if (raw === null || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const name = typeof p.name === "string" ? p.name.trim() : "";
  const alive = typeof p.alive === "boolean" ? p.alive : true;
  const occupation = typeof p.occupation === "string" ? p.occupation.trim() : "";
  const relationship = typeof p.relationship === "string" ? p.relationship.trim() : "";
  if (!name || !occupation || !relationship) return null;
  return {name, alive, occupation, relationship};
}

function coerceCloseFriends(raw: unknown[]): PersonaCloseFriend[] {
  const out: PersonaCloseFriend[] = [];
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
