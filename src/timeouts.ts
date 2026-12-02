/**
 * Longest wait for one outbound call that sits on the reply path (Meta send, Bitrix24 call and token refresh, and the
 * default for the Gemini call). Meta expects an automated reply within 30 s; the worst-case sums are in docs/app-review.md.
 */
export const OUTBOUND_TIMEOUT_MS = 8_000;
