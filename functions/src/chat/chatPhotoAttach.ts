import OpenAI from "openai";
import Replicate from "replicate";
import sharp from "sharp";
import * as logger from "firebase-functions/logger";
import {FieldValue} from "firebase-admin/firestore";
import type {DocumentReference} from "firebase-admin/firestore";
import {
  runReplicateImage,
  SensitiveContentError,
} from "../persona/personaImageGen.js";
import {CHAT_PHOTO_MODEL} from "../persona/imageModel.js";
import {
  downloadPersonaReferenceAsDataURI,
  saveOutfitAnchor,
} from "../persona/personaReference.js";
import {sanitizeChatScene} from "../persona/personaPromptSanitizer.js";
import {
  buildChatPhotoPrompt,
  buildChatPhotoScenePrompt,
} from "./photoPrompt.js";
import type {PhotoFraming} from "./photoPrompt.js";
import {PersonaContext} from "./types.js";
import {PersonaDoc} from "../persona/types.js";
import {
  loadOrBackfillWardrobe,
  resolvePhotoOutfit,
} from "./resolvePhotoOutfit.js";
import {
  isoToday,
  OutfitAnchorEntry,
  OutfitAnchorMap,
  OutfitBucket,
} from "./usage.js";

// Cap on the base64-encoded payload that lands in the response doc.
// Firestore's hard limit is 1 MB per doc; base64 inflates raw bytes by ~33%,
// so an 800 KB raw buffer becomes ~1.07 MB encoded and overflows. We compare
// against `encodedLength = ceil(rawBytes * 4 / 3)` and target ~900 KB
// encoded to leave headroom for the other doc fields.
const CHAT_PHOTO_MAX_ENCODED_BYTES = 900_000;

// Resize target — chat bubble renders ~320pt wide; 720px is 3x retina with
// headroom. Going larger just bloats the payload without visible gain.
const RESIZE_WIDTH = 720;
const WEBP_QUALITY = 75;

interface AttachArgs {
  uid: string;
  responseRef: DocumentReference;
  usageRef: DocumentReference;
  usageData: {
    outfitAnchors?: OutfitAnchorMap;
  };
  personaDoc: PersonaDoc;
  persona: PersonaContext;
  intentId: string;
  scene: string;
  framing: PhotoFraming;
  openai: OpenAI;
  replicate: Replicate;
}

/**
 * Generate the chat-time photo for an in-flight chat turn and write the
 * compressed bytes onto `chatResponses/{responseId}.image`. Mirrors the
 * proactive flow's photo-attach pattern so iOS receives the image via
 * Firestore listener — durable across app backgrounding and force-kill,
 * unlike the legacy HTTPS-callable path that lost bytes when the client
 * connection dropped mid-call.
 *
 * Failure modes (model error, oversize, sensitive content) degrade the
 * doc to `imageFailed: true` so the listener surfaces a `.photoFailed`
 * instead of waiting forever.
 *
 * Side-effects: bumps `dailyImages[today]`, persists the new outfit
 * anchor (when freshly generated) to both Storage and the usage doc.
 */
export async function attachChatPhoto(args: AttachArgs): Promise<void> {
  const {
    uid, responseRef, usageRef, usageData, personaDoc, persona,
    intentId, scene, framing, openai, replicate,
  } = args;

  try {
    const bytes = await renderBytes({
      uid, personaDoc, persona, scene, framing, openai, replicate, usageData,
    });

    const compressed = await sharp(bytes.rawBytes)
      .resize({width: RESIZE_WIDTH, withoutEnlargement: true})
      .webp({quality: WEBP_QUALITY})
      .toBuffer();

    const encodedLength = Math.ceil(compressed.byteLength * 4 / 3);
    if (encodedLength > CHAT_PHOTO_MAX_ENCODED_BYTES) {
      logger.warn("attachChatPhoto: over size cap, marking failed", {
        uid, intentId, rawBytes: compressed.byteLength, encodedLength,
      });
      await markFailed(responseRef);
      return;
    }

    // Save the anchor BEFORE updating the response doc so a successful
    // save means the next chat selfie can reuse it. Best-effort — a save
    // failure means the next photo regenerates from scratch, never blocks
    // delivery of the photo we already have ready to ship.
    let pendingAnchor: {bucket: OutfitBucket; entry: OutfitAnchorEntry} | null = null;
    if (bytes.newAnchorBucket && bytes.newAnchorEntry) {
      try {
        await saveOutfitAnchor({
          uid,
          bucket: bytes.newAnchorBucket,
          bytes: compressed,
        });
        pendingAnchor = {
          bucket: bytes.newAnchorBucket,
          entry: bytes.newAnchorEntry,
        };
        logger.info("attachChatPhoto: outfitAnchor saved", {
          uid, bucket: bytes.newAnchorBucket,
        });
      } catch (err) {
        logger.warn("attachChatPhoto: outfitAnchor save failed", {
          uid, bucket: bytes.newAnchorBucket, err: String(err),
        });
      }
    }

    const today = isoToday();
    const usagePayload: Record<string, unknown> = {
      dailyImages: {[today]: FieldValue.increment(1)},
    };
    if (pendingAnchor) {
      usagePayload.outfitAnchors = {[pendingAnchor.bucket]: pendingAnchor.entry};
    }

    await Promise.all([
      responseRef.update({
        image: {
          base64Image: compressed.toString("base64"),
          mimeType: "image/webp",
          intentId,
          framing,
          scene,
        },
        updatedAt: FieldValue.serverTimestamp(),
      }),
      usageRef.set(usagePayload, {merge: true}).catch((err) => {
        logger.warn("attachChatPhoto: usage update failed", {
          uid, intentId, err: String(err),
        });
      }),
    ]);
    logger.info("attachChatPhoto: complete", {
      uid, intentId, bytes: compressed.byteLength,
    });
  } catch (err) {
    logger.error("attachChatPhoto: failed", {
      uid, intentId, err: String(err),
    });
    await markFailed(responseRef);
  }
}

interface RenderedBytes {
  rawBytes: Buffer;
  newAnchorBucket: OutfitBucket | null;
  newAnchorEntry: OutfitAnchorEntry | null;
}

async function renderBytes(args: {
  uid: string;
  personaDoc: PersonaDoc;
  persona: PersonaContext;
  scene: string;
  framing: PhotoFraming;
  openai: OpenAI;
  replicate: Replicate;
  usageData: {outfitAnchors?: OutfitAnchorMap};
}): Promise<RenderedBytes> {
  const {
    uid, personaDoc, persona, scene, framing, openai, replicate, usageData,
  } = args;

  if (framing === "pov") {
    const rawBytes = await runWithSanitizeRetry({
      uid, openai, replicate, scene,
      build: (s) => buildChatPhotoScenePrompt(persona, s),
      inputImages: undefined,
      quality: "medium",
    });
    return {rawBytes, newAnchorBucket: null, newAnchorEntry: null};
  }

  if (!personaDoc.referenceStoragePath) {
    throw new Error("persona reference not found");
  }
  const [referenceURI, wardrobe] = await Promise.all([
    downloadPersonaReferenceAsDataURI(personaDoc.referenceStoragePath),
    loadOrBackfillWardrobe({uid, personaDoc, openai}),
  ]);
  const resolved = await resolvePhotoOutfit({
    uid,
    openai,
    personaDoc,
    wardrobe,
    scene,
    nowMs: Date.now(),
    outfitAnchors: usageData.outfitAnchors,
  });

  const inputImages = resolved.anchorURI ?
    [referenceURI, resolved.anchorURI] :
    [referenceURI];
  const hasAnchor = resolved.anchorURI !== null;

  const rawBytes = await runWithSanitizeRetry({
    uid, openai, replicate, scene,
    build: (s) => buildChatPhotoPrompt(persona, s, resolved.outfit, hasAnchor),
    inputImages,
    quality: "low",
  });

  return {
    rawBytes,
    newAnchorBucket: resolved.newAnchorEntry ? resolved.bucket : null,
    newAnchorEntry: resolved.newAnchorEntry,
  };
}

async function runWithSanitizeRetry(args: {
  uid: string;
  openai: OpenAI;
  replicate: Replicate;
  scene: string;
  build: (scene: string) => string;
  inputImages: string[] | undefined;
  quality: "low" | "medium";
}): Promise<Buffer> {
  const {uid, openai, replicate, scene, build, inputImages, quality} = args;
  const baseOpts = {
    model: CHAT_PHOTO_MODEL,
    aspectRatio: "2:3" as const,
    quality,
    inputImages,
    uid,
  };
  try {
    return await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: build(scene),
    });
  } catch (err) {
    if (!(err instanceof SensitiveContentError)) throw err;
    logger.warn("attachChatPhoto: scene flagged, sanitizing", {uid});
    const sanitized = await sanitizeChatScene({original: scene, openai, uid});
    return await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: build(sanitized),
    });
  }
}

async function markFailed(responseRef: DocumentReference): Promise<void> {
  await responseRef
    .update({imageFailed: true, updatedAt: FieldValue.serverTimestamp()})
    .catch((err) => {
      logger.warn("attachChatPhoto: imageFailed write failed", {
        err: String(err),
      });
    });
}
