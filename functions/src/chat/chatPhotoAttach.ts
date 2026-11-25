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
import {fingerprintPhoto, recordDistinctPhoto, RecentChatPhoto} from "./photoFingerprint.js";
import {CHAT_PHOTO_MODEL, CHAT_PHOTO_QUALITY} from "../persona/imageModel.js";
import {
  downloadPersonaReferenceAsDataURI,
  saveOutfitAnchor,
} from "../persona/personaReference.js";
import {sanitizeChatScene} from "../persona/personaPromptSanitizer.js";
import {
  buildChatPhotoPrompt,
  buildChatPhotoScenePrompt,
} from "./photoPrompt.js";
import {ChatPhotoIntent, PersonaContext} from "./types.js";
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
  intent: ChatPhotoIntent;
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
 * The caller publishes the matching caption, fallback or failure in the
 * terminal response update. Only accepted images count toward the daily quota.
 *
 * Side-effects: bumps `dailyImages[today]`, persists the new outfit
 * anchor (when freshly generated) to both Storage and the usage doc.
 */
export async function attachChatPhoto(args: AttachArgs): Promise<"attached" | "repeated" | "failed"> {
  const {uid, responseRef, usageRef, intent: {id: intentId, scene, framing}} = args;

  try {
    const {rawBytes, newAnchor} = await renderBytes(args);

    const compressed = await sharp(rawBytes)
      .resize({width: RESIZE_WIDTH, withoutEnlargement: true})
      .webp({quality: WEBP_QUALITY})
      .toBuffer();

    const encodedLength = Math.ceil(compressed.byteLength * 4 / 3);
    if (encodedLength > CHAT_PHOTO_MAX_ENCODED_BYTES) {
      logger.warn("attachChatPhoto: over size cap, marking failed", {
        uid, intentId, rawBytes: compressed.byteLength, encodedLength,
      });
      return "failed";
    }

    const photo = {...await fingerprintPhoto(compressed), responseId: responseRef.id, atMs: Date.now()};
    const image = {base64Image: compressed.toString("base64"), mimeType: "image/webp", intentId, framing, scene};
    // Concurrent turns must compare against the latest accepted image. The client
    // consumes image only once status is done, after the matching caption is ready.
    const accepted = await usageRef.firestore.runTransaction(async (tx) => {
      const usage = await tx.get(usageRef);
      const prior: RecentChatPhoto[] = usage.get("recentChatPhotos") ?? [];
      const recent = recordDistinctPhoto(prior, photo);
      if (!recent) return false;
      const payload: Record<string, unknown> = {recentChatPhotos: recent};
      if (!prior.some((entry) => entry.responseId === responseRef.id)) {
        payload.dailyImages = {[isoToday()]: FieldValue.increment(1)};
      }
      tx.set(usageRef, payload, {merge: true});
      tx.update(responseRef, {image, updatedAt: FieldValue.serverTimestamp()});
      return true;
    });
    if (!accepted) {
      logger.info("attachChatPhoto: withheld similar image", {uid, intentId});
      return "repeated";
    }

    if (newAnchor) {
      const {bucket, entry} = newAnchor;
      try {
        await saveOutfitAnchor({uid, bucket, bytes: compressed});
        await usageRef.set({outfitAnchors: {[bucket]: entry}}, {merge: true});
      } catch (err) {
        logger.warn("attachChatPhoto: outfitAnchor save failed", {
          uid, bucket, err: String(err),
        });
      }
    }
    logger.info("attachChatPhoto: complete", {
      uid, intentId, bytes: compressed.byteLength,
    });
    return "attached";
  } catch (err) {
    logger.error("attachChatPhoto: failed", {
      uid, intentId, err: String(err),
    });
    return "failed";
  }
}

interface RenderedBytes {
  rawBytes: Buffer;
  newAnchor?: {bucket: OutfitBucket; entry: OutfitAnchorEntry};
}

async function renderBytes(args: AttachArgs): Promise<RenderedBytes> {
  const {uid, personaDoc, persona, intent: {scene, framing}, openai, replicate, usageData} = args;

  if (framing === "pov") {
    const rawBytes = await runWithSanitizeRetry({
      uid, openai, replicate, scene,
      build: (s) => buildChatPhotoScenePrompt(persona, s),
      inputImages: undefined,
    });
    return {rawBytes};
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
  });

  return {
    rawBytes,
    newAnchor: resolved.newAnchorEntry ? {bucket: resolved.bucket, entry: resolved.newAnchorEntry} : undefined,
  };
}

async function runWithSanitizeRetry(args: {
  uid: string;
  openai: OpenAI;
  replicate: Replicate;
  scene: string;
  build: (scene: string) => string;
  inputImages: string[] | undefined;
}): Promise<Buffer> {
  const {uid, openai, replicate, scene, build, inputImages} = args;
  const baseOpts = {
    model: CHAT_PHOTO_MODEL,
    aspectRatio: "2:3" as const,
    quality: CHAT_PHOTO_QUALITY,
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
