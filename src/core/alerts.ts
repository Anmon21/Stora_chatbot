import type { Logger } from '../logger.js';

/** One fixed sentence per kind. The alerter takes only a kind, so no customer data or token can reach an alert. */
const SENTENCES = {
  processing_failed: 'Message processing or a background task failed. Check the server logs.',
  webhook_error: 'A webhook request failed with a server error. Check the server logs.',
  bitrix_refresh_failed: 'Bitrix24 token refresh failed. The Bitrix24 app may need to be reinstalled.',
  order_service_down: 'The order service is not responding. Order questions are being handed to agents.',
  agent_delivery_failed: 'An agent reply was not delivered to the customer.',
};
export type AlertKind = keyof typeof SENTENCES;
export type Alerter = (kind: AlertKind) => void;

/**
 * Posts {"text": ...} to the alert webhook, at most once per kind per cooldown. Fire and forget: it returns at once and
 * never throws. A failed send clears the cooldown so the next occurrence tries again. The URL is a secret: neither it
 * nor a fetch error message (which can contain it) is logged.
 */
export function createAlerter(o: {
  url?: string; log: Logger; fetchImpl?: typeof fetch; now?: () => number; cooldownMs?: number; timeoutMs?: number;
}): Alerter {
  const { url, log, fetchImpl = fetch, now = Date.now, cooldownMs = 15 * 60_000, timeoutMs = 5000 } = o;
  const lastSent = new Map<AlertKind, number>();

  async function post(target: string, kind: AlertKind) {
    const res = await fetchImpl(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `[stora-chatbot] ${SENTENCES[kind]}` }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`status ${res.status}`);
  }

  return (kind) => {
    if (!url) {
      log.warn({ alert: kind }, 'alert not sent: ALERT_WEBHOOK_URL is not set');
      return;
    }
    const at = now();
    const last = lastSent.get(kind);
    if (last !== undefined && at - last < cooldownMs) return;
    lastSent.set(kind, at);
    post(url, kind).catch((e) => {
      lastSent.delete(kind);
      const message = (e as Error).message;
      log.error({ alert: kind, err: /^status \d+$/.test(message) ? message : (e as Error).name }, 'sending alert failed');
    });
  };
}
