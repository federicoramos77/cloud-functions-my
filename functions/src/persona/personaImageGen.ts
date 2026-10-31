import {consentCheckedFetch} from "../privacy/aiConsent.js";
import Replicate from "replicate";
import {randomUUID} from "node:crypto";
import {getStorage} from "firebase-admin/storage";
import {HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {CURRENT_IMAGE_MODEL as REPLICATE_MODEL} from "./imageModel.js";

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

// Thrown when gpt-image-2 flags input or output as sensitive (Replicate
// error code E005). Callers can choose to sanitize-and-retry instead of
// surfacing a generic failure.
export class SensitiveContentError extends Error {
  constructor(message = "Image generation flagged as sensitive content.") {
    super(message);
    this.name = "SensitiveContentError";
  }
}

// useFileOutput:false — Replicate Node SDK ≥1.x returns FileOutput stream
// objects by default; we want plain URL strings so the bytes-fetch path is
// straightforward.
export function makeReplicateClient(token: string, uid?: string): Replicate {
  // Only the admin-only catalog seeder omits uid (no user data).
  return new Replicate({auth: token, useFileOutput: false,
    ...(uid ? {fetch: consentCheckedFetch(uid)} : {}),
  });
}

// Backoff schedule for transient errors. Total wall-clock added on the
// failure path: ~6s before giving up. Onboarding callable timeout is 600s
// so the headroom is generous.
const TRANSIENT_RETRY_DELAYS_MS = [1_000, 2_000, 3_000];

const TRANSIENT_PATTERNS: RegExp[] = [
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /ETIMEDOUT/i,
  /EAI_AGAIN/i,
  /socket hang up/i,
  /fetch failed/i,
  /network error/i,
  /timed?\s*out/i,
  /\b(429|500|502|503|504)\b/,
  /rate limit/i,
  /temporarily unavailable/i,
];

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isSensitiveContentError(err: unknown): boolean {
  const msg = errorMessage(err);
  return /\(E005\)/.test(msg) || /flagged as sensitive/i.test(msg);
}

function isTransientError(err: unknown): boolean {
  if (isSensitiveContentError(err)) return false;
  const msg = errorMessage(err);
  return TRANSIENT_PATTERNS.some((rx) => rx.test(msg));
}

export async function runReplicateImage(
  replicate: Replicate,
  opts: ReplicateRunOpts
): Promise<Buffer> {
  const maxAttempts = TRANSIENT_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const outputs = await replicate.run(REPLICATE_MODEL, {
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
      const urls = Array.isArray(outputs) ? outputs : [outputs];
      const generatedURL = typeof urls[0] === "string" ? urls[0] : null;
      if (!generatedURL) {
        logger.error("Replicate returned no usable URL", {outputs});
        throw new HttpsError("internal", "Replicate produced no image.");
      }
      return await fetchBytes(generatedURL);
    } catch (err) {
      if (isSensitiveContentError(err)) {
        logger.warn("Replicate flagged content as sensitive", {
          uid: opts.uid,
          attempt,
          err: errorMessage(err),
        });
        throw new SensitiveContentError();
      }
      if (isTransientError(err) && attempt < maxAttempts) {
        const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt - 1];
        logger.warn("Replicate transient error, retrying", {
          uid: opts.uid,
          attempt,
          delayMs,
          err: errorMessage(err),
        });
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      logger.error("Replicate run failed", {
        uid: opts.uid,
        attempt,
        err: errorMessage(err),
      });
      if (err instanceof HttpsError) throw err;
      throw new HttpsError("internal", "Image generation failed.");
    }
  }
  throw new HttpsError("internal", "Image generation failed.");
}

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) {
    // Plain Error (not HttpsError) so the outer retry loop can classify
    // 5xx download failures as transient.
    throw new Error(
      `Failed to download generated image (status ${res.status}).`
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
