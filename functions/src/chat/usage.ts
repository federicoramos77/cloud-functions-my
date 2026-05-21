// Per-day caps and the date-bucket helper that keys them. Both `chat` and
// `generateChatPhoto` write to `users/{uid}/usage/main` and read these
// caps; keep them here so a bump in one place can't drift out of sync
// with the prompt that announces it to the persona.

export const DAILY_MESSAGE_CAP = 200;
export const DAILY_IMAGE_CAP = 5;

export function isoToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Formats `instant` (default: now) as `YYYY-MM-DD` in the given IANA
 * timezone. Falls back to UTC if the zone is unknown or invalid.
 *
 * Used to key the daily-outfit cache on the persona's local date, so two
 * photo requests on the same persona-local date reuse the same outfit
 * even if they cross UTC midnight.
 */
export function isoTodayInZone(zone: string, instant: Date = new Date()): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(instant);
  } catch {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(instant);
  }
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

/**
 * Outfit-bucket key used both as a Firestore field name on `usage/main`
 * and as the suffix of the Storage anchor object path. Mirrors the dress
 * codes from `classifyScene` plus a `"default"` bucket for scenes that
 * don't trigger any rule.
 *
 * The persistence shape for each bucket lives on `users/{uid}/usage/main`
 * as `outfitAnchors.{bucket}` and is described by `OutfitAnchorEntry`.
 */
export type OutfitBucket =
  | "default"
  | "gym"
  | "beach"
  | "swim"
  | "formal"
  | "sleep";

/**
 * Per-bucket outfit + anchor record. Stored at
 * `users/{uid}/usage/main.outfitAnchors.{bucket}`.
 *
 * `savedAtMs` is the wall-clock time the Storage anchor was written, used
 * to gate freshness against the bucket's TTL (see `OUTFIT_TTL_MS`). When
 * fresh, both the cached `outfit` text AND the Storage object at
 * `personas/{uid}/outfit-anchor-{bucket}.webp` are reused — so chat and
 * proactive photos share a single outfit + visual reference per bucket.
 *
 * `outfit` is the text description used in the photo prompt. For scene
 * buckets (gym/beach/…) this is a copy of `wardrobe.sceneOutfits[bucket]`
 * and stays effectively constant; for the `default` bucket it's a freshly
 * picked outfit (see `pickCurrentOutfit`) so the persona can "change
 * clothes" a couple times a day.
 */
export interface OutfitAnchorEntry {
  savedAtMs: number;
  outfit: string;
}

/** Map persisted at `users/{uid}/usage/main.outfitAnchors`. Pre-TTL
 *  date-string entries are silently treated as expired by `isAnchorFresh`. */
export type OutfitAnchorMap = Partial<Record<OutfitBucket, OutfitAnchorEntry>>;

/**
 * TTL per bucket, in milliseconds. `default` is short so the persona's
 * everyday clothes rotate through the day (morning vs afternoon vs
 * evening). Scene buckets are longer because doing the same scene twice
 * in a day (two gym sessions, two beach trips) should still look like
 * the same gear.
 */
export const OUTFIT_TTL_MS: Record<OutfitBucket, number> = {
  default: 4 * 60 * 60 * 1000,
  gym: 24 * 60 * 60 * 1000,
  beach: 24 * 60 * 60 * 1000,
  swim: 24 * 60 * 60 * 1000,
  formal: 24 * 60 * 60 * 1000,
  sleep: 24 * 60 * 60 * 1000,
};

/** Pure: does the bucket entry still count as fresh at `nowMs`? */
export function isAnchorFresh(
  entry: OutfitAnchorEntry | undefined,
  bucket: OutfitBucket,
  nowMs: number
): boolean {
  if (!entry || typeof entry.savedAtMs !== "number") return false;
  if (typeof entry.outfit !== "string" || !entry.outfit.trim()) return false;
  return nowMs - entry.savedAtMs < OUTFIT_TTL_MS[bucket];
}
