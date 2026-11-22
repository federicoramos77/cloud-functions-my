# cloud-functions-my

Firebase Cloud Functions for the My iOS app (project `my-da130`). The source is
in `functions/src/`, and `functions/src/index.ts` lists the exported functions.

From `functions/`:

```sh
npm test         # tsc + node --test
npm run lint
npm run deploy   # firebase deploy --only functions
```

## Image models

Images are generated on Replicate. The models are set in
`functions/src/persona/imageModel.ts`.

| Constant | Model | Used for |
| --- | --- | --- |
| `PERSONA_IMAGE_MODEL` | `openai/gpt-image-2` | Reference sheet, headshot, full body |
| `CHAT_PHOTO_MODEL` | `openai/gpt-image-2.6-flare` | Chat photos (selfie and POV) and proactive photos, always at `CHAT_PHOTO_QUALITY` (`low`) |

Chat replies and proactive pings use `CHAT_MODEL` (`gpt-6.1-terra`, low reasoning
effort) from `functions/src/chat/chatModel.ts`.

### Comparison log

Add a row for every model you evaluate. Put the full results in
[docs/image-model-comparison.md](docs/image-model-comparison.md) and the images
under the git-ignored `artifacts/image-model-comparisons/<date>/`.

| Date | Candidate | Result | Decision |
| --- | --- | --- | --- |
| 2026-10-26 | `gpt-image-2.5-sunburst` | Similar quality; slower chat photos (25.7s vs 20.7s) | Stayed on `gpt-image-2` |
| 2026-10-26 | `gpt-image-2.5-flare` | Similar quality; slower chat photos (24.1s vs 15.6s) | Stayed on `gpt-image-2` |
| 2026-11-20 | `gpt-image-2.6-flare` | Chat photos 9–14s vs 24s, and they look more like phone photos. Flare's own reference sheet made the persona look older. | Chat photos moved to Flare; persona images stay on `gpt-image-2` |
