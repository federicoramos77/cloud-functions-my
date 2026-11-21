// Persona sheets stay on gpt-image-2: Flare's own sheets drifted in identity.
// Chat photos use Flare, conditioned on the gpt-image-2 sheet.
// See docs/image-model-comparison.md (2026-11-20).
export const PERSONA_IMAGE_MODEL = "openai/gpt-image-2" as const;
export const CHAT_PHOTO_MODEL = "openai/gpt-image-2.6-flare" as const;
export const CHAT_PHOTO_QUALITY = "low" as const;

export type ImageModel = typeof PERSONA_IMAGE_MODEL | typeof CHAT_PHOTO_MODEL;
