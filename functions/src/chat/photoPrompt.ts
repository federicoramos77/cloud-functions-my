import {Gender} from "../persona/types.js";
import {PersonaContext} from "./types.js";

const GENDER_SUBJECT: Record<Gender, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "androgynous person",
};

// Builds the Replicate prompt for a chat-time photo. Identity (face, hair,
// skin tone, age) is locked by the reference image fed in as `inputImages`,
// so this prompt focuses on framing, scene, the specific outfit for the day,
// and a casual phone-camera look. The outfit is sourced from the persona's
// wardrobe (daily pick, or scene override) — see `generateChatPhoto` and
// `dailyOutfit.ts`.
//
// `hasOutfitAnchor` is set when the caller is also feeding a second image
// (a prior chat photo from earlier today, same outfit bucket) so the model
// can match the clothing visually instead of re-interpreting the outfit
// text from scratch. The reference-image-roles block below differs in that
// case to spell out which image governs identity vs. clothing.
export function buildChatPhotoPrompt(
  persona: PersonaContext,
  scene: string,
  outfit: string,
  hasOutfitAnchor = false
): string {
  const subject = persona.age ?
    `${persona.age} year old ${GENDER_SUBJECT[persona.gender] ?? "person"}` :
    GENDER_SUBJECT[persona.gender] ?? "person";
  const referenceRolesBlock = hasOutfitAnchor ?
    "Two reference images are attached. Image 1 is the identity reference: " +
      "use it as the SOLE source of truth for face, hair, skin tone, " +
      "freckles, eye color, age, and build. Ignore its clothing. Image 2 " +
      "is the outfit reference: a photo of the same person earlier today. " +
      "Match the exact garments, colors, materials, fit, and silhouette of " +
      "Image 2's clothing as closely as you can. Ignore Image 2's face, " +
      "pose, framing, lighting, and background — only the outfit transfers. " +
      "If Image 1 and Image 2 disagree about hair length, skin tone, or " +
      "body, Image 1 wins; if they disagree about clothing, Image 2 wins. " +
      "The Outfit text above is a description of what Image 2 already shows." :
    "The reference image is the SOLE source of truth for face, hair, skin " +
      "tone, freckles, eye color, age, and build. It is NOT the source of " +
      "truth for clothing. Ignore the clothes in the reference image; the " +
      "persona is wearing the Outfit described above, not what they wear " +
      "in the reference.";
  return [
    `A casual phone snapshot of a ${subject} — the same exact person as in ` +
      "the reference image — taken just now and texted to a friend. Vibe: " +
      "BeReal, iMessage between friends, photo dump. Not Instagram, not " +
      "magazine, not fashion shoot.",
    "",
    `Scene: ${scene}.`,
    "",
    `Outfit (today): ${outfit}.`,
    "",
    referenceRolesBlock,
    "",
    "Use the camera position, subject, action and distance specified in the scene. " +
      "Compose a new shot even when the earlier outfit photo is attached. " +
      "If the scene leaves framing open, pick one of these:",
    "- selfie: front camera, face and upper body close to the lens, mild " +
      "wide-angle distortion, the arm holding the phone may peek into frame.",
    "- mirror selfie: subject visible in a mirror with the phone held in " +
      "front of them — the phone IS the camera taking this picture.",
    "- candid: subject doing the activity, captured a moment ago by a " +
      "friend they're with. No phone in frame.",
    "If a phone is visible at all, it must be the camera taking the photo — " +
      "never the subject scrolling a separate phone.",
    "",
    "The photo should look like it was taken on a modern phone with a " +
      "wide-ish lens around 24-28mm, auto-exposure, slightly tilted and " +
      "off-center. Skin shows real texture and pores, with the kind of small " +
      "imperfections any unedited phone photo has. The hair is sharp and " +
      "clearly in focus, matching the length, color, and style from the " +
      "reference image. The whole frame is in deep focus — both the face " +
      "and the hair stay crisp, and the background does not blur into a " +
      "shallow depth-of-field haze that softens the hair edges. Lighting " +
      "comes from a single ambient source like a window, a lamp, a pendant, " +
      "or the glow of a screen.",
    "",
    "There are no watermarks, captions, text overlays, or logos anywhere in " +
      "the image. The subject is not posing for a camera and the photo is " +
      "not beauty-filtered or smoothed. Nothing about it should suggest a " +
      "tripod, a selfie stick, HDR processing, or a polished editorial look.",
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

export type DressCode = "gym" | "beach" | "swim" | "formal" | "sleep";

// Order matters: swim before beach so a "pool at the beach" goes to swim.
// All matchers use word boundaries to avoid "shoreline" → beach,
// "runner-up" → gym, etc.
const SCENE_RULES: ReadonlyArray<{code: DressCode; pattern: RegExp}> = [
  {
    code: "swim",
    pattern: /\b(pool|swimming|swimsuit|bikini|trunks)\b/i,
  },
  {
    code: "beach",
    pattern: /\b(beach|ocean|shore|boardwalk)\b/i,
  },
  {
    code: "gym",
    pattern: /\b(gym|workout|lifting|yoga|run|running|jog|jogging|hike|hiking)\b/i,
  },
  {
    code: "formal",
    pattern: /\b(wedding|gala|formal|black tie|ceremony|fancy dinner)\b/i,
  },
];

// Sleep is two-condition. "Pajamas"/"pjs" alone always matches; otherwise the
// scene needs both "in bed" AND one of {morning, just woke, sleep, tired}.
const SLEEP_PJ_PATTERN = /\b(pajamas|pjs)\b/i;
const SLEEP_IN_BED_PATTERN = /\bin bed\b/i;
const SLEEP_DROWSY_PATTERN = /\b(morning|just woke|sleep|tired)\b/i;

/**
 * Returns the dress-code key for the given scene, or `null` if no scene
 * rule matches and the daily outfit should be used.
 *
 * Pure, deterministic, no LLM call.
 */
export function classifyScene(scene: string): DressCode | null {
  for (const {code, pattern} of SCENE_RULES) {
    if (pattern.test(scene)) return code;
  }
  if (SLEEP_PJ_PATTERN.test(scene)) return "sleep";
  if (SLEEP_IN_BED_PATTERN.test(scene) && SLEEP_DROWSY_PATTERN.test(scene)) {
    return "sleep";
  }
  return null;
}
