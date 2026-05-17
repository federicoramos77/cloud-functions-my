import {getMessaging} from "firebase-admin/messaging";
import * as logger from "firebase-functions/logger";
import {deleteStaleFcmTokenIfTerminal} from "./fcmTokenManagement.js";
import {truncateNotificationBody} from "./truncateNotificationBody.js";

export interface SendProactivePushArgs {
  uid: string;
  token: string;
  personaName: string;
  pingId: string;
  firstBubbleText: string;
}

/**
 * Best-effort alert push for a server-generated proactive message. Mirrors
 * sendChatBubblePush in shape: `data.kind: "proactive"` + `pingId` for
 * in-app routing, and `apns.thread-id = pingId` so the system groups
 * multiple proactive notifications cleanly. Returns true when FCM
 * accepted the message, false otherwise — the caller has already
 * persisted the response doc, so iOS will still pick the bubbles up on
 * the next listener tick even on push failure.
 */
export async function sendProactivePush(
  args: SendProactivePushArgs
): Promise<boolean> {
  const body = truncateNotificationBody(args.firstBubbleText);
  try {
    await getMessaging().send({
      token: args.token,
      notification: {title: args.personaName, body},
      data: {kind: "proactive", pingId: args.pingId},
      apns: {
        payload: {
          aps: {
            "sound": "default",
            "thread-id": args.pingId,
          },
        },
      },
    });
    logger.info("[push] proactive sent", {uid: args.uid, pingId: args.pingId});
    return true;
  } catch (err) {
    const errCode = (err as {code?: string})?.code ?? "unknown";
    logger.warn("[push] proactive send failed", {
      uid: args.uid,
      pingId: args.pingId,
      errCode,
      err: String(err),
    });
    await deleteStaleFcmTokenIfTerminal(args.uid, errCode, "push proactive");
    return false;
  }
}
