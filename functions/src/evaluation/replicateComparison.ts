import type {Model, Prediction} from "replicate";
import sharp from "sharp";
import {GeneratedImage, ModelSpec} from "./imageComparison.js";

interface Schema {
  type?: string;
  default?: unknown;
  enum?: unknown[];
  $ref?: string;
  allOf?: Schema[];
  required?: string[];
  properties?: Record<string, Schema>;
}

// Explicit contract: fail before billing if a future model needs a new adapter.
// Never silently drop quality, aspect ratio, or the identity reference.
export function validateImageSchema(raw: unknown): void {
  const schemas = (raw as {components?: {schemas?: Record<string, Schema>}})
    ?.components?.schemas;
  const input = schemas?.Input;
  const props = input?.properties;
  if (!schemas || !props) throw new Error("Model has no input schema.");
  const resolved = (s: Schema): Schema => {
    const ref = s.$ref ?? s.allOf?.[0]?.$ref;
    return ref ? {...schemas[ref.split("/").pop() ?? ""], ...s} : s;
  };
  const expected: Record<string, {type: string; values?: unknown[]}> = {
    prompt: {type: "string"}, input_images: {type: "array"},
    aspect_ratio: {type: "string", values: ["3:2", "2:3"]},
    quality: {type: "string", values: ["medium", "low"]},
    output_format: {type: "string", values: ["webp"]},
    number_of_images: {type: "integer", values: [1]},
  };
  for (const [key, requirement] of Object.entries(expected)) {
    const prop = props[key] && resolved(props[key]);
    if (!prop || prop.type !== requirement.type ||
        requirement.values?.some((v) => prop.enum && !prop.enum.includes(v))) {
      throw new Error(`Incompatible model input: ${key}. A model adapter is required.`);
    }
  }
  if (input?.required?.includes("input_images") && props.input_images.default == null) {
    throw new Error("Model requires input_images and cannot create a reference from text.");
  }
  for (const required of input?.required ?? []) {
    if (!(required in expected) && resolved(props[required] ?? {}).default == null) {
      throw new Error(`Unsupported required model input: ${required}.`);
    }
  }
}

export function makeComparisonProvider(token: string, fetcher: typeof fetch = fetch) {
  // The SDK retries thrown transport errors, including ambiguous POST failures.
  // Use one explicit attempt here so evaluation cannot accidentally pay twice.
  async function api<T>(route: string, body?: object, signal?: AbortSignal): Promise<T> {
    const response = await fetcher(`https://api.replicate.com/v1/${route}`, {
      method: body ? "POST" : "GET",
      headers: {"Authorization": `Bearer ${token}`, "Content-Type": "application/json"},
      ...(body ? {body: JSON.stringify(body)} : {}),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error(`Replicate ${route}: HTTP ${response.status}.`);
    return await response.json() as T;
  }
  return {
    async resolve(model: string): Promise<ModelSpec> {
      const metadata = await api<Model>(`models/${model}`);
      const version = metadata.latest_version;
      if (!version) throw new Error(`${model} has no available version.`);
      validateImageSchema(version.openapi_schema);
      return {model, version: version.id, official: metadata.is_official};
    },
    async generate(spec: ModelSpec, input: Record<string, unknown>): Promise<GeneratedImage> {
      const deadline = AbortSignal.timeout(300_000);
      let prediction: Prediction | undefined;
      try {
        // Official endpoints may hide version IDs; record the returned version.
        prediction = await api<Prediction>(spec.official ?
          `models/${spec.model}/predictions` : "predictions", {
          ...(!spec.official ? {version: spec.version} : {}), input,
        }, deadline);
        while (prediction.status === "starting" || prediction.status === "processing") {
          if (deadline.aborted) throw new Error("Prediction timed out after 5 minutes.");
          await new Promise((resolve) => setTimeout(resolve, 1500));
          prediction = await api<Prediction>(`predictions/${prediction.id}`, undefined, deadline);
        }
        if (prediction.status !== "succeeded") {
          throw new Error(`Prediction ${prediction.id}: ${prediction.status}; ${String(prediction.error ?? "no output")}`);
        }
        const output: unknown = prediction.output;
        const url = Array.isArray(output) ? output[0] : output;
        if (typeof url !== "string" || !url.startsWith("https://")) {
          throw new Error("Model did not return an HTTPS image URL.");
        }
        const response = await fetcher(url, {signal: AbortSignal.timeout(60_000)});
        if (!response.ok) throw new Error(`Image download failed: ${response.status}.`);
        // Decode to reject non-image outputs and normalize the reference MIME type.
        const bytes = await sharp(Buffer.from(await response.arrayBuffer()), {
          limitInputPixels: 40_000_000,
        }).webp({lossless: true}).toBuffer();
        return {bytes, predictionId: prediction.id, version: prediction.version,
          predictTimeSeconds: prediction.metrics?.predict_time ?? null};
      } catch (err) {
        if (prediction && ["starting", "processing"].includes(prediction.status)) {
          await api(`predictions/${prediction.id}/cancel`, {}, AbortSignal.timeout(10_000)).catch(() => undefined);
        }
        throw err;
      }
    },
  };
}
