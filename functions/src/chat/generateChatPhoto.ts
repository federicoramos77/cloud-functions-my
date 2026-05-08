import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import {getFirestore} from "firebase-admin/firestore";
import {GenerateChatPhotoResponse, PersonaContext} from "./types.js";
import {
  Gender,
  GENDERS,
  PersonaDoc,
} from "../persona/types.js";
import {
  makeReplicateClient,
  runReplicateImage,
} from "../persona/personaImageGen.js";
import {downloadPersonaReferenceAsDataURI} from "../persona/personaReference.js";
import {buildChatPhotoPrompt} from "./photoPrompt.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");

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
    secrets: [REPLICATE_API_TOKEN],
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

    try {
      const personaSnap = await getFirestore()
        .doc(`users/${uid}/persona/main`)
        .get();
      const personaDoc = personaSnap.data() as PersonaDoc | undefined;
      if (!personaDoc?.referenceStoragePath) {
        throw new Error("persona reference not found");
      }
      const referenceURI = await downloadPersonaReferenceAsDataURI(
        personaDoc.referenceStoragePath
      );
      const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());
      const bytes = await runReplicateImage(replicate, {
        prompt: buildChatPhotoPrompt(persona, scene),
        aspectRatio: "2:3",
        quality: "low",
        inputImages: [referenceURI],
        uid,
      });
      logger.info("generateChatPhoto: complete", {uid, sceneLen: scene.length});
      return {
        ok: true,
        base64Image: bytes.toString("base64"),
        mimeType: "image/webp",
      };
    } catch (err) {
      logger.error("generateChatPhoto: failed", {uid, err: String(err)});
      return {ok: false, errorCode: "photo_failed"};
    }
  }
);
