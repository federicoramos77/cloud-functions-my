import Replicate from "replicate";
import {randomUUID} from "node:crypto";
import {getStorage} from "firebase-admin/storage";
import {HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

const REPLICATE_MODEL = "openai/gpt-image-2" as const;

export type AspectRatio = "1:1" | "3:2" | "2:3";
export type Quality = "low" | "medium" | "high" | "auto";
export type PersonaImageKind = "reference" | "headshot" | "fullbody";

export interface ReplicateRunOpts {
  prompt: string;
  aspectRatio: AspectRatio;
  quality: Quality;
  inputImages?: string[];
  uid: string;
}

// useFileOutput:false — Replicate Node SDK ≥1.x returns FileOutput stream
// objects by default; we want plain URL strings so the bytes-fetch path is
// straightforward.
export function makeReplicateClient(token: string): Replicate {
  return new Replicate({auth: token, useFileOutput: false});
}

export async function runReplicateImage(
  replicate: Replicate,
  opts: ReplicateRunOpts
): Promise<Buffer> {
  let outputs: unknown;
  try {
    outputs = await replicate.run(REPLICATE_MODEL, {
      input: {
        prompt: opts.prompt,
        aspect_ratio: opts.aspectRatio,
        quality: opts.quality,
        output_format: "webp",
        number_of_images: 1,
        user_id: opts.uid,
        ...(opts.inputImages && opts.inputImages.length > 0 ?
          {input_images: opts.inputImages} :
          {}),
      },
    });
  } catch (err) {
    logger.error("Replicate run failed", err);
    throw new HttpsError("internal", "Image generation failed.");
  }

  const urls = Array.isArray(outputs) ? outputs : [outputs];
  const generatedURL = typeof urls[0] === "string" ? urls[0] : null;
  if (!generatedURL) {
    logger.error("Replicate returned no usable URL", {outputs});
    throw new HttpsError("internal", "Replicate produced no image.");
  }
  return fetchBytes(generatedURL);
}

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new HttpsError(
      "internal",
      `Failed to download generated image (${res.status}).`
    );
  }
  return Buffer.from(await res.arrayBuffer());
}

export interface SavedPersonaImage {
  storagePath: string;
  signedURL: string;
}

export async function savePersonaImage(opts: {
  uid: string;
  bytes: Buffer;
  kind: PersonaImageKind;
}): Promise<SavedPersonaImage> {
  const objectName = `personas/${opts.uid}/${opts.kind}-${randomUUID()}.webp`;
  const file = getStorage().bucket().file(objectName);
  // We use Firebase download URLs (token-based) instead of signed URLs:
  // signed URLs require a service-account `client_email` which is not
  // available with the developer's application-default credentials when
  // running in the Functions emulator. Token URLs only need the metadata
  // we set here and work identically in dev and prod.
  const downloadToken = randomUUID();
  await file.save(opts.bytes, {
    contentType: "image/webp",
    resumable: false,
    metadata: {
      metadata: {
        uid: opts.uid,
        source: REPLICATE_MODEL,
        kind: `persona-${opts.kind}`,
        firebaseStorageDownloadTokens: downloadToken,
      },
    },
  });

  const bucketName = file.bucket.name;
  const signedURL =
    `https://firebasestorage.googleapis.com/v0/b/${bucketName}` +
    `/o/${encodeURIComponent(objectName)}?alt=media&token=${downloadToken}`;
  return {storagePath: objectName, signedURL};
}
