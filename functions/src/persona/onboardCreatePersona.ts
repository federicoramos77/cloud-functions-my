import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {FieldValue} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import OpenAI from "openai";
import {buildReferencePrompt} from "./referencePrompt.js";
import {
  buildHeadshotPrompt,
  buildFullBodyPrompt,
} from "./portraitPrompts.js";
import Replicate from "replicate";
import {
  makeReplicateClient,
  runReplicateImage,
  savePersonaImage,
  SensitiveContentError,
} from "./personaImageGen.js";
import {PERSONA_IMAGE_MODEL} from "./imageModel.js";
import {bytesToDataURI} from "./personaReference.js";
import {generateBackstory} from "./generateBackstory.js";
import {generateWardrobe} from "./generateWardrobe.js";
import {sanitizeAppearancePrompt} from "./personaPromptSanitizer.js";
import {resolvePersonaTimezone} from "./resolveTimezone.js";
import {mirrorToLifeClock} from "../proactive/lifeClockOps.js";
import {sendPersonaReadyPush} from "../push/sendPersonaReadyPush.js";
import {pushPersonaActivity, updatePersonaActivityStage} from "./personaActivityPush.js";
import {personaActivityThumbnail} from "./personaActivityPayload.js";
import {preparePersonaReplacementCleanup} from "./personaReplacementCleanup.js";
import {beginCustomCreation, finishCustomCreation, failCustomCreation, creationRequestID} from "./customCreation.js";
import {
  Gender,
  GENDERS,
  OnboardCreatePersonaResponse,
  PersonaInput,
  Relationship,
  RELATIONSHIPS,
  TextingFrequency,
  TextingStyle,
  TEXTING_FREQUENCIES,
  TEXTING_STYLES,
} from "./types.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");

function validate(raw: unknown): PersonaInput {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Persona input must be an object.");
  }
  const data = raw as Record<string, unknown>;

  const displayName = String(data.displayName ?? "").trim();
  if (displayName.length === 0 || displayName.length > 40) {
    throw new HttpsError("invalid-argument", "displayName must be 1–40 chars.");
  }

  if (!RELATIONSHIPS.has(data.relationship as Relationship)) {
    throw new HttpsError("invalid-argument", "Unknown relationship.");
  }
  if (!GENDERS.has(data.gender as Gender)) {
    throw new HttpsError("invalid-argument", "Unknown gender.");
  }
  if (!TEXTING_STYLES.has(data.textingStyle as TextingStyle)) {
    throw new HttpsError("invalid-argument", "Unknown textingStyle.");
  }
  if (!TEXTING_FREQUENCIES.has(data.textingFrequency as TextingFrequency)) {
    throw new HttpsError("invalid-argument", "Unknown textingFrequency.");
  }

  const age = Number(data.age);
  if (!Number.isInteger(age) || age < 18 || age > 120) {
    throw new HttpsError("invalid-argument", "age must be 18–120.");
  }

  const traits = Array.isArray(data.personalityTraits) ?
    data.personalityTraits.map(String) :
    [];
  if (traits.length < 2 || traits.length > 6) {
    throw new HttpsError("invalid-argument", "Pick 2–6 personality traits.");
  }

  const interests = Array.isArray(data.interests) ?
    data.interests.map(String) :
    [];
  if (interests.length < 1 || interests.length > 8) {
    throw new HttpsError("invalid-argument", "Pick 1–8 interests.");
  }

  const appearance = String(data.appearancePrompt ?? "").trim();
  if (appearance.length < 12 || appearance.length > 1500) {
    throw new HttpsError(
      "invalid-argument",
      "appearancePrompt must be 12–1500 chars."
    );
  }

  const userTimezone = String(data.userTimezone ?? "").trim();
  if (userTimezone.length === 0 || userTimezone.length > 80) {
    throw new HttpsError(
      "invalid-argument",
      "userTimezone must be a non-empty IANA identifier."
    );
  }

  return {
    displayName,
    relationship: data.relationship as Relationship,
    age,
    gender: data.gender as Gender,
    personalityTraits: traits,
    interests,
    textingStyle: data.textingStyle as TextingStyle,
    textingFrequency: data.textingFrequency as TextingFrequency,
    appearancePrompt: appearance,
    userTimezone,
  };
}

// Try the reference sheet with the user's appearance prompt as-is. If
// gpt-image-2 flags it as sensitive, ask gpt-5.4-mini to rewrite the
// appearance into a moderation-safe equivalent and try once more before
// giving up. Transient retries already happen inside runReplicateImage.
async function generateReferenceWithSanitizeRetry(args: {
  replicate: Replicate;
  openai: OpenAI;
  input: PersonaInput;
  uid: string;
}): Promise<Buffer> {
  const {replicate, openai, input, uid} = args;
  try {
    return await runReplicateImage(replicate, {
      model: PERSONA_IMAGE_MODEL,
      prompt: buildReferencePrompt(input),
      aspectRatio: "3:2",
      quality: "medium",
      uid,
    });
  } catch (err) {
    if (!(err instanceof SensitiveContentError)) throw err;
    logger.warn(
      "onboardCreatePersona: reference flagged, sanitizing appearance",
      {uid}
    );
    const sanitizedAppearance = await sanitizeAppearancePrompt({
      original: input.appearancePrompt,
      openai,
      uid,
    });
    const retryInput: PersonaInput = {
      ...input,
      appearancePrompt: sanitizedAppearance,
    };
    return await runReplicateImage(replicate, {
      model: PERSONA_IMAGE_MODEL,
      prompt: buildReferencePrompt(retryInput),
      aspectRatio: "3:2",
      quality: "medium",
      uid,
    });
  }
}

export const onboardCreatePersona = onCall(
  {
    region: "us-central1",
    secrets: [REPLICATE_API_TOKEN, OPENAI_API_KEY],
    // 10 min — reference (medium quality) runs first; headshot + full body
    // (low) run in parallel after. Client timeout in
    // FirebasePersonaBackend.callOnMain must be ≥ this value.
    timeoutSeconds: 600,
    memory: "1GiB",
  },
  async (request): Promise<OnboardCreatePersonaResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const input = validate(request.data);
    const requestID = creationRequestID(request.data?.requestID);
    await beginCustomCreation(uid, requestID);

    logger.info("onboardCreatePersona: starting", {
      uid,
      displayName: input.displayName,
      gender: input.gender,
      relationship: input.relationship,
      emulated: process.env.FUNCTIONS_EMULATOR === "true",
    });

    try {
      return await runOnboard({uid, input, requestID});
    } catch (err) {
      let userMessage: string;
      let outboundError: HttpsError;
      if (err instanceof SensitiveContentError) {
        logger.warn("onboardCreatePersona: persistent sensitive content", {uid});
        userMessage =
          "We couldn't generate this persona. Please describe the appearance differently.";
        outboundError = new HttpsError("failed-precondition", userMessage);
      } else if (err instanceof HttpsError) {
        userMessage = err.message;
        outboundError = err;
      } else {
        userMessage = "Generation failed.";
        outboundError = new HttpsError("internal", userMessage);
      }

      await failCustomCreation(uid, requestID, userMessage).catch((updateErr) => {
        logger.error("onboardCreatePersona: failure-state write failed", {uid, updateErr});
      });

      await pushPersonaActivity(uid, requestID);
      throw outboundError;
    }
  }
);

async function runOnboard(args: {
  uid: string;
  input: PersonaInput;
  requestID: string;
}): Promise<OnboardCreatePersonaResponse> {
  const {uid, input, requestID} = args;

  const uploadedPaths: string[] = [];
  let committed = false;
  const saveImage: typeof savePersonaImage = async (args) => {
    const image = await savePersonaImage(args);
    uploadedPaths.push(image.storagePath);
    return image;
  };
  try {
    const cleanupPreviousPersona = await preparePersonaReplacementCleanup(uid);
    const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());
    const openai = new OpenAI({apiKey: OPENAI_API_KEY.value()});

    // 1) Reference sheet (slowest single Replicate call, ~45s at medium) runs
    //    in parallel with backstory + wardrobe generation (OpenAI calls,
    //    ~5–15s) so the text generation hides under the image's wall-clock cost.
    logger.info("onboardCreatePersona: generating reference + backstory + wardrobe", {uid});
    const [referenceBytes, backstory, wardrobe] = await Promise.all([
      generateReferenceWithSanitizeRetry({replicate, openai, input, uid}),
      generateBackstory({input, uid, openai}),
      generateWardrobe({input, uid, openai}),
    ]);

    const personaTimezone = resolvePersonaTimezone(
      backstory.currentCity,
      input.userTimezone
    );
    logger.info("onboardCreatePersona: resolved timezone", {
      uid,
      currentCity: backstory.currentCity,
      personaTimezone,
      fellBackToUserTz: personaTimezone === input.userTimezone,
    });

    const reference = await saveImage({
      uid,
      bytes: referenceBytes,
      kind: "reference",
    });

    // The reference is our identity anchor for both derived images. We pass
    // it as a data URI so Replicate doesn't need a publicly reachable URL —
    // works the same regardless of bucket permissions or signed-URL creds.
    const referenceInputURI = bytesToDataURI(referenceBytes);

    // 2 + 3) Headshot (square close-up) + full body (portrait full figure).
    // No user-text in these prompts (just age + gender), so a SensitiveContentError
    // here can't be fixed by sanitizing input — it bubbles up to the onCall handler
    // which surfaces it as failed-precondition.
    logger.info("onboardCreatePersona: generating headshot + full body", {uid});
    await updatePersonaActivityStage(uid, requestID);
    let headshotThumbnail: string | undefined;
    const images = await Promise.allSettled([
      runReplicateImage(replicate, {
        model: PERSONA_IMAGE_MODEL,
        prompt: buildHeadshotPrompt(input),
        aspectRatio: "1:1",
        quality: "low",
        inputImages: [referenceInputURI],
        uid,
      }).then(async (bytes) => {
        headshotThumbnail = await personaActivityThumbnail(bytes).catch(() => undefined);
        return saveImage({uid, bytes, kind: "headshot"});
      }),
      runReplicateImage(replicate, {
        model: PERSONA_IMAGE_MODEL,
        prompt: buildFullBodyPrompt(input),
        aspectRatio: "2:3",
        quality: "low",
        inputImages: [referenceInputURI],
        uid,
      }).then((bytes) =>
        saveImage({uid, bytes, kind: "fullbody"})
      ),
    ]);

    const [headshotResult, fullBodyResult] = images;
    if (headshotResult.status === "rejected") throw headshotResult.reason;
    if (fullBodyResult.status === "rejected") throw fullBodyResult.reason;
    const headshot = headshotResult.value;
    const fullBody = fullBodyResult.value;

    const now = FieldValue.serverTimestamp();
    await finishCustomCreation(uid, requestID, {
      ...input,
      regenerateCount: 0,
      backstory,
      wardrobe,
      timezone: personaTimezone,
      referenceStoragePath: reference.storagePath,
      referenceURL: reference.signedURL,
      headshotStoragePath: headshot.storagePath,
      headshotURL: headshot.signedURL,
      fullBodyStoragePath: fullBody.storagePath,
      fullBodyURL: fullBody.signedURL,
      createdAt: now,
      updatedAt: now,
    }, headshotThumbnail);
    committed = true;
    await pushPersonaActivity(uid, requestID);
    // Only discard the old persona's assets after the replacement is committed.
    // Before this point, cancellation must leave the old conversation usable.
    await cleanupPreviousPersona();
    // Post-commit housekeeping must not turn a successful creation into failure.
    await mirrorToLifeClock(uid, {
      textingFrequency: input.textingFrequency,
      userTimeZone: personaTimezone,
    }).catch((error) => logger.error("Persona life clock update failed", {uid, error}));

    logger.info("onboardCreatePersona: complete", {
      uid,
      reference: reference.storagePath,
      headshot: headshot.storagePath,
      fullBody: fullBody.storagePath,
    });

    // Pull the user back if they've left the GeneratingView during the long
    // wait. Helper is fire-and-forget-ish (errors logged + swallowed) so a
    // missing/stale token can't fail the callable.
    await sendPersonaReadyPush(uid, input.displayName);

    return {
      personaId: "main",
      referenceURL: reference.signedURL,
      referenceStoragePath: reference.storagePath,
      headshotURL: headshot.signedURL,
      headshotStoragePath: headshot.storagePath,
      fullBodyURL: fullBody.signedURL,
      fullBodyStoragePath: fullBody.storagePath,
      regenerateCount: 0,
      timezone: personaTimezone,
    };
  } finally {
    if (!committed) {
      // Delete only this attempt's uploads; never the still-active persona.
      await Promise.all(uploadedPaths.map((path) => getStorage().bucket().file(path)
        .delete({ignoreNotFound: true})
        .catch((error) => logger.warn("Cancelled persona image cleanup failed", {uid, path, error}))));
    }
  }
}
