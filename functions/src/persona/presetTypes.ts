// Shapes for the curated preset-persona library.
//
// `PresetPersonaDoc` is what lives in Firestore at `presetPersonas/{presetId}`
// (public-read). It carries the full persona descriptor — everything the
// `chat`/proactive callables read off `persona/main` — plus the two
// presentation fields the iOS grid needs (`order`, `gridTagline`). Image URLs
// point at the SHARED `presets/{presetId}/...` Storage tree, not per-uid.
//
// `PresetSeed` is the authored *input* for one persona, consumed only by the
// one-time `seedPresets` generator. `backstory`, `wardrobe`, and the images
// are produced by the pipeline from this input, then frozen into a
// `PresetPersonaDoc`.

import {
  Gender,
  PersonaBackstory,
  PersonaInput,
  PersonaWardrobe,
  Relationship,
  TextingFrequency,
  TextingStyle,
} from "./types.js";

export interface PresetPersonaDoc {
  presetId: string;
  /** Sort order in the iOS picker grid (ascending). */
  order: number;
  /** One-line story shown on the grid card. */
  gridTagline: string;

  displayName: string;
  relationship: Relationship;
  age: number;
  gender: Gender;
  personalityTraits: string[];
  interests: string[];
  textingStyle: TextingStyle;
  textingFrequency: TextingFrequency;
  appearancePrompt: string;
  notes?: string;

  backstory: PersonaBackstory;
  wardrobe: PersonaWardrobe;

  referenceStoragePath: string;
  referenceURL: string;
  headshotStoragePath: string;
  headshotURL: string;
  fullBodyStoragePath: string;
  fullBodyURL: string;
}

export interface PresetSeed {
  presetId: string;
  order: number;
  gridTagline: string;
  /** A short notes/hook string folded into backstory generation and stored
   *  on the persona. */
  notes: string;
  input: PersonaInput;
}
