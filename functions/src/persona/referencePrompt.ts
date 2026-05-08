import {Gender, PersonaInput} from "./types.js";

// The full reference-sheet prompt for `openai/gpt-image-2`. Constant scaffolding
// (layout, expression panels, photographic style) is fixed; only the descriptor
// header is user-driven. The output is the persona's internal visual blueprint
// — never shown to the user as-is, but fed back into later image-generation
// calls as `input_images` to lock identity.

const GENDER_SUBJECT: Record<Gender, string> = {
  woman: "woman",
  man: "man",
  nonbinary: "androgynous person",
};

export function buildReferencePrompt(input: PersonaInput): string {
  const subject = GENDER_SUBJECT[input.gender] ?? "person";
  const appearance = input.appearancePrompt.trim();
  const headerLine = `Character sheet of ${input.age} year old ${subject}, ${appearance}`;

  return [
    headerLine,
    "",
    "LAYOUT: organized character reference sheet with two sections.",
    "TOP SECTION - body turnaround: front view, 3/4 view, side profile,",
    "back view, full body T-pose, all with neutral relaxed face.",
    "",
    "BOTTOM SECTION - expression sheet, 8 separate close-up portrait panels",
    "in a 4x2 grid, each clearly labeled, same character same lighting, only the face changes:",
    "1. NEUTRAL - relaxed mouth closed, soft eyes, no tension",
    "2. HAPPY - wide genuine smile showing teeth, eyes crinkled at corners, raised cheeks",
    "3. LAUGHING - mouth open mid-laugh, head tilted slightly back, eyes nearly closed",
    "4. ANGRY - furrowed brows pulled down and together, tight pressed lips, intense glare",
    "5. SAD - inner eyebrows raised and pulled together, downturned mouth, glossy eyes",
    "6. SURPRISED - eyebrows raised high, eyes wide open, mouth open in O-shape",
    "7. SMIRKING - one corner of mouth pulled up, one eyebrow slightly raised, knowing look",
    "8. DISGUSTED - nose wrinkled, upper lip raised, eyebrows pulled down",
    "",
    "hyperrealistic photographic style, soft even studio lighting,",
    "muted earthy color palette with warm skin tones,",
    "neutral light grey background, model sheet layout,",
    "character design reference, orthographic views, consistent lighting across all panels,",
    "identical face structure across all expressions, same person same identity,",
    "high detail, professional character design, turnaround sheet",
  ].join("\n");
}
