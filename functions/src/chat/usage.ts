// Per-day caps and the date-bucket helper that keys them. Both `chat` and
// `generateChatPhoto` write to `users/{uid}/usage/main` and read these
// caps; keep them here so a bump in one place can't drift out of sync
// with the prompt that announces it to the persona.

export const DAILY_MESSAGE_CAP = 200;
export const DAILY_IMAGE_CAP = 5;

export function isoToday(): string {
  return new Date().toISOString().slice(0, 10);
}
