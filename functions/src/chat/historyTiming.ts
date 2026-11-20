import {daysBetweenDateKeys, localDateKey} from "./contextFormat.js";
import {ChatHistoryItem} from "./types.js";

const MIN_GAP_MINUTES = 60;
const TAIL_NOTABLE_MINUTES = 10;

function minutesBetween(earlierISO: string, laterISO: string): number {
  const ms = new Date(laterISO).getTime() - new Date(earlierISO).getTime();
  return Math.max(0, Math.floor(ms / 60_000));
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function relativeDuration(minutes: number): string {
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return plural(minutes, "minute");
  if (minutes < 24 * 60) return plural(Math.floor(minutes / 60), "hour");
  return plural(Math.floor(minutes / (24 * 60)), "day");
}

function clockTime(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
}

/**
 * Short bracketed note slotted between two history items so the model can
 * feel time passing. Null below an hour (mid-flow noise). Day wording is by
 * calendar day in the user's timezone, not elapsed hours.
 */
export function gapMarker(earlierISO: string, laterISO: string, userTz: string): string | null {
  const minutes = minutesBetween(earlierISO, laterISO);
  if (minutes < MIN_GAP_MINUTES) return null;

  const dayGap = daysBetweenDateKeys(
    localDateKey(earlierISO, userTz),
    localDateKey(laterISO, userTz)
  );
  if (dayGap === 0) return `[about ${plural(Math.floor(minutes / 60), "hour")} later]`;
  if (dayGap === 1) return "[the next day]";
  return `[${dayGap} days later]`;
}

function unansweredTail(history: ChatHistoryItem[]): ChatHistoryItem[] {
  let start = history.length;
  while (start > 0 && history[start - 1].role === "user") start--;
  return history.slice(start);
}

/** `sentAtISO` of the first unanswered user message, when the client sent one. */
export function turnStartISO(history: ChatHistoryItem[]): string | undefined {
  return unansweredTail(history)[0]?.sentAtISO;
}

/**
 * Tells the model when the unanswered messages were actually written, but
 * only when that is notable: the newest is already old, or they span a while.
 * Null for fresh rapid-fire tails and for clients that send no timestamps.
 */
export function tailTimingLine(
  history: ChatHistoryItem[],
  nowISO: string,
  userTz: string
): string | null {
  const tail = unansweredTail(history);
  const stamps = tail.flatMap((m) => (m.sentAtISO ? [m.sentAtISO] : []));
  if (stamps.length === 0) return null;

  const first = stamps[0];
  const last = stamps[stamps.length - 1];
  const age = minutesBetween(last, nowISO);
  const span = minutesBetween(first, last);
  if (age < TAIL_NOTABLE_MINUTES && span < TAIL_NOTABLE_MINUTES) return null;

  const when = tail.length === 1 ?
    `at ${clockTime(first, userTz)}` :
    `between ${clockTime(first, userTz)} and ${clockTime(last, userTz)}`;

  const lastAssistantISO = history[history.length - tail.length - 1]?.sentAtISO;
  const firstTailISO = tail[0].sentAtISO;
  const sinceReply = lastAssistantISO && firstTailISO ?
    `, ${relativeDuration(minutesBetween(lastAssistantISO, firstTailISO))} after your last reply` :
    "";

  return `- They sent you ${plural(tail.length, "unanswered message")} ${when} their time ` +
    `(${relativeDuration(age)} ago${sinceReply}). Reply knowing that time has passed.`;
}
