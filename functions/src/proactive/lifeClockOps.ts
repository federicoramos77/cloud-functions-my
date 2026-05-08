// Centralised writes for `users/{uid}/lifeClock/main` and the time-zone
// math the scheduler shares with mirror writers. The transactional
// `mirrorToLifeClock` is the only path that creates the doc, so the
// scheduler can rely on every row having scheduler state set.

import {
  getFirestore,
  Timestamp,
  FieldValue,
} from "firebase-admin/firestore";
import {LifeClockDoc, ProactiveMood} from "./types.js";
import {TextingFrequency} from "../persona/types.js";
import {HARD_COOLDOWN_MIN} from "./probability.js";

// Single source of truth shared with the cron schedule string.
export const TICK_INTERVAL_MIN = 15;
// Sleep window: 23:00 (inclusive) to 07:00 (exclusive) local. Inside the
// window `todCurve` is 0, so any tick is guaranteed not to fire.
const SLEEP_END_HOUR = 7;
const SLEEP_START_HOUR = 23;

export interface LifeClockMirrorFields {
  textingFrequency?: TextingFrequency;
  userTimeZone?: string;
  fcmToken?: string | null;
  lastUserActivityAt?: Timestamp | FieldValue;
  unansweredFiresInRow?: number;
}

// Why a transaction: we want "set mirror fields, but seed scheduler state
// (`nextTickAt`, etc.) if it's missing." A plain `set merge` either
// overwrites `nextTickAt` on every call or skips seeding when the doc was
// half-baked by an earlier writer. The transaction reads once, branches,
// writes once.
export async function mirrorToLifeClock(
  uid: string,
  fields: LifeClockMirrorFields
): Promise<void> {
  const ref = getFirestore().doc(`users/${uid}/lifeClock/main`);
  await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ?
      (snap.data() as Partial<LifeClockDoc> | undefined) :
      undefined;

    if (existing?.nextTickAt) {
      tx.set(ref, fields, {merge: true});
      return;
    }

    const nowMs = Date.now();
    const tz = fields.userTimeZone ?? existing?.userTimeZone ?? "UTC";
    const seed: LifeClockDoc = {
      nextTickAt: Timestamp.fromMillis(nextRegularTick(nowMs, tz)),
      lastTickAt: existing?.lastTickAt ?? null,
      lastFireAt: existing?.lastFireAt ?? null,
      lastUserActivityAt:
        existing?.lastUserActivityAt ?? Timestamp.fromMillis(nowMs),
      unansweredFiresInRow: existing?.unansweredFiresInRow ?? 0,
      mood: (existing?.mood as ProactiveMood | undefined) ?? "neutral",
      moodSetAt: existing?.moodSetAt ?? Timestamp.fromMillis(nowMs),
      livedEvents: existing?.livedEvents ?? [],
    };
    tx.set(ref, {...seed, ...fields}, {merge: true});
  });
}

// ============================================================================
// Local-time helpers
// ============================================================================

const hourFormatterCache = new Map<string, Intl.DateTimeFormat>();

function hourFormatter(tz: string): Intl.DateTimeFormat | null {
  const cached = hourFormatterCache.get(tz);
  if (cached) return cached;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    hourFormatterCache.set(tz, fmt);
    return fmt;
  } catch {
    return null;
  }
}

interface LocalParts {
  hour: number;
  minute: number;
  second: number;
}

function localParts(nowMs: number, tz: string): LocalParts {
  const fmt = hourFormatter(tz);
  if (!fmt) {
    const d = new Date(nowMs);
    return {
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
  const parts = fmt.formatToParts(new Date(nowMs));
  return {
    hour: parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10) % 24,
    minute: parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10),
    second: parseInt(parts.find((p) => p.type === "second")?.value ?? "0", 10),
  };
}

export function currentLocalHour(nowMs: number, tz: string): number {
  return localParts(nowMs, tz).hour;
}

// ============================================================================
// nextTick scheduling
// ============================================================================

function jitterMs(): number {
  // ±30s. Stops thousands of users with identical wake-window jumps from
  // landing on the same cron beat at local 07:00.
  return (Math.random() - 0.5) * 60_000;
}

function isSleepHour(hour: number): boolean {
  return hour < SLEEP_END_HOUR || hour >= SLEEP_START_HOUR;
}

// Common body for both regular and post-fire scheduling. If the candidate
// (`now + offsetMin`) is in the waking window, we tick there. If it's in
// sleep, we jump to the next local SLEEP_END_HOUR — burning 16 guaranteed-
// zero polls per night into one.
function nextTickFromOffset(
  nowMs: number,
  tz: string,
  offsetMin: number
): number {
  const candidateMs = nowMs + offsetMin * 60_000;
  const lp = localParts(candidateMs, tz);
  if (!isSleepHour(lp.hour)) {
    return candidateMs + jitterMs();
  }
  const candidateSec = lp.hour * 3600 + lp.minute * 60 + lp.second;
  const targetSec = SLEEP_END_HOUR * 3600;
  const deltaSec = candidateSec < targetSec ?
    targetSec - candidateSec :
    24 * 3600 - candidateSec + targetSec;
  return candidateMs + deltaSec * 1000 + jitterMs();
}

export function nextRegularTick(nowMs: number, tz: string): number {
  return nextTickFromOffset(nowMs, tz, TICK_INTERVAL_MIN);
}

// After a fire, cooldown is 0 for the first HARD_COOLDOWN_MIN minutes,
// so the regular 15-min successor would be a guaranteed dead tick. Skip
// straight to the cooldown floor.
export function nextTickAfterFire(nowMs: number, tz: string): number {
  return nextTickFromOffset(nowMs, tz, HARD_COOLDOWN_MIN);
}
