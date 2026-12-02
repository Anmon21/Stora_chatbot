import type { Config } from '../config.js';
import type { Platform } from './webhook.js';
import { splitByBytes } from './split.js';
import { OUTBOUND_TIMEOUT_MS } from '../timeouts.js';

export type SendResult = { messageId: string };

export class MetaSendError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number) {
    super(message);
  }
}

/**
 * Sends a text message. Standard RESPONSE by default; `humanAgent` adds the HUMAN_AGENT tag (window choice is in meta/window.ts).
 * Messenger: POST graph.facebook.com/{ver}/{PAGE_ID}/messages, Page token.
 * Instagram (Unified login): POST graph.facebook.com/{ver}/{IG_ID}/messages, Bearer system-user token.
 * New Meta apps (since late Oct 2026) no longer offer Instagram Login, whose host was graph.instagram.com.
 */
/** humanAgent: send with the HUMAN_AGENT tag (customer's last message is 24h to 7d old). */
export type SendOptions = { humanAgent?: boolean };

export function createMetaSender(cfg: Config, fetchImpl: typeof fetch = fetch) {
  /** Long text is split (Instagram limit is 1000 bytes; the same limit is applied to Messenger). Returns the last message id. */
  return async function send(platform: Platform, recipientId: string, text: string, opts: SendOptions = {}): Promise<SendResult> {
    let last: SendResult | undefined;
    for (const part of splitByBytes(text)) last = await sendOne(platform, recipientId, part, opts);
    return last ?? sendOne(platform, recipientId, text, opts);
  };

  async function sendOne(platform: Platform, recipientId: string, text: string, opts: SendOptions): Promise<SendResult> {
    let url: string;
    let token: string | undefined;
    let body: Record<string, unknown>;
    if (platform === 'messenger') {
      token = cfg.MESSENGER_PAGE_TOKEN;
      url = `https://graph.facebook.com/${cfg.META_GRAPH_VERSION}/${cfg.MESSENGER_PAGE_ID ?? 'me'}/messages`;
      body = { recipient: { id: recipientId }, messaging_type: 'RESPONSE', message: { text } };
    } else {
      token = cfg.INSTAGRAM_TOKEN;
      url = `https://graph.facebook.com/${cfg.META_GRAPH_VERSION}/${cfg.INSTAGRAM_ACCOUNT_ID ?? 'me'}/messages`;
      body = { recipient: { id: recipientId }, message: { text } };
    }
    if (opts.humanAgent) {
      // 24h-7d window: Human Agent message tag. UNVERIFIED with a live call (Messenger shape from the Send API docs;
      // the Instagram body is assumed identical). Needs the Human Agent permission/feature on the app.
      body.messaging_type = 'MESSAGE_TAG';
      body.tag = 'HUMAN_AGENT';
    }
    if (!token) throw new MetaSendError(`No access token configured for ${platform}`, 0);

    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => ({}))) as {
      message_id?: string;
      error?: { message?: string; code?: number };
    };
    if (!res.ok || !json.message_id) {
      throw new MetaSendError(json.error?.message ?? `Meta send failed (${res.status})`, res.status, json.error?.code);
    }
    return { messageId: json.message_id };
  }
}
export type MetaSender = ReturnType<typeof createMetaSender>;
