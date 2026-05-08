// Wire shapes shared between the proactive callables, the scheduler, and
// the iOS client. Privacy-first: chat history and memory are sent inline
// with each call and never persisted server-side. Mirror these in Swift
// (My/Services/Models/ProactiveDTO.swift) and keep names + types in sync.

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
  // Denormalised mirrors of fields that live elsewhere (persona doc,
  // fcmTokens doc). Kept here so the scheduler's collectionGroup query on
  // `nextTickAt` returns a self-sufficient row — no per-user follow-up
  // reads on no-fire ticks. Optional because pre-refactor docs may exist
  // without them; mirrorToLifeClock backfills on the next mirroring write.
  textingFrequency?: TextingFrequency;
  userTimeZone?: string;
  fcmToken?: string | null;
}

export type ProactivePingStatus =
  | "queued" | "claimed" | "delivered" | "expired";

export interface ProactivePingDoc {
  pingId: string;
  archetype: ProactiveArchetype;
  livedEventId: string | null;
  status: ProactivePingStatus;
  createdAt: FirebaseFirestore.Timestamp;
  claimedAt: FirebaseFirestore.Timestamp | null;
  deliveredAt: FirebaseFirestore.Timestamp | null;
  // Firestore TTL deletes on this field — configure the policy in the
  // Firestore console (one-time): users/*/proactivePings/*.expiresAt.
  expiresAt: FirebaseFirestore.Timestamp;
}

// === Wire types — proactiveMessage callable ===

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

export interface ProactiveImageHint {
  kind: "selfie" | "contextual";
  scene: string;
  caption: string | null;
}

export interface ProactiveMessageRequest {
  pingId: string;
  context: ProactiveContextBundle;
}

export interface ProactiveMessageResponse {
  bubbles: ProactiveBubble[];
  imageHint: ProactiveImageHint | null;
  // Set when bubbles were generated; null when alreadyClaimed.
  archetype: ProactiveArchetype | null;
  alreadyClaimed: boolean;
}

// === Wire types — generateChatTimeImage callable (Phase 3 stub; declared
// here so iOS can compile against the future shape) ===

export interface GenerateChatTimeImageRequest {
  pingId: string;
  hint: ProactiveImageHint;
}

export interface GenerateChatTimeImageResponse {
  kind: "selfie" | "contextual";
  base64Image: string;
  mimeType: "image/webp";
  caption: string | null;
}

// === Wire types — setUserTimeZone callable ===

export interface SetUserTimeZoneRequest {
  timeZone: string;
}

export interface SetUserTimeZoneResponse {
  ok: boolean;
}
