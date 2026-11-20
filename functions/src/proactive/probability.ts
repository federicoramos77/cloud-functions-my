// Pure math for the proactive fire-decision. Extracted so the scheduler
// stays slim and the formula is unit-testable. All functions here are
// deterministic given their inputs (no Date.now, no Math.random).

import {ProactiveArchetype, ProactiveMood} from "./types.js";

const BASE_RATE_PER_TICK: Record<string, number> = {
  low: 0.04, // ~1–2 fires/day expected
  medium: 0.12, // ~3–5 fires/day expected
  high: 0.25, // ~6–10 fires/day expected
};

const MOOD_MULTIPLIER: Record<ProactiveMood, number> = {
  neutral: 1.0,
  good: 1.2,
  playful: 1.3,
  tired: 0.7,
  blue: 0.6,
  busy: 0.4,
};

export const HARD_COOLDOWN_MIN = 30;

// The persona goes fully silent after this many consecutive unanswered
// proactive fires, resuming only when the user replies (which resets the
// counter via the chat callable). Don't spam someone who's ignoring you.
export const MAX_UNANSWERED_FIRES = 5;

export interface FireProbInput {
  textingFrequency: string;
  localHour: number;
  minsSinceLastFire: number;
  minsSinceUserActivity: number;
  unansweredFiresInRow: number;
  mood: ProactiveMood;
}

export function fireProbability(input: FireProbInput): number {
  const base = BASE_RATE_PER_TICK[input.textingFrequency] ??
    BASE_RATE_PER_TICK.medium;
  // A live chat just ended the same way a ping would have: the persona
  // already had its say, so texting again right away reads as a burst.
  const minsSinceLastSaid = Math.min(input.minsSinceLastFire, input.minsSinceUserActivity);
  return base *
    todCurve(input.localHour) *
    cooldown(minsSinceLastSaid) *
    restraint(input.unansweredFiresInRow) *
    (MOOD_MULTIPLIER[input.mood] ?? 1.0);
}

// Awake-day curve. 23:00–07:00 is sleep (zeroed). 07:00–09:00 ramps up.
// 21:00–23:00 ramps down. The shape is intentionally simple — Phase 4 may
// move to a per-user learned curve.
export function todCurve(hour: number): number {
  if (hour < 7 || hour >= 23) return 0.0;
  if (hour < 9) return (hour - 7) / 2;
  if (hour < 21) return 1.0;
  return (23 - hour) / 2;
}

// Hard cooldown for 30min after last fire, then exponential ramp with
// tau=60min. Two fires within an hour are effectively impossible, three
// within two hours unlikely.
export function cooldown(minsSinceLastFire: number): number {
  if (minsSinceLastFire < HARD_COOLDOWN_MIN) return 0.0;
  return 1 - Math.exp(-(minsSinceLastFire - HARD_COOLDOWN_MIN) / 60);
}

// Persona "respects the silence" — escalating restraint when the user
// hasn't replied to recent proactive messages, ending in a hard stop at
// MAX_UNANSWERED_FIRES. Reset by the chat callable on every successful user
// turn.
export function restraint(unansweredInRow: number): number {
  if (unansweredInRow >= MAX_UNANSWERED_FIRES) return 0.0; // hard stop
  if (unansweredInRow >= 2) return 0.15;
  if (unansweredInRow === 1) return 0.6;
  return 1.0;
}

// Phase 1: only follow-up & spontaneous (the other two depend on a
// non-empty lived-events ring). Phase 4 brings the full distribution:
// lived-experience 50%, follow-up 25%, spontaneous 15%, photo-moment 10%.
// A second follow-up while the first is unanswered chases the same thread
// and reads as nagging, so later pings switch to something unrelated.
export function pickArchetype(
  unansweredFiresInRow: number,
  rng: () => number = Math.random
): ProactiveArchetype {
  if (unansweredFiresInRow > 0) return "spontaneous";
  return rng() < 0.6 ? "follow-up" : "spontaneous";
}
