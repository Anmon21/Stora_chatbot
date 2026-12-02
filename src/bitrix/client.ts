import type { Config } from '../config.js';
import type { Pool } from '../db/index.js';
import type { Logger } from '../logger.js';
import { loadAuth, refreshAuth, type BitrixAuth } from './auth.js';
import { OUTBOUND_TIMEOUT_MS } from '../timeouts.js';

export class BitrixError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

type Envelope<T> = { result?: T; error?: string; error_description?: string };

/**
 * REST client for the Bitrix24 local app. Calls https://DOMAIN/rest/METHOD.json with the
 * access token; refreshes the token proactively (<60s left) and once on `expired_token`.
 */
export function createBitrixClient(cfg: Config, pool: Pool, log: Logger, onRefreshFailure?: (e: Error) => void, fetchImpl: typeof fetch = fetch) {
  let cached: BitrixAuth | null = null;

  async function auth(): Promise<BitrixAuth> {
    cached ??= await loadAuth(pool);
    if (!cached) throw new BitrixError('Bitrix24 app is not installed (no tokens stored)', 'NOT_INSTALLED');
    if (cached.expiresAt.getTime() - Date.now() < 60_000) {
      cached = await refreshAuth(cfg, pool, log, cached, onRefreshFailure, fetchImpl);
    }
    return cached;
  }

  async function call<T = unknown>(method: string, params: Record<string, unknown> = {}, retried = false): Promise<T> {
    const a = await auth();
    const res = await fetchImpl(`https://${a.domain}/rest/${method}.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...params, auth: a.accessToken }),
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
    const j = (await res.json().catch(() => ({}))) as Envelope<T>;
    if (j.error === 'expired_token' && !retried) {
      cached = await refreshAuth(cfg, pool, log, a, onRefreshFailure, fetchImpl);
      return call<T>(method, params, true);
    }
    if (j.error) throw new BitrixError(`${method}: ${j.error} ${j.error_description ?? ''}`.trim(), j.error);
    return j.result as T;
  }

  /** Invalidate the in-memory cache after the install handler stores new tokens. */
  function reset() { cached = null; }

  const connector = cfg.BITRIX_CONNECTOR_ID;
  const line = cfg.BITRIX_LINE_ID;

  return {
    call, reset,
    status: () => call<{ CONFIGURED: boolean; STATUS: boolean; ERROR: boolean }>('imconnector.status', { CONNECTOR: connector, LINE: line }),

    /** Customer → Bitrix24 (imconnector.send.messages). chatId is our external chat key. */
    sendMessage: (p: { userId: string; name: string; chatName?: string; chatId: string; messageId: string; text: string; date?: number }) =>
      call<{ SUCCESS: boolean; DATA: { RESULT: Array<{ SUCCESS: boolean; ERRORS?: unknown[]; session?: { ID: string; CHAT_ID: string } }> } }>(
        'imconnector.send.messages',
        {
          CONNECTOR: connector, LINE: line,
          MESSAGES: [{
            user: { id: p.userId, name: p.name },
            message: { id: p.messageId, date: p.date ?? Math.floor(Date.now() / 1000), text: p.text },
            chat: { id: p.chatId, name: p.chatName ?? p.name },
          }],
        },
      ),

    /** Marks an agent message as delivered to the customer. */
    sendDeliveryStatus: (p: { bitrixMessageId: number; bitrixChatId?: number; externalMessageId: string; chatId: string }) =>
      call('imconnector.send.status.delivery', {
        CONNECTOR: connector, LINE: line,
        MESSAGES: [{
          im: { message_id: p.bitrixMessageId, ...(p.bitrixChatId ? { chat_id: p.bitrixChatId } : {}) },
          message: { id: [p.externalMessageId], date: Math.floor(Date.now() / 1000) },
          chat: { id: p.chatId },
        }],
      }),
  };
}
export type BitrixClient = ReturnType<typeof createBitrixClient>;
