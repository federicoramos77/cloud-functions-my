import {randomUUID} from "node:crypto";
import {onRequest} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import {getStorage} from "firebase-admin/storage";
import * as logger from "firebase-functions/logger";
import sharp from "sharp";
import {parseComparisonRequest, runImageComparison} from "./imageComparison.js";
import {makeComparisonProvider} from "./replicateComparison.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");

// IAM authenticated developer endpoint, not an app callable or public endpoint.
export const compareImageModels = onRequest({
  region: "us-central1", invoker: "private", secrets: [REPLICATE_API_TOKEN],
  timeoutSeconds: 1800, memory: "1GiB", maxInstances: 1, concurrency: 1,
}, async (req, res) => {
  if (req.method !== "POST") {
    res.set("Allow", "POST").status(405).json({error: "Use POST."});
    return;
  }
  let request;
  try {
    request = parseComparisonRequest(req.body);
  } catch (err) {
    res.status(400).json({error: (err as Error).message});
    return;
  }
  const runId = randomUUID();
  const bucket = getStorage().bucket();
  const prefix = `image-model-comparisons/${runId}`;
  const reportPath = `gs://${bucket.name}/${prefix}/report.json`;
  try {
    const provider = makeComparisonProvider(REPLICATE_API_TOKEN.value());
    const report = await runImageComparison(request, {
      ...provider,
      async save(name, bytes, preview) {
        const output = preview ? await sharp(bytes)
          .resize({width: 720, withoutEnlargement: true}).webp({quality: 75}).toBuffer() : bytes;
        await bucket.file(`${prefix}/${name}`).save(output, {
          contentType: "image/webp", resumable: false,
        });
        return `gs://${bucket.name}/${prefix}/${name}`;
      },
      async checkpoint(report) {
        await bucket.file(`${prefix}/report.json`).save(JSON.stringify(report, null, 2), {
          contentType: "application/json", resumable: false,
        });
      },
    }, runId);
    res.status(200).json({reportPath, ...report});
  } catch (err) {
    logger.error("compareImageModels failed", {runId, candidateModel: request.candidateModel});
    const message = err instanceof Error ? err.message : "Comparison failed.";
    await bucket.file(`${prefix}/failure.json`).save(JSON.stringify({
      runId, request, error: message, failedAt: new Date().toISOString(),
    }, null, 2), {contentType: "application/json", resumable: false}).catch(() => undefined);
    res.status(502).json({runId, reportPath,
      error: "Comparison could not finish. Inspect failure.json and any partial report in the run folder."});
  }
});
