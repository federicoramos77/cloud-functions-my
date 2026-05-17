// Wire shapes shared between the proactive callables, the scheduler, and
// the iOS client. Mirror these in Swift
// (My/Services/Models/ProactiveDTO.swift) and keep names + types in sync.
//
// Privacy posture: chat history + memories + personaSelfFacts are
// persisted server-side at users/{uid}/proactiveContext/main with a
// short TTL so the cron has enough context to generate a proactive
// message on its own. This is the one place outside the persona doc
// where user-derived chat content lives on Firestore. Trade-off
// explicitly accepted in favour of reliable proactive delivery (silent
// push is throttled by iOS and can't carry enough payload to drive
// generation on-device on wake).

import {PersonaContext} from "../chat/types.js";
import {TextingFrequency} from "../persona/types.js";

// === Archetypes ===

export type ProactiveArchetype =
  | "lived-experience"
  | "follow-up"
  | "spontaneous"
  | "photo-moment";

export const PROACTIVE_ARCHETYPES: ReadonlySet<ProactiveArchetype> = new Set([
  "lived-experience",
  "follow-up",
  "spontaneous",
  "photo-moment",
]);

// === Mood ===

export type ProactiveMood =
  | "neutral" | "good" | "tired" | "playful" | "blue" | "busy";

export const PROACTIVE_MOODS: ReadonlySet<ProactiveMood> = new Set([
  "neutral", "good", "tired", "playful", "blue", "busy",
]);

// === Lived events ring (Phase 4 fully populates this; Phase 1 leaves it empty) ===

export interface LivedEvent {
  id: string;
  summary: string;
  kind: "routine" | "outing" | "media" | "weather" | "memory";
  tag: string;
  createdAt: FirebaseFirestore.Timestamp;
  used: boolean;
}

// === Firestore docs ===

export interface LifeClockDoc {
  nextTickAt: FirebaseFirestore.Timestamp;
  lastTickAt: FirebaseFirestore.Timestamp | null;
  lastFireAt: FirebaseFirestore.Timestamp | null;
  lastUserActivityAt: FirebaseFirestore.Timestamp;
  unansweredFiresInRow: number;
  mood: ProactiveMood;
  moodSetAt: FirebaseFirestore.Timestamp;
  livedEvents: LivedEvent[];
  // Denormalised mirrors of fields that live on the persona doc. Kept here
  // so the scheduler's collectionGroup query on `nextTickAt` returns a
  // self-sufficient row for the gating logic — no per-user follow-up reads
  // on no-fire ticks. Optional because pre-refactor docs may exist without
  // them; mirrorToLifeClock backfills on the next mirroring write. The
  // FCM token is intentionally NOT mirrored — the cron reads
  // users/{uid}/fcmTokens/main directly to avoid drift on rotation.
  textingFrequency?: TextingFrequency;
  userTimeZone?: string;
}

// Persisted at users/{uid}/proactiveContext/main by setProactiveContext.
// iOS overwrites this on scenePhase → .background; the cron reads it
// when it fires. Server-side residency is bounded by the TTL policy on
// `expiresAt` (configure once in Firestore console:
// users/*/proactiveContext/*.expiresAt).
export interface ProactiveContextDoc {
  history: Array<{role: "user" | "assistant"; text: string}>;
  memories: string[];
  personaSelfFacts: string[];
  persona: PersonaContext;
  localNow: {iso: string; hour: number};
  updatedAt: FirebaseFirestore.Timestamp;
  expiresAt: FirebaseFirestore.Timestamp;
}

// Persisted at users/{uid}/proactiveResponses/{pingId} by the cron after
// generation. iOS listens to the collection, persists each new doc into
// the local SwiftData chat, then deletes the doc. TTL is a backstop for
// the rare case where the listener never gets a chance to clean up
// (uninstall, permission revoke). Configure once:
// users/*/proactiveResponses/*.expiresAt.
export interface ProactiveResponseDoc {
  pingId: string;
  archetype: ProactiveArchetype;
  bubbles: ProactiveBubble[];
  // Populated by a `.update()` after the bubble text doc + push are
  // already in flight (so the user gets the text immediately, then the
  // photo lands a few seconds later). Always null on initial write;
  // remains null when the archetype isn't a photo-moment or the image
  // pipeline failed / was over the size cap.
  image: ProactiveImage | null;
  createdAt: FirebaseFirestore.Timestamp;
  expiresAt: FirebaseFirestore.Timestamp;
}

// === Wire types — inline photo payload ===

// Carried inline inside the response doc rather than a Storage URL — chat-
// time images live only on-device per the privacy posture; the server-side
// doc is deleted by the iOS listener after pickup.
export interface ProactiveImage {
  base64Image: string;
  mimeType: "image/webp";
  caption: string | null;
}

// === Wire types — proactive context bundle ===

export interface ProactiveContextBundle {
  history: Array<{role: "user" | "assistant"; text: string}>;
  memories: string[];
  // Persona's own self-facts invented in earlier conversations. Same wire
  // shape as `memories`; folded into the proactive system prompt so a
  // spontaneous ping doesn't contradict facts the persona committed to in
  // chat (e.g., "my mom Carla just called").
  personaSelfFacts?: string[];
  persona: PersonaContext;
  // Confirmed by the device at call time so the function isn't relying on
  // a possibly-stale userTimeZone in the persona doc.
  localNow: {iso: string; hour: number};
}

export interface ProactiveBubble {
  id: string;
  text: string;
  // Pacing hint for the client's bubble-replay loop. Client may override.
  displayDelayMs: number;
}

// Scene extracted from the bubble generator's output for the photo-moment
// archetype. Server-internal only — the cron uses it to drive image gen
// and never persists it; the iOS app only ever sees the final `ProactiveImage`
// on the response doc.
export interface ProactiveImageHint {
  scene: string;
  caption: string | null;
}

// === Wire types — setUserTimeZone callable ===

export interface SetUserTimeZoneRequest {
  timeZone: string;
}

export interface SetUserTimeZoneResponse {
  ok: boolean;
}

// === Wire types — setProactiveContext callable ===

// Request is the bundle itself — the callable wraps it with TTL and
// updatedAt before persisting.
export type SetProactiveContextRequest = ProactiveContextBundle;

export interface SetProactiveContextResponse {
  ok: boolean;
}
