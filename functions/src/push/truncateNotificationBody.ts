// Body cap so iOS lock-screen notifications stay readable. Anything past
// the cutoff is replaced with an ellipsis — the full bubble is already
// persisted server- and client-side and renders normally on app launch.
export const NOTIFICATION_BODY_MAX = 140;

export function truncateNotificationBody(
  text: string,
  max: number = NOTIFICATION_BODY_MAX
): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max - 1).trimEnd() + "…";
}
