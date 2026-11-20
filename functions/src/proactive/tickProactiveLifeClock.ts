import {onSchedule} from "firebase-functions/v2/scheduler";
import {getFirestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {randomUUID} from "node:crypto";
import {fireProbability, pickArchetype} from "./probability.js";
import {
  LifeClockDoc,
  ProactiveContextDoc,
  ProactiveMood,
  ProactiveResponseDoc,
} from "./types.js";
import {
  TICK_INTERVAL_MIN,
  currentLocalHour,
  nextRegularTick,
  nextTickAfterFire,
} from "./lifeClockOps.js";
import {readFcmToken} from "../push/fcmTokenManagement.js";
import {sendProactivePush} from "../push/sendProactivePush.js";
import {
  generateProactiveBubbles,
  getOpenAI,
  OPENAI_API_KEY,
  ProactiveGenerationError,
  toProactiveBubbles,
} from "./generateProactiveBubbles.js";
import {composeProactiveMessage, ProactiveDecision} from "./composeProactiveMessage.js";
import {makeNoveltyJudge} from "./judgeNovelty.js";
import {recordProactiveSent} from "./contextHistory.js";
import {defineSecret} from "firebase-functions/params";
import OpenAI from "openai";
import {makeReplicateClient} from "../persona/personaImageGen.js";
import {PersonaDoc} from "../persona/types.js";
import {
  generateProactivePhoto,
  ProactivePhotoTooLargeError,
} from "./generateProactivePhoto.js";
import {
  loadOrBackfillWardrobe,
  resolvePhotoOutfit,
} from "../chat/resolvePhotoOutfit.js";
import {
  OutfitAnchorEntry,
  OutfitAnchorMap,
  OutfitBucket,
} from "../chat/usage.js";
import {saveOutfitAnchor} from "../persona/personaReference.js";
import {hasActiveChatResponse} from "./activeChat.js";

const REPLICATE_API_TOKEN = defineSecret("REPLICATE_API_TOKEN");

// Backstop for the unlikely case where the iOS listener never gets a
// chance to delete a response doc (uninstalled, permission revoked,
// suspended app forever). Real consumption is normally same-cycle, so
// any TTL > a couple of days is plenty.
const RESPONSE_TTL_DAYS = 7;

// Bounded fan-out per cron run. Big enough that latency for thousands of
// due users stays well inside the 540s timeout; small enough that we
// don't flood Firestore (or OpenAI) with thousands of parallel calls.
const USER_EVAL_CONCURRENCY = 50;

export const tickProactiveLifeClock = onSchedule(
  {
    region: "us-central1",
    schedule: `every ${TICK_INTERVAL_MIN} minutes`,
    secrets: [OPENAI_API_KEY, REPLICATE_API_TOKEN],
    memory: "512MiB",
    timeoutSeconds: 540,
  },
  async () => {
    const db = getFirestore();
    const nowMs = Date.now();

    // Filter at the query layer instead of reading every user doc. Users
    // whose nextTickAt is in the future (sleeping, mid-cooldown, freshly
    // seeded) don't appear at all. Requires a single-field exemption on
    // the `lifeClock` collection group for `nextTickAt` — declared in
    // firestore.indexes.json.
    const dueSnap = await db
      .collectionGroup("lifeClock")
      .where("nextTickAt", "<=", Timestamp.fromMillis(nowMs))
      .get();

    let evaluated = 0;
    let noFire = 0;
    let noContext = 0;
    let noToken = 0;
    let chatInFlight = 0;
    let skipped = 0;
    let generationFailed = 0;
    let delivered = 0;
    let pushFailed = 0;
    for (let i = 0; i < dueSnap.docs.length; i += USER_EVAL_CONCURRENCY) {
      const chunk = dueSnap.docs.slice(i, i + USER_EVAL_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map((doc) => evaluateLifeClockDoc(doc, nowMs))
      );
      results.forEach((r, idx) => {
        if (r.status === "fulfilled") {
          evaluated++;
          switch (r.value.outcome) {
          case "noFire": noFire++; break;
          case "noContext": noContext++; break;
          case "noToken": noToken++; break;
          case "chatInFlight": chatInFlight++; break;
          case "skipped": skipped++; break;
          case "generationFailed": generationFailed++; break;
          case "delivered": delivered++; break;
          case "pushFailed": pushFailed++; break;
          }
        } else {
          logger.warn("tickProactiveLifeClock: user eval failed", {
            uid: chunk[idx].ref.parent.parent?.id,
            err: String(r.reason),
          });
        }
      });
    }
    // due - evaluated = evaluation crashes (Promise.allSettled rejections).
    // noFire = probability gate rejected.
    // noContext / noToken / generationFailed = gate passed but couldn't
    //   reach the user this cycle; slid forward without firing.
    // chatInFlight = a chat reply is still generating/delivering; slid forward.
    // skipped = the persona had nothing new to add; slid forward silently.
    // delivered + pushFailed = response doc was written; iOS will
    //   render it on the listener tick, regardless of push outcome.
    logger.info("tickProactiveLifeClock: done", {
      due: dueSnap.size,
      evaluated,
      noFire,
      noContext,
      noToken,
      chatInFlight,
      skipped,
      generationFailed,
      delivered,
      pushFailed,
    });
  }
);

interface TickResult {
  outcome:
    | "noFire"
    | "noContext"
    | "noToken"
    | "chatInFlight"
    | "skipped"
    | "generationFailed"
    | "delivered"
    | "pushFailed";
}

async function evaluateLifeClockDoc(
  doc: FirebaseFirestore.QueryDocumentSnapshot,
  nowMs: number
): Promise<TickResult> {
  const uid = doc.ref.parent.parent?.id;
  if (!uid) return {outcome: "noContext"};

  const lc = doc.data() as LifeClockDoc;
  const userTimeZone = lc.userTimeZone ?? "UTC";
  const db = getFirestore();
  const slideForward = () => doc.ref.update({
    nextTickAt: Timestamp.fromMillis(nextRegularTick(nowMs, userTimeZone)),
    lastTickAt: Timestamp.fromMillis(nowMs),
  });

  const localHour = currentLocalHour(nowMs, userTimeZone);
  const minsSince = (at: Timestamp | null | undefined) =>
    at ? (nowMs - at.toMillis()) / 60_000 : Number.POSITIVE_INFINITY;
  const unanswered = lc.unansweredFiresInRow ?? 0;
  const textingFrequency = lc.textingFrequency ?? "medium";
  const mood = (lc.mood as ProactiveMood | undefined) ?? "neutral";

  const p = fireProbability({
    textingFrequency,
    localHour,
    minsSinceLastFire: minsSince(lc.lastFireAt),
    minsSinceUserActivity: minsSince(lc.lastUserActivityAt),
    unansweredFiresInRow: unanswered,
    mood,
  });

  if (Math.random() >= p) {
    await slideForward();
    return {outcome: "noFire"};
  }

  // Past the probability gate — only ~5–15% of due ticks get here.
  // Context and token are independent reads; run them in parallel.
  const contextRef = db.doc(`users/${uid}/proactiveContext/main`);
  const [contextSnap, fcmToken] = await Promise.all([
    contextRef.get(),
    readFcmToken(uid),
  ]);

  const context = contextSnap.exists ?
    (contextSnap.data() as ProactiveContextDoc | undefined) :
    undefined;
  if (!context) {
    // iOS hasn't backgrounded since install, or the snapshot was
    // TTL-swept. Either way we can't generate this cycle — slide forward
    // and wait for the user to refresh on next backgrounding.
    await slideForward();
    return {outcome: "noContext"};
  }

  if (!fcmToken) {
    await slideForward();
    return {outcome: "noToken"};
  }

  if (await hasActiveChatResponse(uid, nowMs)) {
    await slideForward();
    return {outcome: "chatInFlight"};
  }

  const archetype = pickArchetype(unanswered);
  const pingId = randomUUID();

  let decision: ProactiveDecision;
  try {
    const draft = await generateProactiveBubbles({
      persona: context.persona,
      archetype,
      // Phase 1 always passes null; Phase 4 will pre-select a livedEvent
      // from lifeClock for archetype === "lived-experience".
      livedEvent: null,
      history: context.history,
      memories: context.memories,
      personaSelfFacts: context.personaSelfFacts,
      uid,
    });
    decision = await composeProactiveMessage(context.history, draft, makeNoveltyJudge(getOpenAI(), uid));
  } catch (err) {
    const errMessage = err instanceof ProactiveGenerationError ?
      err.message :
      String(err);
    logger.warn("tickProactiveLifeClock: generation failed", {
      uid, pingId, err: errMessage,
    });
    await slideForward();
    return {outcome: "generationFailed"};
  }

  if (decision.kind === "skip") {
    logger.info("tickProactiveLifeClock: nothing new to say", {
      uid, pingId, archetype, reason: decision.reason,
    });
    await slideForward();
    return {outcome: "skipped"};
  }
  const {bubbleTexts, imageHint} = decision;
  const bubbles = toProactiveBubbles(bubbleTexts);

  // Persist the response doc BEFORE pushing. If APNs fails, iOS still
  // picks it up on the next listener tick — the user never loses a
  // message just because the push delivery misbehaves.
  const responseRef = db.doc(`users/${uid}/proactiveResponses/${pingId}`);
  const responseDoc: ProactiveResponseDoc = {
    pingId,
    archetype,
    bubbles,
    image: null,
    createdAt: Timestamp.fromMillis(nowMs),
    expiresAt: Timestamp.fromMillis(
      nowMs + RESPONSE_TTL_DAYS * 24 * 60 * 60 * 1000
    ),
  };
  await responseRef.set(responseDoc);

  // The response exists from the user's perspective regardless of push
  // delivery — update fire stats now so cooldown + restraint logic see
  // an accurate lastFireAt + unansweredFiresInRow.
  await doc.ref.update({
    nextTickAt: Timestamp.fromMillis(nextTickAfterFire(nowMs, userTimeZone)),
    lastTickAt: Timestamp.fromMillis(nowMs),
    lastFireAt: Timestamp.fromMillis(nowMs),
    unansweredFiresInRow: unanswered + 1,
  });

  const [pushOk] = await Promise.all([
    sendProactivePush({
      uid,
      token: fcmToken,
      personaName: context.persona.displayName,
      pingId,
      firstBubbleText: bubbles[0]?.text ?? "",
    }),
    recordProactiveSent(uid, bubbleTexts)
      .catch((err) => logger.warn("tickProactiveLifeClock: context history update failed", {
        uid, pingId, err: String(err),
      })),
  ]);

  logger.info("tickProactiveLifeClock: fired", {
    uid, pingId, archetype, p, localHour, pushOk,
  });

  // Image follow-up: only photo-moment with a non-null hint. Bubbles +
  // push are already in flight, so failure here is non-fatal — the
  // listener has already started routing the text. We `update()` the
  // existing doc; iOS sees a `.modified` snapshot and appends the photo
  // bubble to the same conversation.
  if (imageHint) {
    void generatePhotoForResponse({
      uid,
      pingId,
      responseRef,
      scene: imageHint.scene,
      caption: imageHint.caption,
      persona: context.persona,
    });
  }

  return {outcome: pushOk ? "delivered" : "pushFailed"};
}

// Fire-and-forget photo follow-up. Reads the persona doc for the reference
// image path, runs Replicate + sharp compression, and updates the response
// doc with the inline image. All failure modes degrade silently to a text-
// only ping (which is exactly the user-visible state right now). Awaited
// by the cron only via `void` — we don't want a slow Replicate call to
// extend the per-user evaluation window.
async function generatePhotoForResponse(args: {
  uid: string;
  pingId: string;
  responseRef: FirebaseFirestore.DocumentReference;
  scene: string;
  caption: string | null;
  persona: ProactiveContextDoc["persona"];
}): Promise<void> {
  const {uid, pingId, responseRef, scene, caption, persona} = args;
  try {
    const db = getFirestore();
    const usageRef = db.doc(`users/${uid}/usage/main`);
    const [personaSnap, usageSnap] = await Promise.all([
      db.doc(`users/${uid}/persona/main`).get(),
      usageRef.get(),
    ]);
    const personaDoc = personaSnap.data() as PersonaDoc | undefined;
    if (!personaDoc?.referenceStoragePath) {
      logger.warn("proactive photo: no persona reference; skipping", {
        uid, pingId,
      });
      return;
    }
    const usageData = (usageSnap.data() ?? {}) as {
      outfitAnchors?: OutfitAnchorMap;
    };

    const replicate = makeReplicateClient(REPLICATE_API_TOKEN.value());
    const openai = new OpenAI({apiKey: OPENAI_API_KEY.value()});

    const wardrobe = await loadOrBackfillWardrobe({uid, personaDoc, openai});
    const resolved = await resolvePhotoOutfit({
      uid,
      openai,
      personaDoc,
      wardrobe,
      scene,
      nowMs: Date.now(),
      outfitAnchors: usageData.outfitAnchors,
    });

    const bytes = await generateProactivePhoto({
      replicate,
      openai,
      persona,
      referenceStoragePath: personaDoc.referenceStoragePath,
      scene,
      outfit: resolved.outfit,
      outfitAnchorURI: resolved.anchorURI,
      uid,
    });

    // Save the anchor BEFORE updating the response doc so a successful
    // save means the next chat selfie can reuse this anchor. Best-effort:
    // a save failure degrades to "next photo regenerates from scratch",
    // never blocks the photo we already have ready to ship.
    let pendingAnchor: {bucket: OutfitBucket; entry: OutfitAnchorEntry} | null = null;
    if (resolved.newAnchorEntry) {
      try {
        await saveOutfitAnchor({uid, bucket: resolved.bucket, bytes});
        pendingAnchor = {bucket: resolved.bucket, entry: resolved.newAnchorEntry};
        logger.info("proactive outfitAnchor: saved", {
          uid, pingId, bucket: resolved.bucket,
        });
      } catch (err) {
        logger.warn("proactive outfitAnchor: save failed", {
          uid, pingId, bucket: resolved.bucket, err: String(err),
        });
      }
    }

    const usageWrite = pendingAnchor ?
      usageRef.set(
        {outfitAnchors: {[pendingAnchor.bucket]: pendingAnchor.entry}},
        {merge: true},
      ).catch((err) => {
        logger.warn("proactive outfitAnchor: usage write failed", {
          uid, pingId, err: String(err),
        });
      }) :
      Promise.resolve();

    await Promise.all([
      responseRef.update({
        image: {
          base64Image: bytes.toString("base64"),
          mimeType: "image/webp",
          caption,
        },
      }),
      usageWrite,
    ]);
    logger.info("proactive photo: attached", {uid, pingId});
  } catch (err) {
    if (err instanceof ProactivePhotoTooLargeError) {
      logger.warn("proactive photo: over size cap, dropped", {
        uid, pingId, bytes: err.bytes,
      });
      return;
    }
    logger.warn("proactive photo: failed", {
      uid, pingId, err: String(err),
    });
  }
}
