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
import {PersonaDoc, PersonaInput, RegeneratePersonaImagesResponse} from "./types.js";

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

    const docRef = getFirestore().doc(`users/${uid}/persona/main`);
    const personaSnap = await docRef.get();
    const persona = personaSnap.data() as PersonaDoc | undefined;
    if (!persona) {
      throw new HttpsError(
        "failed-precondition",
        "Persona not found. Onboard the persona first."
      );
    }

    const currentCount = persona.regenerateCount ?? 0;
    if (currentCount >= 3) {
      throw new HttpsError(
        "failed-precondition",
        "You've reached the regenerate limit."
      );
    }

    logger.info("regeneratePersonaImages: starting", {uid, currentCount});

    // Mark the doc as in-flight so the iOS listener can attach.
    await docRef.update({
      job: {
        kind: "regenerateImages",
        status: "running",
        startedAt: FieldValue.serverTimestamp(),
      },
    });

    try {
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

      // Cast to PersonaInput — the doc was written from spread(input) at
      // onboarding and contains all PersonaInput fields; userTimezone is
      // optional in the doc type but present in practice.
      const personaAsInput = persona as unknown as PersonaInput;
      logger.info("regeneratePersonaImages: generating headshot + full body", {uid});
      const [headshotBytes, fullBodyBytes] = await Promise.all([
        runReplicateImage(replicate, {
          prompt: buildHeadshotPrompt(personaAsInput),
          aspectRatio: "1:1",
          quality: "medium",
          inputImages: [referenceInputURI],
          uid,
        }),
        runReplicateImage(replicate, {
          prompt: buildFullBodyPrompt(personaAsInput),
          aspectRatio: "2:3",
          quality: "medium",
          inputImages: [referenceInputURI],
          uid,
        }),
      ]);

      await cleanupPromise;

      const [headshot, fullBody] = await Promise.all([
        savePersonaImage({uid, bytes: headshotBytes, kind: "headshot"}),
        savePersonaImage({uid, bytes: fullBodyBytes, kind: "fullbody"}),
      ]);

      await docRef.update({
        headshotStoragePath: headshot.storagePath,
        headshotURL: headshot.signedURL,
        fullBodyStoragePath: fullBody.storagePath,
        fullBodyURL: fullBody.signedURL,
        regenerateCount: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
        job: FieldValue.delete(),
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
        regenerateCount: currentCount + 1,
      };
    } catch (err) {
      let userMessage: string;
      let outboundError: HttpsError;
      if (err instanceof SensitiveContentError) {
        logger.warn("regeneratePersonaImages: sensitive content", {uid});
        userMessage =
          "We couldn't regenerate this persona's images. Try again later.";
        outboundError = new HttpsError("failed-precondition", userMessage);
      } else if (err instanceof HttpsError) {
        userMessage = err.message;
        outboundError = err;
      } else {
        userMessage = "Regenerate failed.";
        outboundError = new HttpsError("internal", userMessage);
      }

      await docRef
        .update({
          job: {
            kind: "regenerateImages",
            status: "failed",
            startedAt: FieldValue.serverTimestamp(),
            error: userMessage,
          },
        })
        .catch((updateErr) => {
          logger.error("regeneratePersonaImages: failure-state write failed", {
            uid,
            updateErr,
          });
        });

      throw outboundError;
    }
  }
);
