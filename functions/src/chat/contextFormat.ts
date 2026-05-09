/**
 * Pure formatting helpers for the persona system-prompt situational-context
 * block. Stateless. Locale is fixed to en-US so the model sees consistent
 * strings regardless of where the function is running.
 */

const FIXED_LOCALE = "en-US";

/**
 * Drop the IANA continent/region prefix and replace underscores with spaces.
 * "America/Argentina/Buenos_Aires" → "Buenos Aires".
 */
export function prettyTzLabel(tz: string): string {
  if (tz === "UTC" || !tz.includes("/")) return tz;
  const parts = tz.split("/");
  const tail = parts[parts.length - 1] ?? tz;
  return tail.replace(/_/g, " ");
}

/**
 * "Saturday, May 9, 2026, around 11pm" — for use inside the prompt's
 * "Right now:" block. Hours are always 12h with am/pm; minutes are
 * collapsed to the nearest hour ("around 11pm" not "10:53pm") because the
 * model doesn't need clock-precision and prose with exact minutes reads
 * robotic.
 */
export function formatTimeOfDay(iso: string, tz: string): string {
  const date = new Date(iso);
  const dateFmt = new Intl.DateTimeFormat(FIXED_LOCALE, {
    timeZone: tz,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const hourFmt = new Intl.DateTimeFormat(FIXED_LOCALE, {
    timeZone: tz,
    hour: "numeric",
    hour12: true,
  });
  return `${dateFmt.format(date)}, around ${hourFmt.format(date).toLowerCase()}`;
}

/**
 * Eight day-part buckets keyed off the local hour in the given timezone.
 */
export function dayPart(iso: string, tz: string): string {
  const hour = localHour(iso, tz);
  if (hour < 5) return "late night";
  if (hour < 8) return "early morning";
  if (hour < 11) return "morning";
  if (hour < 14) return "midday";
  if (hour < 17) return "afternoon";
  if (hour < 21) return "evening";
  if (hour < 24) return "late evening";
  return "late night";
}

const HOLIDAYS: Record<string, string> = {
  "12-24": "Christmas Eve",
  "12-25": "Christmas Day",
  "12-31": "New Year's Eve",
  "01-01": "New Year's Day",
  "02-14": "Valentine's Day",
};

/**
 * Universal-ish holiday detection in the given tz. Returns the holiday
 * name or null. v1 is intentionally tiny — region-specific holidays are
 * out of scope.
 */
export function holiday(iso: string, tz: string): string | null {
  const fmt = new Intl.DateTimeFormat(FIXED_LOCALE, {
    timeZone: tz,
    month: "2-digit",
    day: "2-digit",
  });
  // Intl emits "MM/DD" for en-US; normalise to "MM-DD".
  const key = fmt.format(new Date(iso)).replace("/", "-");
  return HOLIDAYS[key] ?? null;
}

/**
 * Natural-language bucketing for "how long since the last message" in the
 * system prompt. Returns null when the gap is too small to bother
 * surfacing (mid-conversation noise).
 */
export function bucketMinutesSinceLastMessage(min: number): string | null {
  if (min < 60) return null;
  if (min < 180) return "a couple of hours ago";
  if (min < 480) return "earlier today";
  if (min < 1440) return "earlier today";
  if (min < 2880) return "yesterday";
  if (min < 10080) {
    const days = Math.round(min / 1440);
    return `${days} days ago`;
  }
  if (min < 20160) return "a week ago";
  if (min < 43200) {
    const weeks = Math.floor(min / 10080);
    return `${weeks} weeks ago`;
  }
  return "over a month ago";
}

function localHour(iso: string, tz: string): number {
  const fmt = new Intl.DateTimeFormat(FIXED_LOCALE, {
    timeZone: tz,
    hour: "numeric",
    hour12: false,
  });
  const raw = fmt.format(new Date(iso));
  // Intl with hour12:false sometimes returns "24" for midnight; normalise.
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return 0;
  return n === 24 ? 0 : n;
}
