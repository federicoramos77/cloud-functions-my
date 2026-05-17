import OpenAI from "openai";
import Replicate from "replicate";
import sharp from "sharp";
import * as logger from "firebase-functions/logger";
import {
  runReplicateImage,
  SensitiveContentError,
} from "../persona/personaImageGen.js";
import {downloadPersonaReferenceAsDataURI} from "../persona/personaReference.js";
import {sanitizeChatScene} from "../persona/personaPromptSanitizer.js";
import {buildChatPhotoPrompt} from "../chat/photoPrompt.js";
import {PersonaContext} from "../chat/types.js";

// Target shipping size for the inline base64 payload inside the response
// doc. webp q75 at 720×1080 lands well below this for natural photos;
// images that still exceed it after compression are dropped (caller logs
// and ships text-only) to stay inside the 1MB Firestore doc cap.
export const PROACTIVE_PHOTO_MAX_BYTES = 800_000;

// Resize target: chat bubble is ~320pt wide; 720px covers 3x retina with
// headroom. Going larger just bloats the payload without visible gain.
const RESIZE_WIDTH = 720;
const WEBP_QUALITY = 75;

export class ProactivePhotoTooLargeError extends Error {
  constructor(public readonly bytes: number) {
    super(`Compressed photo is ${bytes} bytes; over cap.`);
    this.name = "ProactivePhotoTooLargeError";
  }
}

export interface GenerateProactivePhotoArgs {
  replicate: Replicate;
  openai: OpenAI;
  persona: PersonaContext;
  /** Storage path of the persona's reference sheet. Required — no
   *  reference means no identity lock, which produces a stranger. */
  referenceStoragePath: string;
  scene: string;
  uid: string;
}

/**
 * Generates a casual selfie-style chat-time photo for a proactive ping,
 * compresses it to webp at ~720px wide, and returns the bytes ready to
 * inline into the response doc.
 *
 * Reuses the chat callable's prompt builder (`buildChatPhotoPrompt`) but
 * skips the outfit-anchor and daily-outfit machinery — proactive pings
 * are spaced hours apart, so cross-photo outfit continuity matters less
 * than keeping the cron's hot path narrow.
 *
 * Throws `ProactivePhotoTooLargeError` if the compressed bytes still
 * exceed `PROACTIVE_PHOTO_MAX_BYTES`. Throws `SensitiveContentError`
 * (re-thrown from `runReplicateImage`) if even the sanitized scene is
 * flagged. All other failures bubble as plain Errors.
 */
export async function generateProactivePhoto(
  args: GenerateProactivePhotoArgs
): Promise<Buffer> {
  const {replicate, openai, persona, referenceStoragePath, scene, uid} = args;

  const referenceURI = await downloadPersonaReferenceAsDataURI(
    referenceStoragePath
  );
  const baseOpts = {
    aspectRatio: "2:3" as const,
    quality: "low" as const,
    inputImages: [referenceURI],
    uid,
  };

  // Mirror generateChatPhoto's sanitize-retry: try the model-supplied
  // scene first, fall back to an OpenAI-rewritten safe variant once if
  // gpt-image-2 flags it.
  let rawBytes: Buffer;
  try {
    rawBytes = await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoPrompt(persona, scene, "casual everyday clothes", false),
    });
  } catch (err) {
    if (!(err instanceof SensitiveContentError)) throw err;
    logger.warn("generateProactivePhoto: scene flagged, sanitizing", {uid});
    const sanitizedScene = await sanitizeChatScene({
      original: scene,
      openai,
      uid,
    });
    rawBytes = await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoPrompt(persona, sanitizedScene, "casual everyday clothes", false),
    });
  }

  const compressed = await sharp(rawBytes)
    .resize({width: RESIZE_WIDTH, withoutEnlargement: true})
    .webp({quality: WEBP_QUALITY})
    .toBuffer();

  if (compressed.byteLength > PROACTIVE_PHOTO_MAX_BYTES) {
    throw new ProactivePhotoTooLargeError(compressed.byteLength);
  }

  logger.info("generateProactivePhoto: complete", {
    uid,
    rawBytes: rawBytes.byteLength,
    shippingBytes: compressed.byteLength,
  });

  return compressed;
}
