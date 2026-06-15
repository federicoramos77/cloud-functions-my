import {getStorage} from "firebase-admin/storage";
import {randomUUID} from "crypto";

export type PresetImageKind = "reference" | "headshot" | "fullbody";

export interface SavedPresetImage {
  storagePath: string;
  url: string;
}

/**
 * Save a preset image to the shared, public-read `presets/{presetId}/` tree
 * (not per-uid). Used only by the one-time `seedPresets` generator. Returns a
 * Firebase download-token URL — long-lived and identical in dev/prod, the
 * same scheme `savePersonaImage` uses.
 */
export async function savePresetImage(opts: {
  presetId: string;
  kind: PresetImageKind;
  bytes: Buffer;
}): Promise<SavedPresetImage> {
  const objectName = `presets/${opts.presetId}/${opts.kind}.webp`;
  const file = getStorage().bucket().file(objectName);
  const downloadToken = randomUUID();
  await file.save(opts.bytes, {
    contentType: "image/webp",
    resumable: false,
    metadata: {
      metadata: {
        kind: `preset-${opts.kind}`,
        presetId: opts.presetId,
        firebaseStorageDownloadTokens: downloadToken,
      },
    },
  });
  const bucketName = file.bucket.name;
  const url =
    `https://firebasestorage.googleapis.com/v0/b/${bucketName}` +
    `/o/${encodeURIComponent(objectName)}?alt=media&token=${downloadToken}`;
  return {storagePath: objectName, url};
}
