import {randomUUID} from "node:crypto";
import {buildReferencePrompt} from "../persona/referencePrompt.js";
import {buildChatPhotoPrompt} from "../chat/photoPrompt.js";
import {PRESET_CATALOG} from "../persona/presetCatalog.js";
import {PERSONA_IMAGE_MODEL} from "../persona/imageModel.js";

export interface ComparisonRequest {
  candidateModel: string;
  presetId: string;
  scene: string;
  outfit: string;
}

const DEFAULT_SCENE = "A front-camera selfie at a neighborhood cafe, " +
  "sitting beside a window with a cup of coffee, relaxed half-smile";
const DEFAULT_OUTFIT = "a forest-green knitted sweater over a white crew-neck " +
  "T-shirt, small silver earrings";

export function parseComparisonRequest(raw: unknown): ComparisonRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Expected a JSON object with candidateModel.");
  }
  const data = raw as Record<string, unknown>;
  const allowed = new Set(["candidateModel", "presetId", "scene", "outfit"]);
  if (Object.keys(data).some((key) => !allowed.has(key))) {
    throw new Error("Unknown parameter. Use candidateModel, presetId, scene, outfit.");
  }
  const candidateModel = data.candidateModel;
  if (typeof candidateModel !== "string" ||
      !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/.test(candidateModel) ||
      candidateModel.length > 160 || candidateModel === PERSONA_IMAGE_MODEL) {
    throw new Error("candidateModel must be a different Replicate owner/model ID.");
  }
  const presetId = data.presetId ?? "mei-lin";
  if (!PRESET_CATALOG.some((p) => p.presetId === presetId)) {
    throw new Error("Unknown presetId.");
  }
  const text = (key: string, fallback: string): string => {
    const value = data[key] ?? fallback;
    if (typeof value !== "string" || !value.trim() || value.length > 1200) {
      throw new Error(`${key} must be 1–1200 characters.`);
    }
    return value.trim();
  };
  return {candidateModel, presetId: presetId as string,
    scene: text("scene", DEFAULT_SCENE), outfit: text("outfit", DEFAULT_OUTFIT)};
}

export interface ModelSpec {
  model: string;
  version: string;
  official: boolean;
}

export interface GeneratedImage {
  bytes: Buffer;
  predictionId: string;
  version: string;
  predictTimeSeconds: number | null;
}

export interface ImageStep {
  kind: "reference" | "chat";
  prompt: string;
  settings: Record<string, unknown>;
  status: "running" | "succeeded" | "failed";
  elapsedMs?: number;
  predictionId?: string;
  version?: string;
  predictTimeSeconds?: number | null;
  image?: string;
  chatPreview?: string;
  error?: string;
}

export interface ModelResult {
  role: "baseline" | "candidate";
  spec: ModelSpec;
  status: "pending" | "running" | "succeeded" | "failed";
  steps: ImageStep[];
}

export interface ComparisonReport {
  runId: string;
  createdAt: string;
  completedAt?: string;
  status: "running" | "succeeded" | "partial" | "failed";
  request: ComparisonRequest;
  persona: typeof PRESET_CATALOG[number]["input"];
  results: ModelResult[];
}

export interface ComparisonDependencies {
  resolve(model: string): Promise<ModelSpec>;
  generate(spec: ModelSpec, input: Record<string, unknown>): Promise<GeneratedImage>;
  save(name: string, bytes: Buffer, chatPreview: boolean): Promise<string>;
  checkpoint(report: ComparisonReport): Promise<void>;
}

// No user documents, quotas, presets, or production model settings are mutated.
// Each model uses its OWN sheet: this measures the complete generation pipeline.
export async function runImageComparison(
  request: ComparisonRequest,
  deps: ComparisonDependencies,
  runId = randomUUID()
): Promise<ComparisonReport> {
  // Resolve and validate BOTH schemas before spending on any predictions.
  const specs = await Promise.all([
    deps.resolve(PERSONA_IMAGE_MODEL), deps.resolve(request.candidateModel),
  ]);
  const preset = PRESET_CATALOG.find((p) => p.presetId === request.presetId);
  if (!preset) throw new Error("Unknown presetId.");
  const persona = preset.input;
  const report: ComparisonReport = {
    runId, createdAt: new Date().toISOString(), status: "running", request, persona,
    results: specs.map((spec, index) => ({
      role: index === 0 ? "baseline" : "candidate", spec, status: "pending", steps: [],
    })),
  };
  await deps.checkpoint(report);
  for (const result of report.results) {
    result.status = "running";
    let reference: Buffer | undefined;
    for (const kind of ["reference", "chat"] as const) {
      const prompt = kind === "reference" ? buildReferencePrompt(persona) :
        buildChatPhotoPrompt(persona, request.scene, request.outfit);
      const settings = {
        aspect_ratio: kind === "reference" ? "3:2" : "2:3",
        quality: kind === "reference" ? "medium" : "low",
        output_format: "webp", number_of_images: 1,
      };
      const step: ImageStep = {kind, prompt, settings, status: "running"};
      result.steps.push(step);
      await deps.checkpoint(report);
      const started = Date.now();
      try {
        const generated = await deps.generate(result.spec, {
          ...settings, prompt,
          ...(reference ? {input_images: [
            `data:image/webp;base64,${reference.toString("base64")}`,
          ]} : {}),
        });
        step.predictionId = generated.predictionId;
        step.version = generated.version;
        step.predictTimeSeconds = generated.predictTimeSeconds;
        step.image = await deps.save(`${result.role}-${kind}.webp`, generated.bytes, false);
        if (kind === "reference") reference = generated.bytes;
        else {
          step.chatPreview = await deps.save(
            `${result.role}-chat-preview.webp`, generated.bytes, true
          );
        }
        step.status = "succeeded";
      } catch (err) {
        step.status = "failed";
        step.error = err instanceof Error ? err.message : "Image step failed.";
        result.status = "failed";
      }
      step.elapsedMs = Date.now() - started;
      await deps.checkpoint(report);
      // Without a successful identity sheet there is no valid chat comparison.
      if (result.status === "failed") break;
    }
    if (result.status !== "failed") result.status = "succeeded";
    await deps.checkpoint(report);
  }
  const successes = report.results.filter((r) => r.status === "succeeded").length;
  report.status = successes === 2 ? "succeeded" : successes === 1 ? "partial" : "failed";
  report.completedAt = new Date().toISOString();
  await deps.checkpoint(report);
  return report;
}
