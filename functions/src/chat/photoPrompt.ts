import {Gender} from "../persona/types.js";
import {PersonaContext} from "./types.js";

const GENDER_SUBJECT: Record<Gender, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "androgynous person",
};

/**
 * Builds the Replicate prompt for a chat-time photo. gpt-image-2 follows
 * imperative directives extremely well, so this prompt is dense and rigid:
 * photo-taking logic, identity lock, real-camera aesthetic, exclusions.
 *
 * The conceit is that the persona is sending a photo *they just took with
 * their phone*, so the image must obey real photo-taking logic: a person
 * can't take a photo of themselves while casually scrolling a different
 * phone. That's the most common generative failure mode (the "stock photo
 * of a woman holding a phone in her kitchen") and we forbid it explicitly.
 *
 * Identity (face, hair, skin tone, age) is locked by the reference image
 * fed in as `inputImages`; this prompt only describes context + photo
 * geometry + aesthetic.
 */
export function buildChatPhotoPrompt(
  persona: PersonaContext,
  scene: string
): string {
  const subject = persona.age ?
    `${persona.age} year old ${GENDER_SUBJECT[persona.gender] ?? "person"}` :
    GENDER_SUBJECT[persona.gender] ?? "person";
  return [
    `A casual, mundane phone snapshot of a ${subject} (the same exact ` +
      "person as in the reference image). Photo-dump quality, not content. " +
      "They grabbed their phone, took the shot in two seconds, and texted " +
      "it to a friend without thinking about how it looks.",
    "",
    "VIBE REFERENCE: BeReal, iMessage thread between friends, Snapchat " +
      "memory, casual photo dump. NOT: Instagram grid, dating-app primary, " +
      "magazine editorial, fashion lookbook, influencer post, Apple iPhone " +
      "marketing photo.",
    "",
    `Scene: ${scene}.`,
    "",
    "=== PHOTO-TAKING LOGIC ===",
    "This image is supposedly taken by the person in it. Pick exactly ONE of " +
      "these four framings, whichever fits the scene best, and obey it strictly:",
    "",
    "(a) FRONT-CAMERA SELFIE — subject's face and upper body close to the " +
      "lens (30-50cm subject distance). Mild wide-angle distortion typical " +
      "of a phone front camera (slight nose-forward effect, ears appear " +
      "smaller). The arm holding the phone may be visible at the bottom or " +
      "edge of the frame as a natural anchor. Eye contact with the lens is " +
      "optional.",
    "",
    "(b) MIRROR SELFIE — subject visible in a mirror, half or full body. " +
      "The phone IS visible in the mirror, held in front of the face or at " +
      "chest height, because that phone is the camera taking the picture. " +
      "Bathroom, bedroom, hallway, or gym mirror with realistic surroundings.",
    "",
    "(c) POV / NO-FACE — point-of-view from the subject's eyes. You see " +
      "their hands, their lap, food on the table, a pet, scenery, the view " +
      "out a window. Their face is NOT in frame. This is the persona showing " +
      "the user something they are looking at.",
    "",
    "(d) CANDID BY A FRIEND — the subject is doing the activity in the " +
      "scene, captured a moment ago by someone they are with. NO phone is " +
      "visible anywhere in the frame. Slight motion blur or imperfect " +
      "timing is fine.",
    "",
    "=== HARD RULES — VIOLATIONS RUIN THE ILLUSION ===",
    "- NEVER show the subject holding, scrolling, or looking at a phone " +
      "unless the phone IS the camera (framings a or b only).",
    "- A person sitting in a kitchen, on a couch, or in bed casually using " +
      "their phone is FORBIDDEN here, because that phone would have to be " +
      "the one taking this picture — a physical impossibility.",
    "- No second phone, no laptop with the subject's face on screen, no " +
      "tripod or selfie-stick (this is a real instant phone snap, not a vlog).",
    "",
    "=== IDENTITY LOCK (treat the reference image as ground truth) ===",
    "- Face structure, jawline, nose shape, eye shape, lip shape: identical " +
      "to the reference.",
    "- Hair: identical color, length, texture, style.",
    "- Eyes: identical color.",
    "- Skin: identical tone and undertone, including any visible freckles, " +
      "moles, or birthmarks present in the reference.",
    "- Apparent age: identical.",
    "- Body type and build: identical.",
    "- Do NOT 'improve' the face. Match the reference's natural asymmetries " +
      "and imperfections precisely.",
    "",
    "=== CAMERA AND LENS ===",
    "- Auto-everything, two-second capture. Looks like 80% of someone's " +
      "camera roll, not the 1% that gets posted.",
    "- Wide-ish phone lens (24-28mm equivalent). Mild barrel distortion " +
      "at the frame edges, especially on selfies. Slight on-device " +
      "sharpening, faint digital noise in shadows.",
    "- Flat, normal phone-camera look. No portrait-lens compression, no " +
      "cinematic feel, no DSLR vibe.",
    "",
    "=== LIGHTING ===",
    "- Exactly ONE dominant ambient source: window daylight, overcast sky, " +
      "interior tungsten, restaurant pendant, candlelight, screen glow. " +
      "Whatever fits the scene.",
    "- Mixed color temperatures are realistic and welcome (warm interior + " +
      "cool window light combine like real life).",
    "- NEVER softbox, NEVER ring light unless explicitly part of the scene, " +
      "NEVER three-point studio lighting (key + fill + rim).",
    "- Exposure imperfect: a slight blown highlight on a window, slight " +
      "muddy shadow under a chin or in a corner. Real phone auto-exposure.",
    "- White balance slightly off in the way phone auto-WB lands.",
    "",
    "=== COMPOSITION ===",
    "- Slightly off-center, slightly tilted, slightly handheld. NOT planned, " +
      "NOT centered, NOT magazine-grade.",
    "- Head can be cropped at the top, an arm can run off-frame, a corner " +
      "can be empty. This is a real instant capture.",
    "- Rule-of-thirds violations are FINE.",
    "- One genuine moment, not a posed sequence.",
    "",
    "=== SKIN, FACE, HAIR, OUTFIT REALISM ===",
    "- Visible skin texture: pores, faint fine lines, normal asymmetry, " +
      "mild eye bags if present in reference. NO smoothing, NO airbrushing, " +
      "NO beauty filter.",
    "- Hair has individual flyaways and natural strand variation. Not " +
      "every-strand-perfect.",
    "- Eyes have natural moisture, faint redness in the sclera, normal " +
      "tear line. NOT glistening glamour-shot eyes.",
    "- Outfit appropriate for the scene: simple, lived-in, slightly " +
      "wrinkled. NO fashion-shoot styling, NO color-coordinated outfits.",
    "",
    "=== ENVIRONMENT ===",
    "- Real, lived-in backgrounds. A coffee mug, a charger cable, a folded " +
      "blanket, a half-read book, a dish in the sink — small mundane " +
      "details that signal a real space.",
    "- Architecture and furniture consistent with the scene's location and " +
      "the subject's apparent life.",
    "- People in the background may be partially visible, slightly out of " +
      "focus, or blurry from movement.",
    "",
    "=== FAILURE STATE ===",
    "If the result could plausibly enter a community photography contest, " +
      "you have FAILED. Target a forgettable photo — the kind a user would " +
      "swipe past in their iMessage thread without lingering. Aim DOWN.",
    "",
    "=== HARD EXCLUSIONS ===",
    "- No studio lighting of any kind.",
    "- No magazine-cover composition or symmetry.",
    "- No model pose (hand on hip, exaggerated smile, body angled for camera).",
    "- No plastic skin, no glass-smooth texture, no perfect symmetry.",
    "- No stock-photo lifestyle clichés.",
    "- No watermarks, no text overlays, no logos, no captions, no Getty/" +
      "Shutterstock signatures.",
    "- No multiple identical-looking people in the background.",
    "- No HDR over-processing, no AI-typical 'overcooked' look.",
    "",
    "Output: a single photorealistic image that could pass as a real " +
      "iPhone photo just texted from one friend to another.",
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

/**
 * Builds the Replicate prompt for a chat-time POV photo — first-person
 * view of what the persona is looking at, with no body parts (except
 * possibly a hand at the bottom edge) in frame. No reference image is
 * fed in: there's no identity to lock when the subject isn't visible.
 *
 * Drops the IDENTITY LOCK and the (a)/(b)/(d) framings from the selfie
 * prompt, keeps the rest of the camera/lighting/composition discipline.
 */
export function buildChatPhotoScenePrompt(
  persona: PersonaContext,
  scene: string
): string {
  const subject = persona.age ?
    `${persona.age} year old ${GENDER_SUBJECT[persona.gender] ?? "person"}` :
    GENDER_SUBJECT[persona.gender] ?? "person";
  return [
    `A casual, mundane first-person phone snapshot from the perspective of a ${subject}. ` +
      "They held up their phone and took a quick shot of what they're looking at right now to send to a friend. " +
      "The photographer is NOT in frame except possibly their hand holding something at the bottom edge.",
    "",
    "VIBE REFERENCE: BeReal, iMessage thread between friends, Snapchat memory, casual photo dump. " +
      "NOT: Instagram grid, magazine editorial, fashion lookbook, influencer post.",
    "",
    `Scene: ${scene}.`,
    "",
    "=== HARD RULES — VIOLATIONS RUIN THE ILLUSION ===",
    "- The photographer is NOT visible. No face, no full body, no torso — at most their hand " +
      "or fingers holding an object near the bottom edge of the frame.",
    "- No mirror reflections of a person.",
    "- No second phone, no laptop with a person's face on screen, no tripod or selfie-stick.",
    "",
    "=== CAMERA AND LENS ===",
    "- Auto-everything, two-second capture. Looks like 80% of someone's camera roll.",
    "- Wide-ish phone lens (24-28mm equivalent). Mild barrel distortion at the frame edges. " +
      "Slight on-device sharpening, faint digital noise in shadows.",
    "- Flat, normal phone-camera look. No portrait-lens compression, no cinematic feel.",
    "",
    "=== LIGHTING ===",
    "- Exactly ONE dominant ambient source: window daylight, overcast sky, interior tungsten, " +
      "restaurant pendant, candlelight, screen glow. Whatever fits the scene.",
    "- Mixed color temperatures are realistic and welcome.",
    "- NEVER softbox, NEVER ring light unless explicitly part of the scene, NEVER three-point studio lighting.",
    "- Exposure imperfect: slight blown highlight or muddy shadow. Real phone auto-exposure.",
    "",
    "=== COMPOSITION ===",
    "- Slightly off-center, slightly tilted, slightly handheld. NOT planned, NOT magazine-grade.",
    "- Edges of objects can be cropped, a corner can be empty. Real instant capture.",
    "- One genuine moment.",
    "",
    "=== ENVIRONMENT ===",
    "- Real, lived-in backgrounds. Mundane details that signal a real space.",
    "- Architecture and furniture consistent with the scene's location.",
    "",
    "=== FAILURE STATE ===",
    "If the result could plausibly enter a community photography contest, you have FAILED. " +
      "Target a forgettable photo — the kind a user would swipe past in their iMessage thread.",
    "",
    "=== HARD EXCLUSIONS ===",
    "- No studio lighting of any kind.",
    "- No watermarks, no text overlays, no logos, no captions.",
    "- No HDR over-processing, no AI-typical 'overcooked' look.",
    "- No human face or body of any subject — even bystanders should be partially out of frame, " +
      "blurred, or absent unless the scene specifically calls for them.",
    "",
    "Output: a single photorealistic image that could pass as a real iPhone POV photo just texted from one friend to another.",
  ].join("\n");
}
