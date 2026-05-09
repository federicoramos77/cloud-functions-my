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

export interface ChatHistoryItem {
  role: "user" | "assistant";
  text: string;
  // Only ever set on the latest user entry — older user photos are collapsed
  // to a "[I sent a photo]" text placeholder before they're sent up. Bytes
  // are forwarded to the model in-flight only and never persisted server-side.
  imageBase64?: string;
  imageMimeType?: string;
}

/**
 * Single response returned by the `chat` callable. The client paces the
 * bubbles locally with a typing indicator + per-bubble delay. If the model
 * asked for a photo, `photoIntent` is set and the client follows up with a
 * `generateChatPhoto` call passing the scene back; the indicator stays up
 * during that second round trip so the user knows not to spam more
 * messages.
 *
 * Both candidate arrays come straight off the same chat LLM call (no second
 * extractor round-trip). `userFactCandidates` are user-about-self facts the
 * client persists in MemoryRepository. `selfFactCandidates` are facts the
 * persona invented about itself; client persists in PersonaSelfFactRepository
 * (hidden from the user).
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

export interface ChatResponse {
  ok: boolean;
  bubbles: ChatBubble[];
  photoIntent?: ChatPhotoIntent;
  userFactCandidates: ChatUserFactCandidate[];
  selfFactCandidates: ChatSelfFactCandidate[];
  responseId: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface GenerateChatPhotoRequest {
  scene: string;
  persona: PersonaContext;
  framing: PhotoFraming;
}

export interface GenerateChatPhotoResponse {
  ok: boolean;
  base64Image?: string;
  mimeType?: string;
  errorCode?: string;
}
