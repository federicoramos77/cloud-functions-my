import {resolvePersonaTimezone} from "./resolveTimezone.js";
import {PresetPersonaDoc} from "./presetTypes.js";
import {
  Gender,
  PersonaBackstory,
  PersonaWardrobe,
  Relationship,
  TextingFrequency,
  TextingStyle,
} from "./types.js";

/**
 * The fields written to `users/{uid}/persona/main` when a user selects a
 * preset. Mirrors `onboardCreatePersona`'s final doc shape MINUS the `job`
 * field (selection is instant — no running job) and the presentation fields
 * (`order`, `gridTagline`, `presetId`, which are picker-only). Image URLs
 * point at the shared `presets/{id}/...` tree. `createdAt`/`updatedAt` are
 * added by the caller with `serverTimestamp()`.
 */
export interface PresetSelectionDoc {
  displayName: string;
  relationship: Relationship;
  age: number;
  gender: Gender;
  personalityTraits: string[];
  interests: string[];
  textingStyle: TextingStyle;
  textingFrequency: TextingFrequency;
  appearancePrompt: string;
  notes: string | null;
  backstory: PersonaBackstory;
  wardrobe: PersonaWardrobe;
  timezone: string;
  referenceStoragePath: string;
  referenceURL: string;
  headshotStoragePath: string;
  headshotURL: string;
  fullBodyStoragePath: string;
  fullBodyURL: string;
  regenerateCount: 0;
}

export function buildPresetSelectionDoc(
  preset: PresetPersonaDoc,
  userTimezone: string
): PresetSelectionDoc {
  const timezone = resolvePersonaTimezone(
    preset.backstory.currentCity,
    userTimezone
  );
  return {
    displayName: preset.displayName,
    relationship: preset.relationship,
    age: preset.age,
    gender: preset.gender,
    personalityTraits: preset.personalityTraits,
    interests: preset.interests,
    textingStyle: preset.textingStyle,
    textingFrequency: preset.textingFrequency,
    appearancePrompt: preset.appearancePrompt,
    notes: preset.notes ?? null,
    backstory: preset.backstory,
    wardrobe: preset.wardrobe,
    timezone,
    referenceStoragePath: preset.referenceStoragePath,
    referenceURL: preset.referenceURL,
    headshotStoragePath: preset.headshotStoragePath,
    headshotURL: preset.headshotURL,
    fullBodyStoragePath: preset.fullBodyStoragePath,
    fullBodyURL: preset.fullBodyURL,
    regenerateCount: 0,
  };
}
