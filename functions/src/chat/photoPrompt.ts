import {Gender} from "../persona/types.js";
import {PersonaContext} from "./types.js";

const GENDER_SUBJECT: Record<Gender, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "androgynous person",
};

// Builds the Replicate prompt for a chat-time photo. Identity (face, hair,
// skin tone, age) is locked by the reference image fed in as `inputImages`,
// so this prompt focuses on framing, scene, and a casual phone-camera look.
export function buildChatPhotoPrompt(
  persona: PersonaContext,
  scene: string
): string {
  const subject = persona.age ?
    `${persona.age} year old ${GENDER_SUBJECT[persona.gender] ?? "person"}` :
    GENDER_SUBJECT[persona.gender] ?? "person";
  return [
    `A casual phone snapshot of a ${subject} — the same exact person as in ` +
      "the reference image — taken just now and texted to a friend. Vibe: " +
      "BeReal, iMessage between friends, photo dump. Not Instagram, not " +
      "magazine, not fashion shoot.",
    "",
    `Scene: ${scene}.`,
    "",
    "Pick ONE framing that fits the scene best:",
    "- selfie: front camera, face and upper body close to the lens, mild " +
      "wide-angle distortion, the arm holding the phone may peek into frame.",
    "- mirror selfie: subject visible in a mirror with the phone held in " +
      "front of them — the phone IS the camera taking this picture.",
    "- candid: subject doing the activity, captured a moment ago by a " +
      "friend they're with. No phone in frame.",
    "If a phone is visible at all, it must be the camera taking the photo — " +
      "never the subject scrolling a separate phone.",
    "",
    "Identity matches the reference exactly: face, hair, skin tone and " +
      "freckles, eye color, age, build. Do not smooth or 'improve' the face.",
    "",
    "Phone-camera look: wide-ish lens (24–28mm), auto-exposure, slightly " +
      "tilted and off-center, visible skin texture, natural hair flyaways, " +
      "lived-in clothes. One dominant ambient light source (window, lamp, " +
      "restaurant pendant, screen glow) — never studio, never ring light. " +
      "Mild exposure imperfections are realistic.",
    "",
    "If the result could enter a photography contest, you've failed. Aim " +
      "for forgettable — the kind of photo a user swipes past in iMessage.",
    "",
    "Forbidden: watermarks, text overlays, logos, model pose, beauty-filter " +
      "smoothing, tripod, selfie stick, HDR over-processing, AI-typical " +
      "'overcooked' look.",
  ].join("\n");
}

type PhotoFraming = "selfie" | "pov";

// Pulls the first `[photo: ...]` marker out of the model's reply. Returns
// the cleaned text (marker removed, surrounding blank line collapsed), the
// extracted scene if present, and the explicit framing tag. Bare
// `[photo: ...]` markers default to `selfie` for back-compat. Multiple
// markers collapse to the first; extras are silently stripped.
export function extractPhotoIntent(text: string): {
  cleaned: string;
  scene: string | null;
  framing: PhotoFraming;
} {
  const re = /\[photo(?::(selfie|pov))?:\s*([^\]\n]+?)\s*\]/i;
  const match = text.match(re);
  if (!match) {
    return {cleaned: text, scene: null, framing: "selfie"};
  }
  const framingRaw = (match[1] ?? "selfie").toLowerCase();
  const framing: PhotoFraming = framingRaw === "pov" ? "pov" : "selfie";
  const scene = match[2].trim();
  const cleaned = text
    .replace(/\[photo(?::(?:selfie|pov))?:\s*[^\]\n]+?\s*\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    cleaned,
    scene: scene.length > 0 ? scene : null,
    framing,
  };
}

export type {PhotoFraming};

// POV variant — first-person view of what the persona is looking at. No
// reference image is fed in (there's no identity to lock when the subject
// isn't visible).
export function buildChatPhotoScenePrompt(
  persona: PersonaContext,
  scene: string
): string {
  const subject = persona.age ?
    `${persona.age} year old ${GENDER_SUBJECT[persona.gender] ?? "person"}` :
    GENDER_SUBJECT[persona.gender] ?? "person";
  return [
    `A casual first-person phone snapshot from a ${subject}'s point of ` +
      "view — they held up their phone and shot what they're looking at " +
      "right now to send to a friend. Vibe: BeReal, iMessage between " +
      "friends, photo dump. Not Instagram, not magazine.",
    "",
    `Scene: ${scene}.`,
    "",
    "The photographer is NOT in frame except possibly a hand or fingers at " +
      "the bottom edge. No face, no torso, no mirror reflection of a person.",
    "",
    "Phone-camera look: wide-ish lens (24–28mm), auto-exposure, slightly " +
      "tilted and off-center. One dominant ambient light source (window, " +
      "lamp, restaurant pendant, screen glow) — never studio, never ring " +
      "light. Mild exposure imperfections are realistic.",
    "",
    "Forbidden: watermarks, text overlays, logos, tripod, selfie stick, " +
      "HDR over-processing, AI-typical 'overcooked' look.",
  ].join("\n");
}
