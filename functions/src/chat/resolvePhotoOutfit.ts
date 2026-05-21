import * as logger from "firebase-functions/logger";
import {getFirestore} from "firebase-admin/firestore";
import OpenAI from "openai";

import {
  isoTodayInZone,
  isAnchorFresh,
  OutfitAnchorEntry,
  OutfitAnchorMap,
  OutfitBucket,
} from "./usage.js";
import {classifyScene, DressCode} from "./photoPrompt.js";
import {pickCurrentOutfit} from "./dailyOutfit.js";
import {
  downloadOutfitAnchorAsDataURI,
  outfitAnchorPath,
} from "../persona/personaReference.js";
import {generateWardrobe} from "../persona/generateWardrobe.js";
import {currentLocalHour} from "../proactive/lifeClockOps.js";
import {PersonaDoc, PersonaWardrobe} from "../persona/types.js";

/** Last-resort outfit text when wardrobe generation has failed for this
 *  persona — keeps the photo shipping without a meaningful outfit cue. */
const FALLBACK_OUTFIT = "casual everyday clothes";

/**
 * Pulls the wardrobe off the persona doc. If it's missing (legacy persona
 * created before this field existed), generates one inline and writes it
 * back. On any backfill failure, returns `null` and the caller falls back
 * to a generic outfit string.
 */
export async function loadOrBackfillWardrobe(args: {
  uid: string;
  personaDoc: PersonaDoc;
  openai: OpenAI;
}): Promise<PersonaWardrobe | null> {
  const {uid, personaDoc, openai} = args;
  if (personaDoc.wardrobe) return personaDoc.wardrobe;

  try {
    const wardrobe = await generateWardrobe({
      input: {
        displayName: personaDoc.displayName,
        relationship: personaDoc.relationship,
        age: personaDoc.age,
        gender: personaDoc.gender,
        personalityTraits: personaDoc.personalityTraits,
        interests: personaDoc.interests,
        textingStyle: personaDoc.textingStyle,
        textingFrequency: personaDoc.textingFrequency,
        appearancePrompt: personaDoc.appearancePrompt,
        userTimezone: personaDoc.timezone ?? "UTC",
      },
      uid,
      openai,
    });
    await getFirestore()
      .doc(`users/${uid}/persona/main`)
      .set({wardrobe}, {merge: true});
    logger.info("wardrobeBackfill: complete", {uid});
    return wardrobe;
  } catch (err) {
    logger.warn("wardrobeBackfill: failed", {uid, err: String(err)});
    return null;
  }
}

export interface ResolvedPhotoOutfit {
  /** Outfit text fed into the photo prompt's "Outfit (today): ..." line. */
  outfit: string;
  /** Which bucket the scene fell into ("default" or a dress-code bucket). */
  bucket: OutfitBucket;
  /** Anchor image URI if a fresh same-bucket anchor exists; else null. */
  anchorURI: string | null;
  /**
   * When the caller did NOT have a fresh anchor and just generated a new
   * outfit (default bucket) or reused the wardrobe's scene outfit, the new
   * anchor entry to persist after the photo bytes are saved to Storage.
   * Null means no usage write is needed (the existing entry is still fresh).
   */
  newAnchorEntry: OutfitAnchorEntry | null;
}

/**
 * Resolves the outfit text + visual anchor for one photo. Shared between
 * the chat callable and the proactive cron so both surfaces see the same
 * outfit at the same time — a proactive ping at 10am and a chat selfie at
 * 11am will render the same clothes, then the persona "changes" once the
 * default bucket's TTL elapses.
 *
 * Read-only: never writes Firestore or Storage. The caller persists
 * `newAnchorEntry` (when non-null) AFTER the photo bytes are saved to
 * Storage via `saveOutfitAnchor`, so a partial failure leaves the world
 * consistent (either both updated or both untouched).
 */
export async function resolvePhotoOutfit(args: {
  uid: string;
  openai: OpenAI;
  personaDoc: PersonaDoc;
  wardrobe: PersonaWardrobe | null;
  scene: string;
  /** Wall-clock now in ms. Parameterised so tests can pin it. */
  nowMs: number;
  outfitAnchors: OutfitAnchorMap | undefined;
}): Promise<ResolvedPhotoOutfit> {
  const {uid, openai, personaDoc, wardrobe, scene, nowMs, outfitAnchors} = args;

  const sceneCode = classifyScene(scene);
  const bucket: OutfitBucket = sceneCode ?? "default";
  const existing = outfitAnchors?.[bucket];

  if (isAnchorFresh(existing, bucket, nowMs) && existing) {
    const anchorURI = await downloadOutfitAnchorAsDataURI(
      outfitAnchorPath(uid, bucket)
    );
    if (anchorURI) {
      logger.info("resolvePhotoOutfit: anchor hit", {uid, bucket});
      return {
        outfit: existing.outfit,
        bucket,
        anchorURI,
        newAnchorEntry: null,
      };
    }
    // Storage object went missing (manual delete, regenerate, etc.). Treat
    // as expired so we regenerate and re-save below.
    logger.info("resolvePhotoOutfit: usage fresh but storage missing", {
      uid, bucket,
    });
  }

  const outfit = await pickFreshOutfit({
    uid, openai, personaDoc, wardrobe, sceneCode, nowMs,
  });

  return {
    outfit,
    bucket,
    anchorURI: null,
    newAnchorEntry: {savedAtMs: nowMs, outfit},
  };
}

async function pickFreshOutfit(args: {
  uid: string;
  openai: OpenAI;
  personaDoc: PersonaDoc;
  wardrobe: PersonaWardrobe | null;
  sceneCode: DressCode | null;
  nowMs: number;
}): Promise<string> {
  const {uid, openai, personaDoc, wardrobe, sceneCode, nowMs} = args;
  if (!wardrobe) return FALLBACK_OUTFIT;
  if (sceneCode) return wardrobe.sceneOutfits[sceneCode] || FALLBACK_OUTFIT;

  const tz = personaDoc.timezone ?? "UTC";
  const instant = new Date(nowMs);
  return pickCurrentOutfit({
    openai,
    wardrobe,
    personaToday: isoTodayInZone(tz, instant),
    personaLocalHour: currentLocalHour(nowMs, tz),
    uid,
  });
}
