import {consentCheckedFetch, requireAIConsent} from "../privacy/aiConsent.js";
import {onCall, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import OpenAI from "openai";

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const MODERATION_MODEL = "omni-moderation-latest";
const MAX_INPUT_CHARS = 4000;

interface ModerateRequest {
  text: string;
}

interface ModerateResponse {
  flagged: boolean;
  categories: string[];
}

function getOpenAI(uid: string): OpenAI {
  return new OpenAI({
    apiKey: OPENAI_API_KEY.value(),
    fetch: consentCheckedFetch(uid),
  });
}

function validate(raw: unknown): ModerateRequest {
  if (raw === null || typeof raw !== "object") {
    throw new HttpsError("invalid-argument", "Request must be an object.");
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.text !== "string") {
    throw new HttpsError("invalid-argument", "text must be a string.");
  }
  const text = data.text.slice(0, MAX_INPUT_CHARS);
  if (text.trim().length === 0) {
    throw new HttpsError("invalid-argument", "text is required.");
  }
  return {text};
}

export const moderate = onCall<unknown, Promise<ModerateResponse>>(
  {
    region: "us-central1",
    secrets: [OPENAI_API_KEY],
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request): Promise<ModerateResponse> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const input = validate(request.data);
    await requireAIConsent(uid);

    try {
      const result = await getOpenAI(uid).moderations.create({
        model: MODERATION_MODEL,
        input: input.text,
      });
      const first = result.results[0];
      if (!first) {
        throw new HttpsError("internal", "Empty moderation response.");
      }
      const categories: string[] = Object.entries(first.categories)
        .filter(([, value]) => value === true)
        .map(([key]) => key);
      return {flagged: Boolean(first.flagged), categories};
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      logger.error("moderate: OpenAI call failed", err);
      throw new HttpsError("internal", "Moderation check failed.");
    }
  }
);
