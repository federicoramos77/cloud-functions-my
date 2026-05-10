import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {getMessaging} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";

// Body cap so iOS lock-screen notifications stay readable. Anything past the
// cutoff is replaced with an ellipsis — the full bubble is already in the
// response doc and renders normally on app launch.
const NOTIFICATION_BODY_MAX = 140;

// Mirrors the proactive scheduler's terminal-token list so we clean up
// invalid tokens consistently across the codebase.
const TERMINAL_TOKEN_ERRORS = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-argument",
  "messaging/invalid-registration-token",
  "messaging/mismatched-credential",
  "messaging/sender-id-mismatch",
]);

/**
 * Reads the FCM token uploaded via `registerFcmToken`. Caller fetches once
 * per turn so the per-bubble loop doesn't issue redundant reads.
 */
export async function readFcmToken(uid: string): Promise<string | undefined> {
  try {
    const snap = await getFirestore()
      .doc(`users/${uid}/fcmTokens/main`)
      .get();
    return snap.data()?.token as string | undefined;
  } catch (err) {
    logger.warn("[push] chatBubble token read failed", {uid, err: String(err)});
    return undefined;
  }
}

/**
 * Best-effort per-bubble notification when the iOS app is not foreground.
 * Sends an alert push with `kind: "chatBubble"` and
 * `apns.threadId = responseId` so multiple bubbles from the same turn group
 * together in iOS notification UI.
 *
 * All failures are swallowed — chat delivery must continue even if a single
 * push fails. Terminal token errors clear the stale token (mirroring
 * `tickProactiveLifeClock`'s cleanup) so we don't burn writes against a
 * broken installation.
 */
export async function sendChatBubblePush(
  uid: string,
  token: string,
  args: {
    responseId: string;
    bubbleId: string;
    title: string;
    text: string;
  }
): Promise<void> {
  const body = truncateForNotification(args.text);

  try {
    await getMessaging().send({
      token,
      notification: {
        title: args.title,
        body,
      },
      data: {
        kind: "chatBubble",
        responseId: args.responseId,
        bubbleId: args.bubbleId,
      },
      apns: {
        payload: {
          aps: {
            "sound": "default",
            "thread-id": args.responseId,
          },
        },
      },
    });
    logger.info("[push] chatBubble sent", {
      uid,
      responseId: args.responseId,
      bubbleId: args.bubbleId,
    });
  } catch (err) {
    const errCode = (err as {code?: string})?.code ?? "unknown";
    logger.warn("[push] chatBubble send failed", {
      uid,
      errCode,
      err: String(err),
    });

    if (TERMINAL_TOKEN_ERRORS.has(errCode)) {
      const db = getFirestore();
      await Promise.all([
        db.doc(`users/${uid}/fcmTokens/main`).delete(),
        db.doc(`users/${uid}/lifeClock/main`)
          .set({fcmToken: FieldValue.delete()}, {merge: true}),
      ]).catch((cleanupErr) => {
        logger.warn("[push] chatBubble token cleanup failed", {
          uid,
          cleanupErr: String(cleanupErr),
        });
      });
    }
  }
}

function truncateForNotification(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= NOTIFICATION_BODY_MAX) return trimmed;
  return trimmed.slice(0, NOTIFICATION_BODY_MAX - 1).trimEnd() + "…";
}
