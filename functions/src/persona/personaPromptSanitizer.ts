import * as logger from "firebase-functions/logger";
import OpenAI from "openai";

const SANITIZE_MODEL = "gpt-5.4-mini";

/**
 * Rewrites a user-supplied physical-appearance description so it passes
 * gpt-image-2 content moderation while preserving as much of the visual
 * intent as possible. Used as a one-shot fallback after E005 (sensitive
 * content) on the persona reference-sheet generation.
 */
export async function sanitizeAppearancePrompt(args: {
  original: string;
  openai: OpenAI;
  uid: string;
}): Promise<string> {
  const {original, openai, uid} = args;

  const system = [
    "You rewrite physical-appearance descriptions so they pass image-generation",
    "content moderation while preserving the original visual intent as faithfully",
    "as possible. Output is fed into a photographic character-sheet prompt.",
    "",
    "Rules:",
    "- Strip any reference to real, named public figures, celebrities, or",
    "  politicians. Replace with a generic descriptor that captures their look",
    "  (build, hair, ethnicity, vibe).",
    "- Strip any sexual, suggestive, nude, or partially-clothed framing. The",
    "  output is for a fully-clothed casual portrait.",
    "- Strip any reference to violence, weapons, blood, or injury.",
    "- Never describe a minor. If the original implies under-18, default to a",
    "  generic adult description and drop any age cue.",
    "- Keep ethnicity, hair color/style, eye color, body type, clothing style,",
    "  and benign vibe descriptors intact.",
    "- Output a single descriptive paragraph. No labels, no quotes, no preamble.",
  ].join("\n");

  const result = await openai.responses.create({
    model: SANITIZE_MODEL,
    input: [
      {role: "system", content: system},
      {role: "user", content: original},
    ],
    stream: false,
    user: uid,
    text: {
      format: {
        type: "json_schema",
        name: "sanitized_appearance",
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["rewritten"],
          properties: {
            rewritten: {type: "string", minLength: 12, maxLength: 1500},
          },
        },
        strict: true,
      },
    },
  });

  const raw = result.output_text;
  if (!raw) {
    throw new Error("sanitizeAppearancePrompt: empty output");
  }
  let parsed: {rewritten?: unknown};
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.error("sanitizeAppearancePrompt: bad JSON", {uid, raw: raw.slice(0, 500)});
    throw new Error("sanitizeAppearancePrompt: invalid JSON");
  }
  if (typeof parsed.rewritten !== "string" || parsed.rewritten.trim().length < 12) {
    throw new Error("sanitizeAppearancePrompt: unusable output");
  }
  const rewritten = parsed.rewritten.trim();
  logger.info("sanitizeAppearancePrompt: rewrote prompt", {
    uid,
    originalLen: original.length,
    rewrittenLen: rewritten.length,
  });
  return rewritten;
}

/**
 * Rewrites a chat photo scene description so it passes the image model's content
 * moderation. Used as a one-shot fallback after E005 on chat-time photo
 * generation. The scene comes from the persona LLM, so most rewrites just
 * tone down framing rather than change intent.
 */
export async function sanitizeChatScene(args: {
  original: string;
  openai: OpenAI;
  uid: string;
}): Promise<string> {
  const {original, openai, uid} = args;

  const system = [
    "You rewrite chat-photo scene descriptions so they pass image-generation",
    "content moderation while preserving the original intent. The output is",
    "a casual everyday photo a friend would text — fully clothed, non-violent,",
    "non-sexual.",
    "",
    "Rules:",
    "- Strip nudity, sexual framing, or suggestive poses. Replace with a",
    "  fully-clothed equivalent.",
    "- Strip violence, weapons, blood, injury, or gore.",
    "- Strip references to real, named public figures or copyrighted",
    "  characters.",
    "- Keep the location, activity, vibe, and lighting cues when benign.",
    "- Output a single descriptive sentence or short paragraph. No labels,",
    "  no quotes, no preamble.",
  ].join("\n");

  const result = await openai.responses.create({
    model: SANITIZE_MODEL,
    input: [
      {role: "system", content: system},
      {role: "user", content: original},
    ],
    stream: false,
    user: uid,
    text: {
      format: {
        type: "json_schema",
        name: "sanitized_scene",
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["rewritten"],
          properties: {
            rewritten: {type: "string", minLength: 4, maxLength: 800},
          },
        },
        strict: true,
      },
    },
  });

  const raw = result.output_text;
  if (!raw) {
    throw new Error("sanitizeChatScene: empty output");
  }
  let parsed: {rewritten?: unknown};
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.error("sanitizeChatScene: bad JSON", {uid, raw: raw.slice(0, 500)});
    throw new Error("sanitizeChatScene: invalid JSON");
  }
  if (typeof parsed.rewritten !== "string" || parsed.rewritten.trim().length < 4) {
    throw new Error("sanitizeChatScene: unusable output");
  }
  const rewritten = parsed.rewritten.trim();
  logger.info("sanitizeChatScene: rewrote scene", {
    uid,
    originalLen: original.length,
    rewrittenLen: rewritten.length,
  });
  return rewritten;
}
