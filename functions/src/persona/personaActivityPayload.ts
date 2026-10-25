import {Message} from "firebase-admin/messaging";
import sharp from "sharp";

export type PersonaActivityPhase = "generating" | "portraits" | "ready" | "failed" | "cancelled";

export async function personaActivityThumbnail(bytes: Buffer): Promise<string | undefined> {
  for (const size of [96, 72, 48]) {
    for (const quality of [60, 40, 25]) {
      const thumbnail = await sharp(bytes).resize(size, size, {fit: "cover"}).jpeg({quality}).toBuffer();
      if (thumbnail.length <= 1800) return thumbnail.toString("base64");
    }
  }
  return undefined;
}

export function personaActivityPayload(args: {
  fcmToken: string;
  liveActivityToken: string;
  phase: PersonaActivityPhase;
  headshotBase64?: string;
  nowSeconds: number;
}): Message {
  const terminal = ["ready", "failed", "cancelled"].includes(args.phase);
  // Never exceed ActivityKit's combined 4 KB state/attributes budget. The
  // thumbnail is tiny enough to render directly, without widget networking.
  const thumbnail = args.phase === "ready" && (args.headshotBase64?.length ?? 0) <= 2400 ?
    args.headshotBase64 : undefined;
  return {
    token: args.fcmToken,
    apns: {
      liveActivityToken: args.liveActivityToken,
      headers: {"apns-priority": terminal ? "10" : "5"},
      payload: {
        aps: {
          "timestamp": args.nowSeconds,
          "event": terminal ? "end" : "update",
          "content-state": {phase: args.phase, ...(thumbnail ? {headshotBase64: thumbnail} : {})},
          ...(terminal ? {"dismissal-date": args.nowSeconds + (args.phase === "cancelled" ? 0 : 900)} :
            {"stale-date": args.nowSeconds + 660}),
        },
      },
    },
  };
}
