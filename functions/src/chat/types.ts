// Wire shapes for the `chat` and `generateChatPhoto` callables. Keep in sync
// with the Swift `ChatRequest` / `StreamEvent` / `Persona` types.

import {
  Gender,
  PersonaBackstory,
  Relationship,
  TextingFrequency,
  TextingStyle,
} from "../persona/types.js";
import {PhotoFraming} from "./photoPrompt.js";

/**
 * Sent by the iOS client. The persona descriptor mirrors the Firestore
 * persona doc but is sent inline so the function stays stateless.
 * History contains the recent conversation, last entry being the user's
 * new message that just got optimistically appended client-side.
 *
 * `memories` are short, declarative facts the user has accumulated about
 * themselves on-device (privacy-first: never persisted server-side). They
 * are folded into the system prompt for this turn only.
 *
 * `personaSelfFacts` are short declarative facts the persona has invented
 * about itself in earlier conversations and committed to remembering. Same
 * privacy posture (on-device only) and same per-turn injection.
 */
export interface ChatRequest {
  userMessageId: string;
  persona: PersonaContext;
  history: ChatHistoryItem[];
  memories?: string[];
  personaSelfFacts?: string[];
  /** IANA timezone of the user's device (e.g. "Europe/Madrid"). */
  userTimezone: string;
  /** ISO 8601 with offset, e.g. "2026-05-09T23:14:00-03:00". */
  userNowISO: string;
  /** ISO 8601 of the previous message in the local store. Omitted on
   *  the very first conversation (empty store). */
  lastMessageISO?: string;
}

export interface PersonaContext {
  displayName: string;
  relationship: Relationship;
  age?: number;
  gender: Gender;
  personalityTraits: string[];
  interests: string[];
  textingStyle: TextingStyle;
  textingFrequency: TextingFrequency;
  backstory?: PersonaBackstory;
}

export interface HistoryTurn {
  role: "user" | "assistant";
  text: string;
}

// Each chat exchange rewrites the stored proactive context from this window,
// so the chat window and the stored context share one cap.
export const MAX_HISTORY = 60;

export interface ChatHistoryItem extends HistoryTurn {
  // Only ever set on the latest user entry — older user photos are collapsed
  // to a "[I sent a photo]" text placeholder before they're sent up. Bytes
  // are forwarded to the model in-flight only and never persisted server-side.
  imageBase64?: string;
  imageMimeType?: string;
  /** ISO 8601 with offset: when the message was written on-device. */
  sentAtISO?: string;
}

/**
 * Bubbles, photo intent, and fact candidates all come straight off the same
 * structured-output LLM call (no second extractor round-trip). Bubbles are
 * delivered to the client through the response doc at
 * `users/{uid}/chatResponses/{responseId}`, paced server-side so they keep
 * arriving even when the app is backgrounded (and a per-bubble FCM push
 * fires when the user is not foreground).
 */
export interface ChatBubble {
  id: string;
  text: string;
}

export interface ChatPhotoIntent {
  id: string;
  scene: string;
  framing: PhotoFraming;
}

export interface ChatUserFactCandidate {
  text: string;
  importance: number;
}

export type SelfFactKind = "identity" | "anecdote" | "preference" | "ongoing";

export const SELF_FACT_KINDS: ReadonlySet<SelfFactKind> = new Set([
  "identity",
  "anecdote",
  "preference",
  "ongoing",
]);

export interface ChatSelfFactCandidate {
  text: string;
  kind: SelfFactKind;
  importance: number;
}

/**
 * Shape returned synchronously from the `chat` callable. The bubbles aren't
 * inline — clients observe the response doc whose path is reconstructible
 * from `responseId`. `ok: false` covers fast-path failures (auth, validation
 * fall-through, daily cap) where no doc was created; `errorCode` /
 * `errorMessage` carry the user-facing reason.
 */
export interface ChatResponse {
  ok: boolean;
  responseId?: string;
  errorCode?: string;
  errorMessage?: string;
  /** True when this call attached to a turn another invocation already
   *  claimed; no new generation was started. */
  alreadyClaimed?: boolean;
}

/**
 * Status of a per-turn response doc at
 * `users/{uid}/chatResponses/{responseId}`.
 *
 * generating: function received the request, doc created, LLM call in flight.
 * delivering: bubbles are being written to the doc with realistic delays.
 * done: all bubbles + photoIntent + fact candidates committed; client deletes.
 * error: generation/delivery failed mid-flight; `errorMessage` is set.
 */
export type ChatResponseStatus =
  | "generating"
  | "delivering"
  | "done"
  | "error";

/**
 * Single bubble as it lives inside the response doc. `sequence` is the
 * 0-based index in the model's output; clients render bubbles in this order
 * even if Firestore snapshots arrive out of order. `deliveredAtMs` is the
 * server's `Date.now()` when the bubble was appended (we can't use
 * `serverTimestamp()` inside an array element).
 */
export interface ChatResponseDocBubble {
  id: string;
  text: string;
  sequence: number;
  deliveredAtMs: number;
}

/**
 * Inline image payload attached to a chat response by the chat callable's
 * follow-up photo pass. Bytes ride inside the response doc rather than via
 * Storage (privacy posture: chat-time images stay on-device once delivered),
 * compressed to webp ~720px wide to stay well under Firestore's 1MB cap.
 */
export interface ChatResponseDocImage {
  /** Compressed image bytes as base64. */
  base64Image: string;
  /** Always "image/webp" today; carried explicitly for forward compat. */
  mimeType: string;
  /** Echoes `photoIntent.id` — clients key the assistant photo bubble off it. */
  intentId: string;
  /** Framing the persona requested (replayed on regenerate). */
  framing: "selfie" | "pov";
  /** Scene description the persona "described" when sending the photo,
   *  echoed back so the iOS client can persist it on the local message. */
  scene: string;
}

/**
 * Wire shape of `users/{uid}/chatResponses/{responseId}`. Created by the
 * `chat` callable, populated bubble-by-bubble, marked `done`, and deleted
 * by the iOS client once all bubbles + (optionally) the photo have been
 * persisted to SwiftData. `expiresAt` is a TTL backstop for force-kill /
 * network-drop cases.
 *
 * For a turn with `photoIntent` set, `status: done` means *the bubbles* are
 * done. The image arrives in a follow-up `.update()` that sets `image: {...}`
 * (success) or `imageFailed: true` (give up). iOS waits for one of those
 * before declaring the turn complete and deleting the doc.
 */
export interface ChatResponseDoc {
  responseId: string;
  userMessageId: string;
  status: ChatResponseStatus;
  bubbles: ChatResponseDocBubble[];
  photoIntent?: ChatPhotoIntent;
  /** Populated by the chat callable's follow-up photo pass when generation
   *  succeeded. Absent (or null) while generation is in flight. */
  image?: ChatResponseDocImage | null;
  /** Set to true when generation gave up (model error, oversize, sensitive
   *  content). iOS surfaces this as `.photoFailed` so the turn doesn't
   *  hang forever waiting on an image that will never land. */
  imageFailed?: boolean;
  userFactCandidates: ChatUserFactCandidate[];
  selfFactCandidates: ChatSelfFactCandidate[];
  errorCode?: string;
  errorMessage?: string;
}

