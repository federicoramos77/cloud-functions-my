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
 * Shape of the cached daily outfit stored on `users/{uid}/usage/main`.
 * Read + (re)written by `generateChatPhoto`.
 */
export interface DailyOutfitCache {
  date: string; // YYYY-MM-DD in persona's local timezone
  description: string; // one sentence, ≤200 chars
}

/**
 * Outfit-bucket key used both as a Firestore field name on `usage/main`
 * and as the suffix of the Storage anchor object path. Mirrors the dress
 * codes from `classifyScene` plus a `"default"` bucket for scenes that
 * don't trigger any rule (everyday daily outfit).
 *
 * Stored field: `outfitAnchors.{bucket} = "YYYY-MM-DD"`. When the cached
 * date matches the persona's local today, the Storage object at
 * `personas/{uid}/outfit-anchor-{bucket}.webp` is reused as a second
 * `inputImages` entry to gpt-image-2 so subsequent same-day, same-bucket
 * photos render the same clothes (not just the same outfit text).
 */
export type OutfitBucket =
  | "default"
  | "gym"
  | "beach"
  | "swim"
  | "formal"
  | "sleep";
