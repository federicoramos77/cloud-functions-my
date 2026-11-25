import sharp from "sharp";
import {DAILY_IMAGE_CAP, OUTFIT_TTL_MS} from "./usage.js";

interface Fingerprint {
  hash: string;
  rgb: number[];
}

export interface RecentChatPhoto extends Fingerprint {
  responseId: string;
  atMs: number;
}

// A 64-bit difference hash captures the layout across resizes and re-encoding.
// Mean color also distinguishes low-detail shots with similar gradients.
export async function fingerprintPhoto(bytes: Buffer): Promise<Fingerprint> {
  const pixels = await sharp(bytes).rotate().removeAlpha().toColourspace("srgb")
    .resize(9, 8, {fit: "fill"}).raw().toBuffer();
  const rgb = [0, 0, 0];
  const hash = Buffer.alloc(8);
  for (let y = 0; y < 8; y++) {
    let previous = 0;
    for (let x = 0; x < 9; x++) {
      const i = (9 * y + x) * 3;
      const luminance = 299 * pixels[i] + 587 * pixels[i + 1] + 114 * pixels[i + 2];
      if (x > 0 && luminance > previous) hash[y] |= 1 << (x - 1);
      previous = luminance;
      for (let c = 0; c < 3; c++) rgb[c] += pixels[i + c];
    }
  }
  return {hash: hash.toString("hex"), rgb: rgb.map((sum) => Math.round(sum / 72))};
}

function looksAlike(a: Fingerprint, b: Fingerprint): boolean {
  if (a.rgb.some((value, c) => Math.abs(value - b.rgb[c]) > 32)) return false;
  const left = Buffer.from(a.hash, "hex");
  const right = Buffer.from(b.hash, "hex");
  let distance = 0;
  for (let i = 0; i < left.length; i++) {
    let bits = left[i] ^ right[i];
    while (bits) {
      bits &= bits - 1;
      distance++;
    }
  }
  return distance <= 7;
}

/** A null result withholds the image. Call within the transaction that attaches it. */
export function recordDistinctPhoto(prior: RecentChatPhoto[], photo: RecentChatPhoto): RecentChatPhoto[] | null {
  const recent = prior.filter((entry) => photo.atMs - entry.atMs < OUTFIT_TTL_MS.default &&
    entry.responseId !== photo.responseId);
  if (recent.some((entry) => looksAlike(photo, entry))) return null;
  return [...recent, photo].slice(-DAILY_IMAGE_CAP);
}
