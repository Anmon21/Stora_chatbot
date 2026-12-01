import { HANDOFF_KEYWORDS } from './handoff-keywords.js';

/**
 * Returns the first matching keyword (for logging) or null. Substring match on purpose, so stems like
 * "ажилтан" also match "ажилтантай". The cost is occasional false positives, which only cause a handoff.
 */
export function matchesHandoffKeyword(text: string, list: readonly string[] = HANDOFF_KEYWORDS): string | null {
  const t = text.toLowerCase().replace(/\s+/g, ' ');
  return list.find((k) => t.includes(k)) ?? null;
}
