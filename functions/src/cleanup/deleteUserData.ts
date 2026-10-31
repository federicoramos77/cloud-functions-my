import {onCall, HttpsError} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {deleteUserScopedAssets} from "./deleteUserScopedAssets.js";

/**
 * User-initiated "Delete all data" callable. Preserves AI permission and `premium/state` —
 * losing a paid entitlement on data delete is worse UX than keeping the
 * subscription tied to the surviving uid. See `deleteUserScopedAssets` for
 * the rest of the wipe semantics.
 */
export const deleteUserData = onCall(
  {
    region: "us-central1",
    timeoutSeconds: 60,
    memory: "256MiB",
  },
  async (request): Promise<{ok: true}> => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    logger.info("deleteUserData: starting", {uid});

    await deleteUserScopedAssets(uid, {
      preserveSubcollections: ["premium", "fcmTokens", "privacy"],
      deleteUserDoc: false,
    });

    logger.info("deleteUserData: complete", {uid});
    return {ok: true};
  }
);
