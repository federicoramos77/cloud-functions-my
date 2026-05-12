// Wire shapes shared between iOS and the cloud function. Keep names + types in
// sync with the Swift `PersonaInput.Snapshot` and `Persona` models.

export type Relationship = "friend" | "partner" | "mentor" | "sibling";
export type Gender = "woman" | "man" | "nonbinary";
export type TextingStyle = "casual" | "formal" | "warm" | "playful" | "dry";
export type TextingFrequency = "low" | "medium" | "high";

export const RELATIONSHIPS: ReadonlySet<Relationship> = new Set([
  "friend",
  "partner",
  "mentor",
  "sibling",
]);
export const GENDERS: ReadonlySet<Gender> = new Set([
  "woman",
  "man",
  "nonbinary",
]);
export const TEXTING_STYLES: ReadonlySet<TextingStyle> = new Set([
  "casual",
  "formal",
  "warm",
  "playful",
  "dry",
]);
export const TEXTING_FREQUENCIES: ReadonlySet<TextingFrequency> = new Set([
  "low",
  "medium",
  "high",
]);

export interface PersonaInput {
  displayName: string;
  relationship: Relationship;
  age: number;
  gender: Gender;
  personalityTraits: string[];
  interests: string[];
  textingStyle: TextingStyle;
  textingFrequency: TextingFrequency;
  appearancePrompt: string;
  /** IANA timezone the iOS client read off the user's device. Used as a
   *  fallback when `backstory.currentCity` doesn't resolve to a known city. */
  userTimezone: string;
}

// Generated once at onboarding so the persona has a coherent past life to
// draw on (birthday, hometown, family, job, etc.). Lives on the persona doc;
// folded into every chat turn's system prompt.
//
// Family / closeFriends are structured to force concrete names — the prior
// free-text `family: string` shape allowed the generator to dodge with "she
// has a close family", which then drove the chat model to refuse "what are
// your parents' names" as if it were doxxing. Required name fields make
// that failure mode unrepresentable.
export interface PersonaParent {
  name: string;
  alive: boolean;
  occupation: string;
  relationship: string;
}

export interface PersonaSibling {
  name: string;
  age: number;
  relationship: string;
}

export interface PersonaCloseFriend {
  name: string;
  howMet: string;
}

export interface PersonaFamily {
  mother: PersonaParent;
  father: PersonaParent;
  siblings: PersonaSibling[];
  extended: string;
}

export interface PersonaBackstory {
  birthday: string; // ISO 8601 "YYYY-MM-DD"
  birthplace: string;
  currentCity: string;
  family: PersonaFamily;
  education: string;
  career: string;
  closeFriends: PersonaCloseFriend[];
  currentRelationshipStatus: string;
  formativeMoments: string[];
  quirks: string[];
}

/**
 * Server-only persona styling info. Generated once at onboarding alongside
 * the backstory; consumed by chat-photo generation to pick coherent outfits.
 *
 * `profile` is free-form prose used as a seed for the daily-outfit LLM call.
 * `sceneOutfits` are fixed, pre-baked outfits for scenes with a dress code
 * (gym/beach/swim/formal/sleep) — the scene classifier in `photoPrompt.ts`
 * decides when to swap them in for the daily outfit.
 *
 * iOS clients never read this field (it's silently dropped by the Codable
 * decoder); it lives on the persona doc purely so the cloud function can
 * read it without a separate doc.
 */
export interface PersonaWardrobe {
  /** 2-4 sentence prose: everyday default, cool-weather layering, going-out. */
  profile: string;
  sceneOutfits: {
    gym: string;
    beach: string;
    swim: string;
    formal: string;
    sleep: string;
  };
}

// User-visible images derived from the reference sheet. Both are kept on
// the persona doc so the iOS app can render them without re-asking the
// server.
export interface PersonaImageSet {
  headshotStoragePath: string;
  headshotURL: string;
  fullBodyStoragePath: string;
  fullBodyURL: string;
}

export interface OnboardCreatePersonaResponse extends PersonaImageSet {
  personaId: "main";
  referenceStoragePath: string;
  referenceURL: string;
  regenerateCount: number;
  timezone: string;
}

export interface RegeneratePersonaImagesResponse extends PersonaImageSet {
  personaId: "main";
  regenerateCount: number;
}

export type PersonaJobKind = "create" | "regenerateImages";
export type PersonaJobStatus = "running" | "failed";

export interface PersonaJob {
  kind: PersonaJobKind;
  status: PersonaJobStatus;
  startedAt: FirebaseFirestore.Timestamp;
  error?: string;
}

export interface PersonaDoc extends PersonaImageSet {
  displayName: string;
  relationship: Relationship;
  age: number;
  gender: Gender;
  personalityTraits: string[];
  interests: string[];
  textingStyle: TextingStyle;
  textingFrequency: TextingFrequency;
  appearancePrompt: string;
  backstory?: PersonaBackstory;
  referenceStoragePath: string;
  referenceURL: string;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;

  regenerateCount: number;

  /**
   * IANA timezone resolved from `backstory.currentCity` at onboarding time
   * (or lazily on first chat for personas created before this field landed).
   * Used by the chat callable to render the persona's local time in the
   * system prompt.
   */
  timezone?: string;

  /**
   * Per-persona wardrobe used by chat-photo generation. Optional because
   * personas created before this field landed get a lazy backfill the
   * first time `generateChatPhoto` runs for them.
   */
  wardrobe?: PersonaWardrobe;

  job?: PersonaJob;
}
