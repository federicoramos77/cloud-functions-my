import {Gender} from "./types.js";

// Prompts for the user-visible persona images (headshot + full body).
// These are derived from the reference sheet — the reference is fed back
// as `input_images` so the face, body, hair, skin tone, and overall
// identity stay locked across the two derived images.

/**
 * Minimal projection of a persona that the portrait prompt builders need.
 * Both `PersonaInput` (onboarding payload) and `PersonaDoc` (Firestore
 * doc) satisfy this shape structurally, so the prompt builders work
 * uniformly across the create + regenerate flows without casts.
 */
export interface PortraitSubject {
  age: number;
  gender: Gender;
}

const GENDER_SUBJECT: Record<Gender, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "androgynous person",
};

function subjectFor(subject: PortraitSubject): string {
  return `${subject.age} year old ${GENDER_SUBJECT[subject.gender] ?? "person"}`;
}

export function buildHeadshotPrompt(subject: PortraitSubject): string {
  return [
    `Natural candid headshot photograph of a ${subjectFor(subject)}, ` +
      "the same exact person as in the reference image.",
    "Tight portrait crop from collarbones up, looking slightly off-camera.",
    "Relaxed genuine soft smile, eyes warm and engaged.",
    "Casual modern outfit, simple neckline.",
    "Soft natural daylight, gentle directional key from the side.",
    "Out-of-focus everyday background — neutral interior or urban exterior.",
    "Photographed on a 50mm lens at f/2.0, shallow depth of field, " +
      "subtle film grain, warm slightly muted color palette.",
    "Lock identity from the reference: same face structure, same hair " +
      "color and style, same eye color, same skin tone, same age.",
    "Photorealistic, lifestyle photography — not a studio model sheet.",
  ].join(" ");
}

export function buildFullBodyPrompt(subject: PortraitSubject): string {
  return [
    `Natural candid full-body photograph of a ${subjectFor(subject)}, ` +
      "the same exact person as in the reference image.",
    "Standing in a relaxed natural pose, full figure visible head to toe, " +
      "weight on one leg, hands at ease.",
    "Casual modern everyday outfit suited to the persona.",
    "Soft natural daylight, gentle directional key.",
    "Out-of-focus everyday background — sidewalk, cafe interior, park, or " +
      "neutral wall, framed so the subject dominates.",
    "Photographed on a 35mm lens, slight low-angle, mid-focal compression, " +
      "warm slightly muted color palette, subtle film grain.",
    "Lock identity from the reference: same face structure, same hair " +
      "color and style, same eye color, same skin tone, same body type, " +
      "same age.",
    "Photorealistic, lifestyle photography — not a studio model sheet.",
  ].join(" ");
}
