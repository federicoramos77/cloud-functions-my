import {getMessaging} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";
import {deleteStaleFcmTokenIfTerminal} from "./fcmTokenManagement.js";
import {truncateNotificationBody} from "./truncateNotificationBody.js";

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
  const body = truncateNotificationBody(args.text);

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
    await deleteStaleFcmTokenIfTerminal(uid, errCode, "push chatBubble");
  }
}
