import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {
  buildHeadshotPrompt,
  buildFullBodyPrompt,
} from "./portraitPrompts.js";
import {
  makeReplicateClient,
  runReplicateImage,
  savePersonaImage,
  SensitiveContentError,
} from "./personaImageGen.js";
import {
  deletePersonaDerivedAssets,
  downloadPersonaReferenceAsDataURI,
} from "./personaReference.js";
import {PersonaDoc, RegeneratePersonaImagesResponse} from "./types.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");

// Regenerate the user-visible persona images (headshot + full body) using
// the existing reference sheet as the identity anchor. The reference is
// expensive to produce and locks the persona's visual identity, so we
// deliberately do NOT regenerate it here — only the derived images change.
export const regeneratePersonaImages = onCall(
  {
    region: "us-central1",
    secrets: [REPLICATE_API_TOKEN],
    // Two medium-quality gpt-image-2 runs in parallel; ceiling kept high
    // for cold starts.
    timeoutSeconds: 600,
    memory: "1GiB",
  },
  async (request): Promise<RegeneratePersonaImagesResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const personaSnap = await getFirestore()
      .doc(`users/${uid}/persona/main`)
      .get();
    const persona = personaSnap.data() as PersonaDoc | undefined;
    if (!persona) {
      throw new HttpsError(
        "failed-precondition",
        "Persona not found. Onboard the persona first."
      );
    }

    logger.info("regeneratePersonaImages: starting", {uid});

    // Pull the reference up front so a missing/orphaned reference fails
    // *before* we burn any Replicate runs.
    const referenceInputURI = await downloadPersonaReferenceAsDataURI(
      persona.referenceStoragePath
    );

    const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());

    // Cleanup runs alongside the Replicate calls; UUID-suffixed save paths
    // mean the in-flight delete can't race the new files. We await the
    // cleanup before saving so its failure surfaces, not silently dropped.
    const cleanupPromise = deletePersonaDerivedAssets(uid);

    logger.info("regeneratePersonaImages: generating headshot + full body", {uid});
    let headshotBytes: Buffer;
    let fullBodyBytes: Buffer;
    try {
      [headshotBytes, fullBodyBytes] = await Promise.all([
        runReplicateImage(replicate, {
          prompt: buildHeadshotPrompt(persona),
          aspectRatio: "1:1",
          quality: "medium",
          inputImages: [referenceInputURI],
          uid,
        }),
        runReplicateImage(replicate, {
          prompt: buildFullBodyPrompt(persona),
          aspectRatio: "2:3",
          quality: "medium",
          inputImages: [referenceInputURI],
          uid,
        }),
      ]);
    } catch (err) {
      if (err instanceof SensitiveContentError) {
        // The headshot/fullbody prompts only contain age + gender, so there's
        // no user text to sanitize — the reference image itself is the input
        // that got flagged. Surface a clear error to the client.
        logger.warn("regeneratePersonaImages: sensitive content", {uid});
        throw new HttpsError(
          "failed-precondition",
          "We couldn't regenerate this persona's images. Try again later."
        );
      }
      throw err;
    }

    await cleanupPromise;

    const [headshot, fullBody] = await Promise.all([
      savePersonaImage({uid, bytes: headshotBytes, kind: "headshot"}),
      savePersonaImage({uid, bytes: fullBodyBytes, kind: "fullbody"}),
    ]);

    await getFirestore()
      .doc(`users/${uid}/persona/main`)
      .update({
        headshotStoragePath: headshot.storagePath,
        headshotURL: headshot.signedURL,
        fullBodyStoragePath: fullBody.storagePath,
        fullBodyURL: fullBody.signedURL,
        updatedAt: FieldValue.serverTimestamp(),
      });

    logger.info("regeneratePersonaImages: complete", {
      uid,
      headshot: headshot.storagePath,
      fullBody: fullBody.storagePath,
    });

    return {
      personaId: "main",
      headshotURL: headshot.signedURL,
      headshotStoragePath: headshot.storagePath,
      fullBodyURL: fullBody.signedURL,
      fullBodyStoragePath: fullBody.storagePath,
    };
  }
);
