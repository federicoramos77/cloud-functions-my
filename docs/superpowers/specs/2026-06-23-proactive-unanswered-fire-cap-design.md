# Proactive: hard cap on unanswered fires

**Date:** 2026-06-23
**Scope:** Cloud Functions only (`cloud-functions-my/functions`). No iOS or Firestore-rules changes.

## Problem

The persona can send a long run of proactive messages without the user ever
replying (observed: ~5 separate fires, several bubbles each, all unanswered).
This reads as spammy and clingy.

The proactive scheduler already throttles unanswered runs via `restraint()` in
`src/proactive/probability.ts`, but it floors at `0.15` (15% of normal
probability) and never reaches zero. Over a day of ticks that residual
probability still lets the persona keep firing. The goal is a **hard stop**.

## Goal

After **5 consecutive unanswered proactive fires**, the persona goes fully
silent — no generation, no push — until the user sends a message. Sending a
message resets the run and proactive behaviour resumes normally.

- "Fire" = one proactive send (may contain multiple bubbles + an optional
  photo). This is exactly the unit the existing `unansweredFiresInRow` counter
  tracks. We are **not** counting individual bubbles.
- Resume condition: **only** a user reply. No time-based auto-resume.

## Existing machinery (no change required)

- `users/{uid}/lifeClock/main.unansweredFiresInRow` increments by 1 on every
  successful fire (`tickProactiveLifeClock.ts`, the `update()` after the
  response doc is written).
- The same counter is reset to `0` whenever the user sends a message via the
  `chat` callable (`src/chat/chat.ts`, the `lifeClock/main` merge write).
- `fireProbability()` multiplies `restraint(unansweredFiresInRow)` into the
  per-tick fire probability; the scheduler fires only when
  `Math.random() < p`.

Because increment-on-fire and reset-on-reply already exist and are correct, the
feature reduces to making `restraint()` return `0` at the cap.

## Change

Single pure function in `src/proactive/probability.ts`:

```ts
export const MAX_UNANSWERED_FIRES = 5;

export function restraint(unansweredInRow: number): number {
  if (unansweredInRow >= MAX_UNANSWERED_FIRES) return 0.0; // hard stop
  if (unansweredInRow >= 2) return 0.15;
  if (unansweredInRow === 1) return 0.6;
  return 1.0;
}
```

## End-to-end behaviour

- The counter reaches `5` after the 5th fire (`0 → 1 → 2 → 3 → 4 → 5`). On the
  next tick `restraint(5) → 0`, so `fireProbability → 0`. Since
  `Math.random()` is always `>= 0`, the tick always takes the `noFire`
  branch: it slides `nextTickAt` forward and returns. The user therefore
  receives **at most 5** unanswered proactive fires, then silence.
- The `noFire` branch exits **before** the context read and before any
  OpenAI/Replicate call or push — capped users are cheap to evaluate.
- A user reply hits the existing `lifeClock/main` reset in `chat.ts`, setting
  `unansweredFiresInRow: 0`. `restraint(0) → 1.0` and proactive behaviour
  resumes on the next eligible tick. No new reset logic needed.

## Deliberately out of scope (YAGNI)

- **No scheduler/cron change.** A capped user is still queried every tick by
  the `collectionGroup("lifeClock")` range query and exits at the probability
  gate. This adds no cost beyond what dormant users already incur, and keeps
  the change to one pure function. Re-arming `nextTickAt` to skip capped users
  would require a coordinated change in `chat.ts` to reschedule on reply — not
  worth it for this feature.
- **No time-based auto-resume.** Per decision: resume only on user reply.
- **Cap is a named constant**, not Remote Config or per-persona. Can be lifted
  later if needed.

## Testing

`src/proactive/probability.test.ts` (new), using the repo's existing
`node:test` + `node:assert/strict` convention (see
`validateProactiveContext.test.ts`). `probability.ts` is pure and deterministic
(no `Date.now`, no `Math.random`), so assertions are exact:

- `restraint()` returns `1.0` at `0`, `0.6` at `1`, `0.15` at `2`–`4`, and
  `0.0` at `5` and above (spot-check e.g. `5`, `6`, `10`).
- `fireProbability()` collapses to exactly `0` once `unansweredFiresInRow`
  reaches `MAX_UNANSWERED_FIRES`, regardless of the other inputs (frequency,
  hour, mood, time since last fire) — i.e. the cap dominates.
- Sanity: just below the cap (`4`) with otherwise-favourable inputs yields a
  strictly positive probability, confirming the cap is the thing doing the
  stopping.

## Verification

- `npm run lint` and `npm run build` clean.
- New tests pass.
