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
}

// Generated once at onboarding so the persona has a coherent past life to
// draw on (birthday, hometown, family, job, etc.). Lives on the persona doc;
// folded into every chat turn's system prompt.
export interface PersonaBackstory {
  birthday: string; // ISO 8601 "YYYY-MM-DD"
  birthplace: string;
  currentCity: string;
  family: string;
  education: string;
  career: string;
  formativeMoments: string[];
  quirks: string[];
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
}

export interface RegeneratePersonaImagesResponse extends PersonaImageSet {
  personaId: "main";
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
}
