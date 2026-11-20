import {test} from "node:test";
import assert from "node:assert/strict";
import {
  ComparisonDependencies, ComparisonReport, parseComparisonRequest, runImageComparison,
} from "./imageComparison.js";
import {PERSONA_IMAGE_MODEL} from "../persona/imageModel.js";
import {validateImageSchema} from "./replicateComparison.js";

const request = parseComparisonRequest({candidateModel: "openai/gpt-image-2.5-sunburst"});

function fixture() {
  const calls: {model: string; input: Record<string, unknown>}[] = [];
  const checkpoints: ComparisonReport[] = [];
  const deps: ComparisonDependencies = {
    async resolve(model) {
      return {model, version: "test-version", official: true};
    },
    async generate(spec, input) {
      calls.push({model: spec.model, input});
      return {bytes: Buffer.from(spec.model), predictionId: `id-${calls.length}`,
        version: "actual-version", predictTimeSeconds: 2};
    },
    async save(name) {
      return name;
    },
    async checkpoint(report) {
      checkpoints.push(JSON.parse(JSON.stringify(report)));
    },
  };
  return {deps, calls, checkpoints};
}

test("comparison uses production prompts and each model's own sheet, without storing base64", async () => {
  const {deps, calls, checkpoints} = fixture();
  const report = await runImageComparison(request, deps);
  assert.equal(report.status, "succeeded");
  assert.equal(calls.length, 4);
  assert.equal(calls[0].model, PERSONA_IMAGE_MODEL);
  assert.equal(calls[0].input.prompt, calls[2].input.prompt);
  assert.equal(calls[1].input.prompt, calls[3].input.prompt);
  assert.equal(calls[0].input.quality, "medium");
  assert.equal(calls[1].input.quality, "low");
  for (const index of [1, 3]) {
    assert.deepEqual(calls[index].input.input_images, [
      `data:image/webp;base64,${Buffer.from(calls[index].model).toString("base64")}`,
    ]);
  }
  assert.ok(report.results[0].steps[1].chatPreview);
  assert.equal(report.results[0].steps[0].version, "actual-version");
  assert.ok(checkpoints.some((r) => r.results[0].steps[0]?.status === "running"));
  assert.ok(!JSON.stringify(checkpoints).includes("data:image"));
});

test("reference failure skips dependent chat while still comparing the other model", async () => {
  const {deps, calls} = fixture();
  const generate = deps.generate;
  deps.generate = async (spec, input) => {
    if (spec.model === PERSONA_IMAGE_MODEL) throw new Error("provider failure");
    return generate(spec, input);
  };
  const report = await runImageComparison(request, deps);
  assert.equal(report.status, "partial");
  assert.equal(report.results[0].steps.length, 1);
  assert.equal(report.results[0].steps[0].error, "provider failure");
  assert.equal(report.results[1].status, "succeeded");
  assert.equal(calls.length, 2);
});

test("both schemas are preflighted before any paid prediction", async () => {
  const {deps, calls} = fixture();
  deps.resolve = async (model) => {
    if (model === request.candidateModel) throw new Error("incompatible");
    return {model, version: "test", official: true};
  };
  await assert.rejects(runImageComparison(request, deps), /incompatible/);
  assert.equal(calls.length, 0);
});

test("chat failure preserves the sheet and continues with the candidate", async () => {
  const {deps} = fixture();
  const generate = deps.generate;
  deps.generate = async (spec, input) => {
    if (spec.model === PERSONA_IMAGE_MODEL && input.input_images) throw new Error("edit failed");
    return generate(spec, input);
  };
  const report = await runImageComparison(request, deps);
  assert.equal(report.status, "partial");
  assert.ok(report.results[0].steps[0].image);
  assert.equal(report.results[0].steps[1].status, "failed");
  assert.equal(report.results[1].status, "succeeded");
});

test("request validation rejects arbitrary URLs, current model, invalid presets, and unknown controls", () => {
  for (const raw of [null, [], {}, {candidateModel: PERSONA_IMAGE_MODEL},
    {candidateModel: "https://example.com/model"}, {...request, presetId: "missing"},
    {...request, scene: ""}, {...request, outfit: "x".repeat(1201)},
    {...request, number_of_images: 100}]) {
    assert.throws(() => parseComparisonRequest(raw));
  }
  assert.equal(request.presetId, "mei-lin");
});

test("schema validation checks editing inputs, ratios, quality, and required fields", () => {
  const properties: Record<string, unknown> = {
    prompt: {type: "string"}, input_images: {type: "array"},
    aspect_ratio: {allOf: [{$ref: "#/components/schemas/ratio"}]},
    quality: {type: "string", enum: ["medium", "low"]},
    output_format: {type: "string", enum: ["webp"]},
    number_of_images: {type: "integer"},
  };
  const schema = (props = properties, required = ["prompt"]) => ({components: {schemas: {
    Input: {properties: props, required}, ratio: {type: "string", enum: ["3:2", "2:3"]},
  }}});
  validateImageSchema(schema());
  assert.throws(() => validateImageSchema(schema(properties, ["prompt", "input_images"])), /cannot create/);
  assert.throws(() => validateImageSchema(schema({...properties, input_images: {type: "string"}})), /input_images/);
  assert.throws(() => validateImageSchema(schema({...properties, quality: {type: "string", enum: ["high"]}})), /quality/);
  assert.throws(() => validateImageSchema(schema(properties, ["prompt", "secret_key"])), /secret_key/);
});
