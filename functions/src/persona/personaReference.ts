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

// Deterministic Storage path for a chat-photo outfit anchor. The first
// successful chat photo of a given (persona-local day, outfit bucket)
// uploads its bytes here; subsequent same-day, same-bucket photos
// download these bytes and feed them as a SECOND `input_images` entry to
// the chat photo model so the rendered clothing stays visually identical (the
// outfit text alone is not enough — see issue write-up).
//
// Naming: `outfit-anchor-<bucket>.webp` (no random suffix). Overwriting
// once per day per bucket keeps Storage growth bounded and means a stale
// anchor from yesterday is replaced as soon as today's bucket is used.
export function outfitAnchorPath(uid: string, bucket: string): string {
  return `personas/${uid}/outfit-anchor-${bucket}.webp`;
}

/** Returns the anchor bytes as a data URI, or `null` if the object is
 *  missing. A 404 is the expected "no anchor yet" case and must not bubble
 *  up — the caller falls back to a single-reference render and uploads a
 *  fresh anchor with the result. */
export async function downloadOutfitAnchorAsDataURI(
  storagePath: string
): Promise<string | null> {
  try {
    const [bytes] = await getStorage().bucket().file(storagePath).download();
    return bytesToDataURI(bytes);
  } catch (err) {
    // The Admin SDK throws on 404; we treat that as "no anchor" without
    // logging at error level. Any other failure (auth, network) is also
    // safe to degrade — better to ship a photo with one reference than
    // to fail the call entirely.
    return null;
  }
}

/** Overwrites the anchor object for the given (uid, bucket). The caller
 *  is responsible for only invoking this when the prior anchor date is
 *  not today, so we don't burn writes on every photo. */
export async function saveOutfitAnchor(opts: {
  uid: string;
  bucket: string;
  bytes: Buffer;
}): Promise<string> {
  const path = outfitAnchorPath(opts.uid, opts.bucket);
  await getStorage().bucket().file(path).save(opts.bytes, {
    contentType: "image/webp",
    resumable: false,
    metadata: {
      metadata: {
        uid: opts.uid,
        kind: `outfit-anchor-${opts.bucket}`,
      },
    },
  });
  return path;
}

// Delete every persona asset *except* the reference. Used by regenerate so
// the visible images (headshot, full body) can be redone without re-running
// the expensive reference generation. Outfit anchors are derived assets and
// get swept here too — they'll regenerate on the next chat photo.
export async function deletePersonaDerivedAssets(uid: string): Promise<void> {
  const bucket = getStorage().bucket();
  const [files] = await bucket.getFiles({prefix: `personas/${uid}/`});
  await Promise.all(
    files
      .filter((f) => !f.name.startsWith(referencePrefixFor(uid)))
      .map((f) => f.delete({ignoreNotFound: true}))
  );
}
