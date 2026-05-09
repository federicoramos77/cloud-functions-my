import cityTimezones from "city-timezones";

/**
 * Resolve a persona's IANA timezone from a free-form `currentCity` string
 * the LLM produced (e.g. "Buenos Aires, Argentina" or just "Tokyo").
 *
 * Lookup is fuzzy: try the full string verbatim, then strip trailing
 * `, <country>`, then try each whitespace-split token. On miss, return
 * the supplied `fallback` (typically the user's device timezone in the
 * caller). If both are empty / unresolvable, return "UTC" as a last resort.
 *
 * No network calls — `city-timezones` ships ~17k cities offline.
 */
export function resolvePersonaTimezone(
  currentCity: string,
  fallback: string
): string {
  const normalizedFallback = fallback.trim() || "UTC";
  const trimmed = currentCity.trim();
  if (trimmed.length === 0) return normalizedFallback;

  const candidates: string[] = [trimmed];
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx > 0) {
    candidates.push(trimmed.slice(0, commaIdx).trim());
  }
  for (const token of trimmed.split(/[\s,]+/)) {
    const t = token.trim();
    if (t.length > 1 && !candidates.includes(t)) candidates.push(t);
  }

  for (const candidate of candidates) {
    const matches = cityTimezones.lookupViaCity(candidate);
    if (matches.length > 0 && matches[0].timezone) {
      return matches[0].timezone;
    }
  }
  return normalizedFallback;
}
