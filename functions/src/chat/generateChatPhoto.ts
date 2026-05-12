import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {FieldValue, getFirestore} from "firebase-admin/firestore";
import OpenAI from "openai";
import Replicate from "replicate";
import {GenerateChatPhotoResponse, PersonaContext} from "./types.js";
import {
  Gender,
  GENDERS,
  PersonaDoc,
  PersonaWardrobe,
} from "../persona/types.js";
import {
  makeReplicateClient,
  runReplicateImage,
  SensitiveContentError,
} from "../persona/personaImageGen.js";
import {
  downloadOutfitAnchorAsDataURI,
  downloadPersonaReferenceAsDataURI,
  outfitAnchorPath,
  saveOutfitAnchor,
} from "../persona/personaReference.js";
import {sanitizeChatScene} from "../persona/personaPromptSanitizer.js";
import {buildChatPhotoPrompt, buildChatPhotoScenePrompt, classifyScene} from "./photoPrompt.js";
import {
  DAILY_IMAGE_CAP,
  DailyOutfitCache,
  isoToday,
  isoTodayInZone,
  OutfitBucket,
} from "./usage.js";
import {pickDailyOutfit} from "./dailyOutfit.js";
import {generateWardrobe} from "../persona/generateWardrobe.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

// Same as `generateChatPhotoWithSanitizeRetry` but for the POV path —
// no reference image is attached because the persona's body is not in
// frame, so there's no identity to lock.
async function generateChatScenePhotoWithSanitizeRetry(args: {
  replicate: Replicate;
  openai: OpenAI;
  persona: PersonaContext;
  scene: string;
  uid: string;
}): Promise<Buffer> {
  const {replicate, openai, persona, scene, uid} = args;
  const baseOpts = {
    aspectRatio: "2:3" as const,
    quality: "medium" as const,
    uid,
  };
  try {
    return await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoScenePrompt(persona, scene),
    });
  } catch (err) {
    if (!(err instanceof SensitiveContentError)) throw err;
    logger.warn("generateChatPhoto: scene flagged (pov), sanitizing", {uid});
    const sanitizedScene = await sanitizeChatScene({
      original: scene,
      openai,
      uid,
    });
    return await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoScenePrompt(persona, sanitizedScene),
    });
  }
}

/**
 * Pulls the wardrobe off the persona doc. If it's missing (legacy
 * persona created before this field existed), generates one inline and
 * writes it back. On any backfill failure, returns `null` and the
 * caller skips the outfit override (degrading to today's default
 * photo behavior).
 */
async function loadOrBackfillWardrobe(args: {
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

// Try the chat photo with the persona-supplied scene as-is. If gpt-image-2
// flags it, ask gpt-5.4-mini to rewrite the scene into a moderation-safe
// equivalent and try once more. Transient retries already happen inside
// runReplicateImage.
async function generateChatPhotoWithSanitizeRetry(args: {
  replicate: Replicate;
  openai: OpenAI;
  persona: PersonaContext;
  scene: string;
  outfit: string;
  referenceURI: string;
  /** Second `input_images` entry: a prior chat photo from earlier today
   *  in the same outfit bucket, used to lock visual clothing across
   *  same-day shots. `null` on the first photo of the day (or bucket). */
  outfitAnchorURI: string | null;
  uid: string;
}): Promise<Buffer> {
  const {replicate, openai, persona, scene, outfit, referenceURI, outfitAnchorURI, uid} = args;
  const inputImages = outfitAnchorURI ?
    [referenceURI, outfitAnchorURI] :
    [referenceURI];
  const hasAnchor = outfitAnchorURI !== null;
  const baseOpts = {
    aspectRatio: "2:3" as const,
    quality: "low" as const,
    inputImages,
    uid,
  };
  try {
    return await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoPrompt(persona, scene, outfit, hasAnchor),
    });
  } catch (err) {
    if (!(err instanceof SensitiveContentError)) throw err;
    logger.warn("generateChatPhoto: scene flagged, sanitizing", {uid});
    const sanitizedScene = await sanitizeChatScene({
      original: scene,
      openai,
      uid,
    });
    return await runReplicateImage(replicate, {
      ...baseOpts,
      prompt: buildChatPhotoPrompt(persona, sanitizedScene, outfit, hasAnchor),
    });
  }
}

/**
 * Second leg of a chat turn that includes a photo. The `chat` callable
 * already returned the text bubbles + a `photoIntent: { id, scene }`. The
 * client immediately renders the "sending photo…" indicator and calls this
 * function with the scene; while it runs, the client is also pacing the
 * text bubbles, so by the time the user finishes reading them the photo
 * usually lands.
 *
 * Persona descriptor is echoed by the client (not re-derived from the
 * Firestore doc) so the prompt subject matches the same persona snapshot
 * that produced the scene. The reference *image* is loaded server-side
 * from Storage at `personas/{uid}/...` for identity locking.
 */
export const generateChatPhoto = onCall<unknown, Promise<GenerateChatPhotoResponse>>(
  {
    region: "us-central1",
    secrets: [REPLICATE_API_TOKEN, OPENAI_API_KEY],
    timeoutSeconds: 300,
    memory: "512MiB",
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const data = request.data as Record<string, unknown> | null;
    if (data === null || typeof data !== "object") {
      throw new HttpsError("invalid-argument", "Body is required.");
    }

    const scene = String(data.scene ?? "").trim();
    if (!scene) {
      throw new HttpsError("invalid-argument", "scene is required.");
    }

    const intentId = String(data.intentId ?? "").trim();
    if (!intentId || intentId.length > 80) {
      throw new HttpsError("invalid-argument", "intentId is required (≤80 chars).");
    }

    const personaRaw = data.persona;
    if (personaRaw === null || typeof personaRaw !== "object") {
      throw new HttpsError("invalid-argument", "persona is required.");
    }
    const p = personaRaw as Record<string, unknown>;
    if (!GENDERS.has(p.gender as Gender)) {
      throw new HttpsError("invalid-argument", "persona.gender is invalid.");
    }
    const persona = {
      gender: p.gender as Gender,
      age: typeof p.age === "number" && Number.isInteger(p.age) ? p.age : undefined,
    } as PersonaContext;

    const framingRaw = String(data.framing ?? "selfie").trim().toLowerCase();
    const framing: "selfie" | "pov" = framingRaw === "pov" ? "pov" : "selfie";

    const DEDUP_RING_SIZE = 20;
    const today = isoToday();
    const usageRef = getFirestore().doc(`users/${uid}/usage/main`);
    const usageSnap = await usageRef.get();
    const usageData = (usageSnap.data() ?? {}) as {
      dailyImages?: Record<string, number>;
      recentImageIntents?: string[];
      dailyOutfit?: DailyOutfitCache;
      // bucket → "YYYY-MM-DD" of the last successful save of that bucket's
      // outfit-anchor object in Storage. Anchor is fresh when this matches
      // the persona's local today.
      outfitAnchors?: Partial<Record<OutfitBucket, string>>;
    };
    const imagesToday = usageData.dailyImages?.[today] ?? 0;
    const recent = usageData.recentImageIntents ?? [];

    if (recent.includes(intentId)) {
      logger.info("generateChatPhoto: dedup hit (already-served intent)", {uid, intentId});
      // Indicate "already done" without rerunning Replicate. Client decides
      // what to do; current chat streamer will just yield .photoFailed which
      // the user never sees as an error (the placeholder is suppressed).
      return {ok: false, errorCode: "duplicate_intent"};
    }

    if (imagesToday >= DAILY_IMAGE_CAP) {
      logger.warn("generateChatPhoto: daily image cap hit", {uid, imagesToday});
      return {ok: false, errorCode: "daily_image_limit"};
    }

    try {
      const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());
      const openai = new OpenAI({apiKey: OPENAI_API_KEY.value()});

      let bytes: Buffer;
      let pendingDailyOutfit: DailyOutfitCache | undefined = undefined;
      let pendingAnchorBucket: OutfitBucket | null = null;
      let pendingAnchorDate: string | null = null;
      if (framing === "selfie") {
        const personaSnap = await getFirestore()
          .doc(`users/${uid}/persona/main`)
          .get();
        const personaDoc = personaSnap.data() as PersonaDoc | undefined;
        if (!personaDoc?.referenceStoragePath) {
          throw new Error("persona reference not found");
        }
        // Kick off reference-image download and wardrobe load in parallel —
        // they're independent and both can be slow on the first call.
        const [referenceURI, wardrobe] = await Promise.all([
          downloadPersonaReferenceAsDataURI(personaDoc.referenceStoragePath),
          loadOrBackfillWardrobe({uid, personaDoc, openai}),
        ]);
        const personaToday = isoTodayInZone(personaDoc.timezone ?? "UTC");
        const sceneCode = classifyScene(scene);
        let resolvedOutfit = "casual everyday clothes"; // degraded fallback
        if (wardrobe) {
          if (sceneCode) {
            resolvedOutfit = wardrobe.sceneOutfits[sceneCode] || "casual everyday clothes";
          } else if (usageData.dailyOutfit?.date === personaToday) {
            resolvedOutfit = usageData.dailyOutfit.description;
            logger.info("dailyOutfit: cache hit", {uid, personaToday});
          } else {
            resolvedOutfit = await pickDailyOutfit({
              openai, wardrobe, personaToday, uid,
            });
            pendingDailyOutfit = {date: personaToday, description: resolvedOutfit};
          }
        }

        // Outfit anchor: a prior chat photo from earlier today in the same
        // bucket. Same outfit text → very different rendered clothes call
        // to call without this; with it, gpt-image-2 gets a literal visual
        // example to match against. See buildChatPhotoPrompt's two-image
        // branch for how the model is told which image controls what.
        const bucket: OutfitBucket = sceneCode ?? "default";
        const anchorFresh = usageData.outfitAnchors?.[bucket] === personaToday;
        const anchorURI = anchorFresh ?
          await downloadOutfitAnchorAsDataURI(outfitAnchorPath(uid, bucket)) :
          null;
        if (anchorFresh && anchorURI) {
          logger.info("outfitAnchor: hit", {uid, bucket, personaToday});
        }

        bytes = await generateChatPhotoWithSanitizeRetry({
          replicate,
          openai,
          persona,
          scene,
          outfit: resolvedOutfit,
          referenceURI,
          outfitAnchorURI: anchorURI,
          uid,
        });

        // If we didn't have a fresh anchor for this bucket, this rendered
        // photo BECOMES the anchor for the rest of today. We upload first
        // (so subsequent reads see the new bytes) then record the date in
        // the usage doc below. Failures don't block delivery — worst case
        // the next photo just generates without an anchor.
        if (!anchorURI) {
          try {
            await saveOutfitAnchor({uid, bucket, bytes});
            pendingAnchorBucket = bucket;
            pendingAnchorDate = personaToday;
            logger.info("outfitAnchor: saved", {uid, bucket, personaToday});
          } catch (err) {
            logger.warn("outfitAnchor: save failed", {uid, bucket, err: String(err)});
          }
        }
      } else {
        bytes = await generateChatScenePhotoWithSanitizeRetry({
          replicate,
          openai,
          persona,
          scene,
          uid,
        });
      }
      logger.info("generateChatPhoto: complete", {uid, framing, sceneLen: scene.length});
      try {
        const newRing = [intentId, ...recent].slice(0, DEDUP_RING_SIZE);
        const usagePayload: Record<string, unknown> = {
          dailyImages: {[today]: FieldValue.increment(1)},
          recentImageIntents: newRing,
        };
        if (pendingDailyOutfit) {
          usagePayload.dailyOutfit = pendingDailyOutfit;
        }
        if (pendingAnchorBucket && pendingAnchorDate) {
          // Single-bucket merge: only this bucket's date is overwritten;
          // other buckets in the map are untouched by `merge: true`.
          usagePayload.outfitAnchors = {[pendingAnchorBucket]: pendingAnchorDate};
        }
        await Promise.all([
          usageRef.set(usagePayload, {merge: true}),
          getFirestore().doc(`users/${uid}`).set({
            lastInteractionAt: FieldValue.serverTimestamp(),
          }, {merge: true}),
        ]);
      } catch (err) {
        logger.warn("generateChatPhoto: usage update failed", {uid, err: String(err)});
      }
      return {
        ok: true,
        base64Image: bytes.toString("base64"),
        mimeType: "image/webp",
      };
    } catch (err) {
      logger.error("generateChatPhoto: failed", {uid, framing, err: String(err)});
      return {ok: false, errorCode: "photo_failed"};
    }
  }
);
