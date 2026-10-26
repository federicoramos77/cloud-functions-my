// Run the same engine as the cloud endpoint, with local artifacts.
// Usage: node scripts/compare-image-models.cjs owner/model /absolute/output-dir
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const {parseComparisonRequest, runImageComparison} = require("../lib/evaluation/imageComparison.js");
const {makeComparisonProvider} = require("../lib/evaluation/replicateComparison.js");

function gallery(report) {
  const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
  const columns = report.results.map((r) => `<section><h2>${escape(r.spec.model)}</h2>
    <p>${escape(r.role)} · ${escape(r.status)}</p>${r.steps.map((step) => `
    <article><h3>${escape(step.kind)}</h3>
    ${step.image ? `<a href="${escape(path.basename(step.image))}"><img src="${escape(path.basename(step.image))}" alt="${escape(step.kind)}"></a>` : ""}
    <p>${escape(step.status)} · ${((step.elapsedMs ?? 0) / 1000).toFixed(1)}s</p>
    ${step.error ? `<p>${escape(step.error)}</p>` : ""}
    ${step.chatPreview ? `<a href="${escape(path.basename(step.chatPreview))}">720px app preview</a>` : ""}
    <details><summary>Prompt and settings</summary><pre>${escape(step.prompt)}\n\n${escape(JSON.stringify(step.settings, null, 2))}</pre></details>
    </article>`).join("")}</section>`).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
  <title>My image model comparison</title><style>
  body{font:16px system-ui;margin:32px;background:#f5f3ee;color:#20201e}main{display:grid;grid-template-columns:1fr 1fr;gap:24px}
  section{min-width:0}article{background:white;padding:18px;border-radius:16px;margin:16px 0}img{width:100%;max-height:800px;object-fit:contain}
  h2{overflow-wrap:anywhere}pre{white-space:pre-wrap;font-size:13px}a{color:#286544}@media(max-width:700px){main{grid-template-columns:1fr}}
  </style><h1>Persona → chat photo</h1><p>Same prompts and settings; each model uses its own generated identity sheet.
  One sample per step, for visual review; not a statistical benchmark.</p><main>${columns}</main></html>`;
}

async function main() {
  const [model, directory] = process.argv.slice(2);
  if (!directory) throw new Error("Usage: node scripts/compare-image-models.cjs owner/model output-dir");
  const request = parseComparisonRequest({candidateModel: model});
  const token = process.env.REPLICATE_API_TOKEN;
  if (!token) throw new Error("Set REPLICATE_API_TOKEN in the environment.");
  const output = path.resolve(directory);
  await fs.mkdir(output, {recursive: true});
  // Do not silently overwrite an earlier experiment.
  const lock = await fs.open(path.join(output, ".run"), "wx");
  await lock.close();
  let lastProgress = "";
  const report = await runImageComparison(request, {
    ...makeComparisonProvider(token),
    async save(name, bytes, preview) {
      const target = path.join(output, name);
      await fs.writeFile(target, preview ? await sharp(bytes)
        .resize({width: 720, withoutEnlargement: true}).webp({quality: 75}).toBuffer() : bytes);
      return target;
    },
    async checkpoint(report) {
      await fs.writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
      await fs.writeFile(path.join(output, "index.html"), gallery(report));
      const progress = report.results.map((r) => `${r.role}: ${r.status} ${r.steps.map((s) => `${s.kind}=${s.status}`).join(" ")}`).join("; ");
      if (progress !== lastProgress) console.log(progress);
      lastProgress = progress;
    },
  });
  console.log(JSON.stringify({status: report.status, output}));
  if (report.status !== "succeeded") process.exitCode = 1;
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
