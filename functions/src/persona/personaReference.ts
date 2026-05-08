import {getStorage} from "firebase-admin/storage";
import {HttpsError} from "firebase-functions/v2/https";

// Helpers for working with the persona's "reference sheet" — the internal
// turnaround/expression image we generate first, save once, and feed back
// into every later persona-image call as `input_images` so the identity
// (face, body, hair, skin tone) is locked across regenerations.

const referencePrefixFor = (uid: string) => `personas/${uid}/reference-`;

export async function findPersonaReferencePath(uid: string): Promise<string> {
  const [files] = await getStorage()
    .bucket()
    .getFiles({prefix: referencePrefixFor(uid)});
  const first = files[0];
  if (!first) {
    throw new HttpsError(
      "failed-precondition",
      "Persona reference image not found. Onboard the persona first."
    );
  }
  return first.name;
}

// Returns a string suitable for Replicate's `input_images: [...]`. We
// download the bytes and pass them as a data URI so Replicate doesn't
// need a publicly reachable URL — works the same regardless of bucket
// permissions or signed-URL credentials.
export async function downloadPersonaReferenceAsDataURI(
  storagePath: string
): Promise<string> {
  const [bytes] = await getStorage().bucket().file(storagePath).download();
  return bytesToDataURI(bytes);
}

export function bytesToDataURI(bytes: Buffer): string {
  return `data:image/webp;base64,${bytes.toString("base64")}`;
}

// Delete every persona asset *except* the reference. Used by regenerate so
// the visible images (headshot, full body) can be redone without re-running
// the expensive reference generation.
export async function deletePersonaDerivedAssets(uid: string): Promise<void> {
  const bucket = getStorage().bucket();
  const [files] = await bucket.getFiles({prefix: `personas/${uid}/`});
  await Promise.all(
    files
      .filter((f) => !f.name.startsWith(referencePrefixFor(uid)))
      .map((f) => f.delete({ignoreNotFound: true}))
  );
}
