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
 * Eight day-part buckets keyed off a 0–23 local hour. Shared between the
 * persona system prompt (`dayPart`) and the outfit picker so the model
 * sees the same vocabulary across both surfaces.
 */
export function dayPartFromHour(hour: number): string {
  if (hour < 5) return "late night";
  if (hour < 8) return "early morning";
  if (hour < 11) return "morning";
  if (hour < 14) return "midday";
  if (hour < 17) return "afternoon";
  if (hour < 21) return "evening";
  if (hour < 24) return "late evening";
  return "late night";
}

export function dayPart(iso: string, tz: string): string {
  return dayPartFromHour(localHour(iso, tz));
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

/**
 * Result of describing the gap between the user's last message and now. The
 * `label` slots into the "Last time you texted: X" line; `isSessionBoundary`
 * tells the prompt whether to add the "new session, don't continue the old
 * topic seamlessly" directive (overnight gap, multi-day gap, or any gap that
 * crosses a calendar date in the user's local timezone).
 */
export interface GapDescription {
  label: string;
  isSessionBoundary: boolean;
}

const SESSION_BOUNDARY_MIN_MIN = 6 * 60;

/**
 * Calendar-aware version of `bucketMinutesSinceLastMessage`. Crucially:
 *
 * - A 14-hour gap that spans a sleep cycle (last message late at night, now
 *   the next morning) reads as "late last night" with a session boundary —
 *   the model treats the user's new message as a fresh moment, not a
 *   continuation of yesterday's thread.
 * - A 14-hour gap within a single day (rare but possible: woke up 6am,
 *   replied at 8pm) still trips the 6h boundary so the model doesn't
 *   pretend the conversation never paused.
 * - Sub-hour gaps return null (mid-flow noise).
 */
export function describeGap(
  lastISO: string,
  nowISO: string,
  userTz: string
): GapDescription | null {
  const lastMs = new Date(lastISO).getTime();
  const nowMs = new Date(nowISO).getTime();
  const minutes = Math.max(0, Math.floor((nowMs - lastMs) / 60_000));
  if (minutes < 60) return null;

  const lastDate = localDateKey(lastISO, userTz);
  const nowDate = localDateKey(nowISO, userTz);
  const dayGap = daysBetweenDateKeys(lastDate, nowDate);

  if (dayGap === 0) {
    if (minutes < 180) return {label: "a couple of hours ago", isSessionBoundary: false};
    // Same local day but > 6h apart — treat as boundary even though no
    // calendar rollover occurred.
    return {
      label: "earlier today",
      isSessionBoundary: minutes >= SESSION_BOUNDARY_MIN_MIN,
    };
  }

  if (dayGap === 1) {
    // Cross-day gap. Flavour the label by when the user last wrote: a
    // "late last night" reply leans on the sleep-cycle reading; an
    // "afternoon yesterday" gap is just a full day off.
    const lastHour = localHour(lastISO, userTz);
    let label = "yesterday";
    if (lastHour >= 22 || lastHour < 5) label = "late last night";
    else if (lastHour >= 18) label = "last night";
    return {label, isSessionBoundary: true};
  }

  if (dayGap < 7) return {label: `${dayGap} days ago`, isSessionBoundary: true};
  if (dayGap < 14) return {label: "a week ago", isSessionBoundary: true};
  if (dayGap < 30) {
    const weeks = Math.floor(dayGap / 7);
    return {label: `${weeks} weeks ago`, isSessionBoundary: true};
  }
  return {label: "over a month ago", isSessionBoundary: true};
}

export function localDateKey(iso: string, tz: string): string {
  const fmt = new Intl.DateTimeFormat(FIXED_LOCALE, {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  // Intl formats as "MM/DD/YYYY" for en-US; normalise to YYYY-MM-DD for
  // calendar-arithmetic friendliness.
  const parts = fmt.formatToParts(new Date(iso));
  const y = parts.find((p) => p.type === "year")?.value ?? "0000";
  const m = parts.find((p) => p.type === "month")?.value ?? "00";
  const d = parts.find((p) => p.type === "day")?.value ?? "00";
  return `${y}-${m}-${d}`;
}

export function daysBetweenDateKeys(a: string, b: string): number {
  // UTC parse is intentional — we just want the integer-day delta between
  // two YYYY-MM-DD strings derived already in the target tz.
  const aMs = Date.parse(`${a}T00:00:00Z`);
  const bMs = Date.parse(`${b}T00:00:00Z`);
  return Math.round((bMs - aMs) / 86_400_000);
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
