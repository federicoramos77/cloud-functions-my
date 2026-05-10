import * as logger from "firebase-functions/logger";
import {getFirestore} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";

const DELETE_BATCH_SIZE = 450;

export interface DeleteUserScopedAssetsOptions {
  /**
   * Subcollections to skip when wiping `users/{uid}/*`. Default keeps the
   * subscription mirror so an explicit user-initiated data delete doesn't
   * also drop their paid entitlement.
   */
  preserveSubcollections?: string[];

  /**
   * When true, delete the `users/{uid}` doc itself after the subcollections
   * are wiped. The cron prune wants this; the explicit delete-all-data flow
   * does not (it preserves the credits ledger and personasCreated counter).
   */
  deleteUserDoc?: boolean;
}

/**
 * Wipes everything we own under a single uid:
 *   - Storage tree at `personas/{uid}/`
 *   - Every subcollection under `users/{uid}/` (sans `preserveSubcollections`)
 *   - Optionally the `users/{uid}` doc itself
 *
 * Errors on individual delete operations are logged + swallowed so a partial
 * failure (e.g., one Storage object 403s, one subcollection batch races a
 * concurrent write) doesn't abandon the rest of the cleanup mid-flight.
 */
export async function deleteUserScopedAssets(
  uid: string,
  opts: DeleteUserScopedAssetsOptions = {}
): Promise<void> {
  const {preserveSubcollections = [], deleteUserDoc = false} = opts;
  const db = getFirestore();
  const userRef = db.doc(`users/${uid}`);
  const preserve = new Set(preserveSubcollections);

  const storageDelete = getStorage().bucket()
    .deleteFiles({prefix: `personas/${uid}/`})
    .catch((err) => {
      logger.warn("deleteUserScopedAssets: storage delete failed", {
        uid,
        err: String(err),
      });
    });

  // Discover subcollections defensively so a future feature that adds a
  // new one without updating call sites still gets swept.
  const subcollections = await userRef.listCollections();
  const subcollectionWipes = subcollections
    .filter((coll) => !preserve.has(coll.id))
    .map(async (coll) => {
      const docs = await coll.listDocuments();
      if (docs.length === 0) return;
      // Firestore batches are hard-capped at 500 ops, so chunk to avoid
      // silently leaving rows behind when a subcollection grows past the cap.
      for (let i = 0; i < docs.length; i += DELETE_BATCH_SIZE) {
        const slice = docs.slice(i, i + DELETE_BATCH_SIZE);
        const batch = db.batch();
        for (const d of slice) batch.delete(d);
        await batch.commit().catch((err) => {
          logger.warn("deleteUserScopedAssets: subcollection delete failed", {
            uid,
            coll: coll.id,
            err: String(err),
          });
        });
      }
    });

  // Storage and subcollections are independent — race them. The user doc
  // delete still waits so it can't outpace its own subcollection wipe.
  await Promise.all([storageDelete, ...subcollectionWipes]);

  if (deleteUserDoc) {
    await userRef.delete().catch((err) => {
      logger.warn("deleteUserScopedAssets: user doc delete failed", {
        uid,
        err: String(err),
      });
    });
  }
}
