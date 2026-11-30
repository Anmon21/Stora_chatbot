export type Identifier = { kind: 'phone' | 'order'; value: string };

// Phone: optional +976/976 prefix, 8 digits (optionally 4+4 split by space/dash), no digit directly before or after.
const PHONE = /(?<!\d)(?:\+?976[\s-]?)?(\d{4})[\s-]?(\d{4})(?!\d)/g;

/**
 * Finds phone and order numbers without stripping spaces first (so "50000 99112233" stays two numbers).
 * Returns every match in text order; callers use the first and log a warning if there are more.
 * orderPattern: TODO(team) regex. When absent, only phone numbers are detected.
 */
export function detectIdentifiers(text: string, orderPattern?: RegExp): Identifier[] {
  const found: Array<Identifier & { index: number }> = [];
  const orderSpans: Array<[number, number]> = [];
  if (orderPattern) {
    const re = new RegExp(orderPattern.source, orderPattern.flags.includes('g') ? orderPattern.flags : orderPattern.flags + 'g');
    for (const m of text.matchAll(re)) {
      const index = m.index ?? 0;
      orderSpans.push([index, index + m[0].length]);
      found.push({ kind: 'order', value: m[0], index });
    }
  }
  for (const m of text.matchAll(PHONE)) {
    const index = m.index ?? 0;
    // Digits inside a recognised order number (e.g. SM-20264821) are not a separate phone number.
    if (orderSpans.some(([a, b]) => index >= a && index < b)) continue;
    found.push({ kind: 'phone', value: `${m[1]}${m[2]}`, index });
  }
  return found.sort((a, b) => a.index - b.index).map(({ kind, value }) => ({ kind, value }));
}
