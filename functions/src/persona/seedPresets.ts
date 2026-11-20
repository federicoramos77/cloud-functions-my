import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {getFirestore} from "firebase-admin/firestore";
import OpenAI from "openai";
import {buildReferencePrompt} from "./referencePrompt.js";
import {buildHeadshotPrompt, buildFullBodyPrompt} from "./portraitPrompts.js";
import {
  makeReplicateClient,
  runReplicateImage,
  SensitiveContentError,
} from "./personaImageGen.js";
import {PERSONA_IMAGE_MODEL} from "./imageModel.js";
import {bytesToDataURI} from "./personaReference.js";
import {generateBackstory} from "./generateBackstory.js";
import {generateWardrobe} from "./generateWardrobe.js";
import {savePresetImage} from "./savePresetImage.js";
import {PRESET_CATALOG} from "./presetCatalog.js";
import {PresetSeed, PresetPersonaDoc} from "./presetTypes.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

// Hardcode the developer's anonymous uid here before running; only this uid
// may invoke the seeder. Find it in the Firebase Auth console / app logs.
const ADMIN_UID = "REPLACE_WITH_ADMIN_UID";

async function seedOne(
  seed: PresetSeed,
  replicate: ReturnType<typeof makeReplicateClient>,
  openai: OpenAI
): Promise<void> {
  const {presetId, input} = seed;
  logger.info("seedPresets: generating", {presetId});

  // Reference sheet + backstory + wardrobe in parallel (same as onboard).
  const [referenceBytes, backstory, wardrobe] = await Promise.all([
    runReplicateImage(replicate, {
      model: PERSONA_IMAGE_MODEL,
      prompt: buildReferencePrompt(input),
      aspectRatio: "3:2",
      quality: "medium",
      uid: presetId,
    }),
    generateBackstory({input, uid: presetId, openai}),
    generateWardrobe({input, uid: presetId, openai}),
  ]);

  const reference = await savePresetImage({
    presetId,
    kind: "reference",
    bytes: referenceBytes,
  });
  const referenceInputURI = bytesToDataURI(referenceBytes);

  const [headshotBytes, fullBodyBytes] = await Promise.all([
    runReplicateImage(replicate, {
      model: PERSONA_IMAGE_MODEL,
      prompt: buildHeadshotPrompt(input),
      aspectRatio: "1:1",
      quality: "low",
      inputImages: [referenceInputURI],
      uid: presetId,
    }),
    runReplicateImage(replicate, {
      model: PERSONA_IMAGE_MODEL,
      prompt: buildFullBodyPrompt(input),
      aspectRatio: "2:3",
      quality: "low",
      inputImages: [referenceInputURI],
      uid: presetId,
    }),
  ]);

  const [headshot, fullBody] = await Promise.all([
    savePresetImage({presetId, kind: "headshot", bytes: headshotBytes}),
    savePresetImage({presetId, kind: "fullbody", bytes: fullBodyBytes}),
  ]);

  const docData: PresetPersonaDoc = {
    presetId,
    order: seed.order,
    gridTagline: seed.gridTagline,
    displayName: input.displayName,
    relationship: input.relationship,
    age: input.age,
    gender: input.gender,
    personalityTraits: input.personalityTraits,
    interests: input.interests,
    textingStyle: input.textingStyle,
    textingFrequency: input.textingFrequency,
    appearancePrompt: input.appearancePrompt,
    notes: seed.notes,
    backstory,
    wardrobe,
    referenceStoragePath: reference.storagePath,
    referenceURL: reference.url,
    headshotStoragePath: headshot.storagePath,
    headshotURL: headshot.url,
    fullBodyStoragePath: fullBody.storagePath,
    fullBodyURL: fullBody.url,
  };

  await getFirestore().doc(`presetPersonas/${presetId}`).set(docData);
  logger.info("seedPresets: wrote doc", {presetId});
}

/**
 * One-time generator for the preset catalog. Admin-gated. Invoke with
 * `{ only?: string[] }` to (re)generate a subset by presetId, or no args for
 * all 10. Remove this export once the catalog is seeded (Task 8).
 */
export const seedPresets = onCall(
  {
    region: "us-central1",
    secrets: [REPLICATE_API_TOKEN, OPENAI_API_KEY],
    timeoutSeconds: 600,
    memory: "1GiB",
  },
  async (request) => {
    if (request.auth?.uid !== ADMIN_UID) {
      throw new HttpsError("permission-denied", "Admin only.");
    }
    const only = Array.isArray((request.data as {only?: unknown})?.only) ?
      ((request.data as {only: string[]}).only) :
      null;

    const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());
    const openai = new OpenAI({apiKey: OPENAI_API_KEY.value()});

    const seeds = only ?
      PRESET_CATALOG.filter((s) => only.includes(s.presetId)) :
      PRESET_CATALOG;

    const results: {presetId: string; ok: boolean; error?: string}[] = [];
    // Sequential: keep within memory + Replicate rate limits, and make
    // per-persona failures easy to retry via `only`.
    for (const seed of seeds) {
      try {
        await seedOne(seed, replicate, openai);
        results.push({presetId: seed.presetId, ok: true});
      } catch (err) {
        const msg = err instanceof SensitiveContentError ?
          "sensitive-content" :
          err instanceof Error ? err.message : "unknown";
        logger.error("seedPresets: failed", {presetId: seed.presetId, msg});
        results.push({presetId: seed.presetId, ok: false, error: msg});
      }
    }
    return {results};
  }
);
