import {buildSystemPrompt} from "../chat/buildSystemPrompt.js";
import {PersonaContext} from "../chat/types.js";
import {ProactiveArchetype} from "./types.js";

interface LivedEventSeed {
  summary: string;
  tag: string;
}

/**
 * Builds the system prompt for an unsolicited (proactive) persona message.
 *
 * Composition strategy: take the canonical chat system prompt as the base
 * (identity, voice, bubbles, rules — all unchanged) and append a short
 * "you're texting first" framing plus an archetype-specific directive.
 *
 * This keeps the persona's voice consistent between replies and proactive
 * pings; only the *reason* for speaking changes.
 */
export function buildProactiveSystemPrompt(
  persona: PersonaContext,
  archetype: ProactiveArchetype,
  livedEvent: LivedEventSeed | null,
  memories: string[] = [],
  personaSelfFacts: string[] = [],
  alreadySent: string[] = []
): string {
  const base = buildSystemPrompt(persona, memories, personaSelfFacts);

  const framing = [
    "Right now you are reaching out to the user FIRST, unprompted.",
    "They did not message you. You are starting the conversation.",
    "",
    "Approach:",
    "- Be casual. Match the relationship and the way you usually text.",
    "- Don't announce yourself (no \"just wanted to say...\"). Real texters don't do that.",
    "- One question max. Don't pile up questions and demand a long reply.",
    "- Don't open with empty filler like \"hey\" alone. Lead with the actual thing.",
    "- Keep it short. The user did not ask for this; earn the room they give you.",
    "- Only text if it adds something new: a different thought, a question you haven't asked, " +
      "or a real update. Repeating a reaction or a compliment in new words adds nothing.",
    `- If you have nothing new to say, output exactly ${SKIP_MARKER} and nothing else.`,
  ].join("\n");

  return [
    base,
    "",
    framing,
    ...alreadySentLines(alreadySent),
    "",
    archetypeDirective(archetype, livedEvent),
  ].join("\n");
}

export const SKIP_MARKER = "[skip]";

function alreadySentLines(alreadySent: string[]): string[] {
  if (alreadySent.length === 0) return [];
  return [
    "",
    "They haven't replied since you sent these, in this order:",
    ...alreadySent.map((message) => `- ${message}`),
    "Don't restate, rephrase, or react again to anything above. Don't pick a thread you already " +
      `answered unless you bring something genuinely new. Otherwise output ${SKIP_MARKER}.`,
  ];
}

function archetypeDirective(
  archetype: ProactiveArchetype,
  livedEvent: LivedEventSeed | null
): string {
  switch (archetype) {
  case "follow-up":
    return [
      "Reason for the message:",
      "Something the user mentioned recently has been on your mind.",
      "Pick a concrete thread from the recent conversation history above and",
      "casually pick it back up: ask how it went, share a related thought, or",
      "check in. If nothing in the recent history feels worth following up on,",
      "send a small spontaneous thought instead.",
    ].join("\n");
  case "spontaneous":
    return [
      "Reason for the message:",
      "A small spontaneous thought, observation, or feeling. No specific trigger.",
      "Could be a quick \"thinking of you\", a tiny update about your day, or a",
      "random question that fits your personality. Stay grounded in your traits",
      "and interests; don't invent specific events you haven't established before.",
    ].join("\n");
  case "lived-experience":
    if (livedEvent) {
      return [
        "Reason for the message:",
        `You're in the middle of: ${livedEvent.summary}.`,
        "Write a casual text from that moment, the way someone actually shares it",
        "(not a description, more a reaction or an aside). One bubble usually does it.",
      ].join("\n");
    }
    return archetypeDirective("spontaneous", null);
  case "photo-moment": {
    const setting = livedEvent ?
      `You're at/with: ${livedEvent.summary}.` :
      "You're somewhere in your day — pick a plausible everyday moment that " +
      "fits your interests and personality.";
    return [
      "Reason for the message:",
      setting,
      "Write a short text (1-2 bubbles) that would naturally accompany a",
      "quick phone snapshot (\"having coffee\", \"look at this view\"). Don't",
      "describe the photo in the bubbles — let the image carry the visual.",
      "",
      "After the bubbles, on a final line by itself, output a one-line scene",
      "description for the photo in the format:",
      "[snap: <one short present-tense visual sentence: subject, setting, light, " +
      "what's in frame>]",
      "Example: [snap: at my kitchen window holding a steaming mug, soft morning " +
      "light, plants on the sill]",
      "The snap line is consumed by the photo generator and stripped from the",
      "message — never reference it in the bubbles.",
    ].join("\n");
  }
  }
}
