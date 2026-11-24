# Image model comparisons

Production uses two models, set in `functions/src/persona/imageModel.ts`:

| Constant | Model | Used for |
| --- | --- | --- |
| `PERSONA_IMAGE_MODEL` | `openai/gpt-image-2` | Reference sheet, headshot, full body (onboarding, regenerate, presets) |
| `CHAT_PHOTO_MODEL` | `openai/gpt-image-2.5-flare` | Chat photos (selfie and POV) and proactive photos |

`compareImageModels` compares `PERSONA_IMAGE_MODEL`, end to end, against a
supplied Replicate model ID. Its baseline chat step therefore uses
`gpt-image-2`, not the production chat model. It never switches a production
model or writes user persona/chat documents.

Each invocation generates four images: a persona reference sheet and one
identity-conditioned chat selfie for each model. Each model receives its own
generated sheet, measuring the full pipeline rather than editing a common sheet.
Prompts come directly from `buildReferencePrompt` and `buildChatPhotoPrompt`.
The reference uses medium quality, 3:2; the chat image uses low quality, 2:3.
Both request one WebP output. The chat preview uses the app's 720px / quality-75
compression. No backstory, outfit LLM, or real user data is needed.

The default fictional persona is the `mei-lin` catalog entry. The same explicit
scene and outfit are used for both models so random wardrobe selection cannot
confound the comparison.

## Request

```json
{
  "candidateModel": "openai/gpt-image-2.5-sunburst",
  "presetId": "mei-lin",
  "scene": "A front-camera selfie at a neighborhood cafe beside a window with a cup of coffee",
  "outfit": "a forest-green knitted sweater over a white crew-neck T-shirt, small silver earrings"
}
```

Only `candidateModel` is required. Other fields have fixed defaults. `presetId`
must exist in `presetCatalog.ts`; scene and outfit are limited to 1,200 characters.
Unknown fields are rejected. Use `openai/gpt-image-2.5-flare` for Flare; a
`gpt-image-3.5-flare` model was not found during the initial evaluation.

Future models can be supplied without code changes if their Replicate schemas
support the same `prompt`, `input_images`, `aspect_ratio`, `quality`,
`output_format`, and `number_of_images` contract. Both schemas are validated
before any paid prediction. Models with different parameter names or required
inputs need an explicit adapter; the evaluator fails instead of silently
dropping the identity reference or changing quality.

## Run locally

From `functions/`, with `REPLICATE_API_TOKEN` already set in the environment:

```sh
npm run build
node scripts/compare-image-models.cjs openai/gpt-image-2.5-sunburst /tmp/my-sunburst-comparison
node scripts/compare-image-models.cjs openai/gpt-image-2.5-flare /tmp/my-flare-comparison
```

Each directory must be new. Open its `index.html` for a side-by-side gallery.
`report.json` records prompts, settings, prediction IDs, actual returned model
versions, provider inference times, wall-clock step times, and failures. These
commands use the same comparison engine as the cloud function. The local CLI
currently uses the default persona, scene, and outfit.

## Cloud endpoint

Deploy from the backend repository root:

```sh
firebase deploy --only functions:compareImageModels --project my-da130
```

The endpoint is an IAM-private HTTP POST function, not an app callable. The
caller must have Cloud Run Invoker permission on the deployed service and send
an identity token. Do not grant `allUsers` access. Firebase's emulator does not
enforce Cloud Run IAM; keep any emulator local.

Find the deployed URL with:

```sh
gcloud functions describe compareImageModels --gen2 --region us-central1 --project my-da130 --format='value(serviceConfig.uri)'
```

POST the request JSON above to that URL with an `Authorization: Bearer` identity
token and `Content-Type: application/json`. The timeout is 30 minutes; concurrency
and maximum instances are both one. Each prediction is bounded to five minutes,
with best-effort cancellation on timeout or polling failure. An ambiguous
prediction POST is not automatically retried, to avoid duplicate billing.

The response includes `runId`, `status`, and `reportPath`. HTTP 200 can represent
`succeeded`, `partial`, or `failed`; inspect `status` and per-step errors. A
preflight or infrastructure failure returns HTTP 502. Partial progress is saved
after every step under `gs://<bucket>/image-model-comparisons/<runId>/` with a
`report.json`; fatal errors also attempt to save `failure.json`. A preflight
failure has no report yet. Storage objects stay private, without download tokens.
Use Cloud Storage Console or authenticated `gcloud storage cp --recursive` to
retrieve them. Repeating a request starts a new paid experiment; no automatic
rerun, scheduling, or automatic winner promotion is configured.

## Initial sample — 2026-10-26

Both candidates and both baseline runs succeeded through the local runner.
Artifacts are in the ignored repository folder
`artifacts/image-model-comparisons/2026-10-26/{sunburst,flare}/`.

| Model | Reference step | Chat step |
| --- | ---: | ---: |
| GPT Image 2, Sunburst comparison baseline | 31.3s | 20.7s |
| GPT Image 2.5 Sunburst | 18.2s | 25.7s |
| GPT Image 2, Flare comparison baseline | 30.9s | 15.6s |
| GPT Image 2.5 Flare | 13.1s | 24.1s |

Times include polling, download, conversion, and local artifact writes. Provider
inference times are recorded separately. Billing amounts are not reported by
the prediction response and are not estimated here.

Visual review: all sheets contained five body views and eight labeled
expressions. All chat photos changed to the requested sweater and preserved
recognizable glasses, dark hair, and general facial appearance from their own
sheet. Flare's chat image showed more pronounced skin texture than its sheet;
Sunburst's looked somewhat smoother. Both produced plausible cafe selfies.
There was no clear quality winner over the baseline in this small sample.

This is one persona and scene per model per run, not a statistical benchmark or
an identity-similarity score. Headshots, full-body portrait derivations, POV
photos, repeated outfit anchors, moderation retries, and multiple demographics
are outside this initial test. Production image selection remains GPT Image 2.

## GPT Image 2.6 Flare — 2026-11-20

`openai/gpt-image-2.6-flare` (Replicate version from 2026-11-17) passed the
harness schema check unchanged. Artifacts are in
`artifacts/image-model-comparisons/2026-11-20/flare-2.6/`. The quality and
cross-model runs below reused the harness provider and prompts from a one-off
script, with the same persona, scene and outfit.

| Run | Reference sheet | Chat image | Chat wall time |
| --- | --- | --- | ---: |
| Harness baseline | `gpt-image-2` medium (41.6s) | `gpt-image-2` low | 24.0s |
| Harness candidate | 2.6 Flare medium (11.8s) | 2.6 Flare low | 9.5s |
| Chat quality | 2.6 Flare sheet | 2.6 Flare medium | 12.5s |
| Chat quality | 2.6 Flare sheet | 2.6 Flare high | 49.8s |
| **Production pairing** | `gpt-image-2` sheet | 2.6 Flare low | 14.2s (7.4s inference) |
| Outfit anchor, new scene | `gpt-image-2` sheet + previous Flare photo | 2.6 Flare low | 11.3s |
| POV, no sheet | — | `gpt-image-2` medium | 26.9s |
| POV, no sheet | — | 2.6 Flare medium | 9.6s |

Visual review:

- Both sheets had five labeled body views and eight labeled expressions.
- Flare's chat photos looked more like real phone photos (skin texture, mixed
  light, busier background), but drawn from Flare's own sheet the face looked
  older than the sheet at every quality. Medium and high did not fix it; at the
  app's 720px preview, high was hard to tell from medium.
- Flare low, conditioned on the `gpt-image-2` sheet, kept the sheet's face, hair
  and glasses as closely as `gpt-image-2` did, with Flare's phone-photo look.
  The drift came from Flare's sheet, not its chat rendering.
- With the previous photo as a second input (the same-day outfit anchor), a
  new scene kept the same face, glasses, sweater, T-shirt and earrings.
- POV photos were comparable; Flare's was more composed.

Decision: persona images stay on `gpt-image-2`; chat and proactive photos
move to 2.6 Flare at their existing quality (selfie low, POV medium).
One persona and one scene per step, so this is a visual check, not a
benchmark. Flare's E005 sensitive-content error was not exercised; the
sanitize-and-retry path assumes it matches `gpt-image-2`.

Update 2026-11-21: POV photos also render at low, so every Flare photo now uses
`CHAT_PHOTO_QUALITY` (`low`). POV at low was not compared separately.

Update 2026-11-24: chat and proactive photos moved back to 2.5 Flare (low, 2:3)
to cut cost; 2.6 Flare low was about $0.05 per image. 2.5 Flare takes the same
inputs except 2.6's `complexity`, which we never sent. The production pairing
(`gpt-image-2` sheet + 2.5 Flare low) was not re-compared visually.
