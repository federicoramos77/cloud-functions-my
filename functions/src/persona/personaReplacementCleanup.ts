import {getFirestore} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import * as logger from "firebase-functions/logger";

/** Capture old assets before generation; execute only after successful commit.
 * Never enumerate-and-delete after publishing the new persona: the app can
 * already be writing fresh context or regenerating its new portraits then.
 */
export async function preparePersonaReplacementCleanup(uid: string): Promise<() => Promise<void>> {
  const user = getFirestore().doc(`users/${uid}`);
  const preserve = new Set(["premium", "fcmTokens", "privacy", "persona", "personaCreateRequests"]);
  const [[files], collections] = await Promise.all([
    getStorage().bucket().getFiles({prefix: `personas/${uid}/`}),
    user.listCollections(),
  ]);
  const snapshots = await Promise.all(collections.filter((collection) => !preserve.has(collection.id))
    .map((collection) => collection.get()));
  const docs = snapshots.flatMap((snapshot) => snapshot.docs);
  return async () => {
    await Promise.all([
      ...files.map((file) => file.delete({ignoreNotFound: true}).catch(() => {
        logger.warn("Previous persona image cleanup failed", {uid});
      })),
      ...docs.map((doc) => doc.ref.delete({lastUpdateTime: doc.updateTime}).catch(() => {
        // A write since capture belongs to current activity; keep it.
        logger.info("Previous persona context changed during creation; preserving it", {uid});
      })),
    ]);
  };
}
