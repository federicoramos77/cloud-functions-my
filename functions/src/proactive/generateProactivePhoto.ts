import OpenAI from "openai";
import Replicate from "replicate";
import sharp from "sharp";
import * as logger from "firebase-functions/logger";
import {
  runReplicateImage,
  SensitiveContentError,
} from "../persona/personaImageGen.js";
import {CHAT_PHOTO_MODEL, CHAT_PHOTO_QUALITY} from "../persona/imageModel.js";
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
  /** Outfit text fed into the prompt's "Outfit (today): …" line. Resolved
   *  by `resolvePhotoOutfit` so a proactive ping and a chat selfie taken
   *  inside the same TTL window render the same clothes. */
  outfit: string;
  /** Optional same-bucket anchor image (data URI). When provided, the
   *  prompt switches to the two-reference variant so the image model matches
   *  the prior photo's clothing visually as well as via the outfit text. */
  outfitAnchorURI: string | null;
  uid: string;
}

/**
 * Generates a casual selfie-style chat-time photo for a proactive ping,
 * compresses it to webp at ~720px wide, and returns the bytes ready to
 * inline into the response doc.
 *
 * Reuses the chat callable's prompt builder + outfit-anchor flow so a
 * proactive ping at 10am and a chat selfie at 11am render the same
 * clothes (continuity), then the persona "changes" once the bucket's
 * TTL elapses (variety across the day and across days).
 *
 * Throws `ProactivePhotoTooLargeError` if the compressed bytes still
 * exceed `PROACTIVE_PHOTO_MAX_BYTES`. Throws `SensitiveContentError`
 * (re-thrown from `runReplicateImage`) if even the sanitized scene is
 * flagged. All other failures bubble as plain Errors.
 */
export async function generateProactivePhoto(
  args: GenerateProactivePhotoArgs
): Promise<Buffer> {
  const {
    replicate, openai, persona, referenceStoragePath,
    scene, outfit, outfitAnchorURI, uid,
  } = args;

  const referenceURI = await downloadPersonaReferenceAsDataURI(
    referenceStoragePath
  );
  const inputImages = outfitAnchorURI ?
    [referenceURI, outfitAnchorURI] :
    [referenceURI];
  const hasAnchor = outfitAnchorURI !== null;
  const baseOpts = {
    model: CHAT_PHOTO_MODEL,
    aspectRatio: "2:3" as const,
    quality: CHAT_PHOTO_QUALITY,
    inputImages,
    uid,
  };

  // Mirror generateChatPhoto's sanitize-retry: try the model-supplied
  // scene first, fall back to an OpenAI-rewritten safe variant once if
  // the image model flags it.
  let rawBytes: Buffer;
  try {
    rawBytes = await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoPrompt(persona, scene, outfit, hasAnchor),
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
      prompt: buildChatPhotoPrompt(persona, sanitizedScene, outfit, hasAnchor),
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
