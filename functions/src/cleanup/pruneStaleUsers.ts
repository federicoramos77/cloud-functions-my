import {onSchedule} from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";
import {getFirestore, Timestamp} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";

const STALE_DAYS = 30;
const MIN_ACCOUNT_AGE_DAYS = 7;
const BATCH_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

interface UserRecord {
  uid: string;
  createdAt?: Timestamp;
  lastInteractionAt?: Timestamp;
}

async function listStaleCandidates(now: number): Promise<UserRecord[]> {
  const db = getFirestore();
  const cutoff = Timestamp.fromMillis(now - STALE_DAYS * DAY_MS);
  const snap = await db.collection("users")
    .where("lastInteractionAt", "<", cutoff)
    .orderBy("lastInteractionAt", "asc")
    .limit(BATCH_LIMIT)
    .get();
  return snap.docs.map((d): UserRecord => ({
    uid: d.id,
    createdAt: d.get("createdAt") as Timestamp | undefined,
    lastInteractionAt: d.get("lastInteractionAt") as Timestamp | undefined,
  }));
}

async function isPremiumActive(uid: string): Promise<boolean> {
  const snap = await getFirestore().doc(`users/${uid}/premium/state`).get();
  return snap.exists && snap.get("active") === true;
}

async function pruneOne(uid: string, dryRun: boolean): Promise<void> {
  const db = getFirestore();
  const userRef = db.doc(`users/${uid}`);

  // Discover subcollections — list defensively in case a future feature adds
  // one without updating this list.
  const subcollections = await userRef.listCollections();

  if (dryRun) {
    logger.info("pruneStaleUsers DRY-RUN: would prune", {
      uid,
      subcollections: subcollections.map((c) => c.id),
    });
    return;
  }

  // Storage tree first — if the doc disappears mid-prune, the user can't
  // re-derive a Storage path to clean up.
  const bucket = getStorage().bucket();
  await bucket.deleteFiles({prefix: `personas/${uid}/`}).catch((err) => {
    logger.warn("pruneStaleUsers: storage delete failed", {uid, err: String(err)});
  });

  // Subcollections.
  for (const coll of subcollections) {
    const docs = await coll.listDocuments();
    if (docs.length === 0) continue;
    const batch = db.batch();
    for (const d of docs) batch.delete(d);
    await batch.commit().catch((err) => {
      logger.warn("pruneStaleUsers: subcollection delete failed", {
        uid,
        coll: coll.id,
        err: String(err),
      });
    });
  }

  await userRef.delete().catch((err) => {
    logger.warn("pruneStaleUsers: user doc delete failed", {uid, err: String(err)});
  });

  logger.info("pruneStaleUsers: pruned", {uid});
}

export const pruneStaleUsers = onSchedule(
  {
    schedule: "0 3 * * *", // 03:00 UTC daily
    timeZone: "Etc/UTC",
    region: "us-central1",
    timeoutSeconds: 540,
    memory: "512MiB",
  },
  async (): Promise<void> => {
    const dryRun = process.env.PRUNE_DRY_RUN === "1";
    const now = Date.now();
    const minAgeCutoff = Timestamp.fromMillis(now - MIN_ACCOUNT_AGE_DAYS * DAY_MS);

    const candidates = await listStaleCandidates(now);
    logger.info("pruneStaleUsers: candidates", {
      count: candidates.length,
      dryRun,
    });

    let pruned = 0;
    let skippedPremium = 0;
    let skippedYoung = 0;

    for (const u of candidates) {
      if (u.createdAt && u.createdAt.toMillis() > minAgeCutoff.toMillis()) {
        skippedYoung++;
        continue;
      }
      const premium = await isPremiumActive(u.uid);
      if (premium) {
        skippedPremium++;
        continue;
      }
      await pruneOne(u.uid, dryRun);
      pruned++;
    }

    logger.info("pruneStaleUsers: complete", {
      pruned,
      skippedPremium,
      skippedYoung,
      dryRun,
    });
  }
);
