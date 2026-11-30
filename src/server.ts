import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Pool } from './db/index.js';
import type { Logger } from './logger.js';
import type { MetaSender } from './meta/send.js';
import type { BitrixClient } from './bitrix/client.js';
import { verifyMetaSignature } from './meta/signature.js';
import { parseWebhook, type InboundEvent, type Platform } from './meta/webhook.js';
import { loadAuth, saveAuth } from './bitrix/auth.js';
import { extractAgentMessages, parseBitrixBody, tokensMatch } from './bitrix/events.js';
import * as q from './db/queries.js';

export type Deps = {
  cfg: Config; pool: Pool; log: Logger; sendMeta: MetaSender; bitrix: BitrixClient;
  fetchImpl?: typeof fetch;
};

const BB_TAGS = /\[\/?(?:b|i|u|s|url|br|code|quote|size|color|img|p)(?:=[^\]]*)?\]/gi;
const stripBb = (s: string) => s.replace(BB_TAGS, '').trim();

export function buildServer(deps: Deps): FastifyInstance {
  const { cfg, pool, log } = deps;
  const app = Fastify({ loggerInstance: log as any, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 1_048_576 });

  // Keep raw bytes: Meta signs them, and Bitrix24 bodies are form-urlencoded.
  app.addContentTypeParser(['application/json', 'application/x-www-form-urlencoded'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.get('/health', async () => ({ ok: true }));

  // ---- Meta ----
  app.get('/webhooks/meta', async (req, reply) => {
    const query = req.query as Record<string, string | undefined>;
    if (query['hub.mode'] === 'subscribe' && tokensMatch(cfg.META_VERIFY_TOKEN, query['hub.verify_token'])) {
      return reply.type('text/plain').send(query['hub.challenge'] ?? '');
    }
    return reply.code(403).send('forbidden');
  });

  app.post('/webhooks/meta', async (req, reply) => {
    const raw = req.body as Buffer;
    if (!verifyMetaSignature(cfg.META_APP_SECRET, raw, req.headers['x-hub-signature-256'] as string | undefined)) {
      log.warn('meta webhook rejected: invalid signature');
      return reply.code(401).send('invalid signature');
    }
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return reply.code(400).send('bad json'); }

    const { events } = parseWebhook(body);
    const queued: Array<{ ev: InboundEvent; messageId: string; conversationId: string }> = [];
    for (const ev of events) {
      const conv = await q.upsertConversation(pool, ev.platform, ev.externalUserId, new Date(ev.timestamp));
      const id = await q.insertMessage(pool, {
        conversationId: conv.id, direction: 'in', sender: 'customer', text: ev.text,
        externalMessageId: ev.mid, status: 'received',
      });
      if (id) queued.push({ ev, messageId: id, conversationId: conv.id }); // null = duplicate, ignore
    }
    // Respond 200 first, process asynchronously.
    setImmediate(() => {
      for (const item of queued) {
        processInbound(deps, item.ev, item.messageId, item.conversationId).catch((e) =>
          log.error({ err: (e as Error).message }, 'inbound processing failed'));
      }
    });
    return reply.code(200).send('ok');
  });

  // ---- Bitrix24 ----
  // Initial installation path (ONAPPINSTALL). Tokens arrive under `auth`.
  app.post('/bitrix/install', async (req, reply) => {
    const body = parseBitrixBody(req.body as Buffer, req.headers['content-type']);
    const a = body.auth;
    if (!a?.access_token || !a?.refresh_token || !a?.application_token || !a?.member_id || !a?.domain) {
      return reply.code(400).send('missing auth');
    }
    if (a.domain !== cfg.BITRIX_DOMAIN) {
      log.warn('bitrix install rejected: unexpected portal domain');
      return reply.code(403).send('unexpected domain');
    }
    // Verify the token really belongs to our local app: app.info CODE must equal client_id.
    const f = deps.fetchImpl ?? fetch;
    const info = await f(`https://${a.domain}/rest/app.info.json?auth=${encodeURIComponent(a.access_token)}`, { signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json() as Promise<{ result?: { CODE?: string } }>).catch(() => ({ result: undefined }));
    if (info.result?.CODE !== cfg.BITRIX_CLIENT_ID) {
      log.warn('bitrix install rejected: app.info CODE mismatch');
      return reply.code(403).send('app mismatch');
    }
    await saveAuth(pool, {
      accessToken: a.access_token, refreshToken: a.refresh_token,
      expiresAt: new Date(Date.now() + (Number(a.expires_in) || 3600) * 1000),
      domain: a.domain, memberId: a.member_id, applicationToken: a.application_token,
    });
    deps.bitrix.reset();
    log.info('bitrix app installed, tokens stored');
    return reply.code(200).send('ok');
  });

  // Settings slider required by imconnector.register (PLACEMENT_HANDLER).
  app.all('/bitrix/placement', async (_req, reply) =>
    reply.type('text/html').send('<!doctype html><meta charset="utf-8"><p>Stora chatbot connector is configured on the server.</p>'));

  app.post('/webhooks/bitrix', async (req, reply) => {
    const body = parseBitrixBody(req.body as Buffer, req.headers['content-type']);
    const stored = await loadAuth(pool);
    if (!tokensMatch(stored?.applicationToken, body.auth?.application_token)) {
      log.warn('bitrix event rejected: application_token mismatch');
      return reply.code(403).send('forbidden');
    }
    const event = String(body.event ?? '').toUpperCase();
    if (event === 'ONIMCONNECTORMESSAGEADD') {
      const msgs = extractAgentMessages(body);
      setImmediate(() => {
        for (const m of msgs) {
          handleAgentMessage(deps, m).catch((e) => log.error({ err: (e as Error).message }, 'agent message handling failed'));
        }
      });
    } else {
      log.info({ event }, 'bitrix event ignored (Day 1)');
    }
    return reply.code(200).send('ok');
  });

  return app;
}

/** Bitrix24 user.name allows only letters, spaces, hyphens, apostrophes (max 25 chars): no digits or bullets. */
function profileName(platform: Platform): string {
  return platform === 'instagram' ? 'Instagram хэрэглэгч' : 'Messenger хэрэглэгч';
}
/** The masked id suffix goes in the chat name, which has no such restriction. */
function chatName(platform: Platform, userId: string): string {
  return `${profileName(platform)} ••${userId.slice(-4)}`;
}

/** Day 1 processing: ECHO_MODE replies with the text; otherwise forward to Bitrix24 (interim, replaced by the Day 2/3 pipeline). */
async function processInbound(deps: Deps, ev: InboundEvent, messageId: string, conversationId: string) {
  const { cfg, pool, log } = deps;
  try {
    if (cfg.ECHO_MODE) {
      const text = ev.text ?? 'Одоогоор зөвхөн текст мессеж уншиж чадна.';
      const sent = await deps.sendMeta(ev.platform, ev.externalUserId, text);
      await q.insertMessage(pool, { conversationId, direction: 'out', sender: 'bot', text, externalMessageId: sent.messageId, route: 'template', status: 'sent' });
    } else if (ev.text) {
      const chatId = `${ev.platform}:${ev.externalUserId}`;
      const res = await deps.bitrix.sendMessage({
        userId: chatId, name: profileName(ev.platform), chatName: chatName(ev.platform, ev.externalUserId),
        chatId, messageId: ev.mid, text: ev.text,
      });
      const r = res.DATA.RESULT[0];
      if (!r?.SUCCESS) throw new Error('bitrix send.messages returned SUCCESS=false');
      if (r.session?.CHAT_ID) await q.setBitrixChatId(pool, conversationId, r.session.CHAT_ID);
    }
    await q.setMessageStatus(pool, messageId, 'processed');
  } catch (e) {
    log.error({ err: (e as Error).message, platform: ev.platform }, 'processing failed');
    await q.setMessageStatus(pool, messageId, 'failed', { error: (e as Error).message });
  }
}

async function handleAgentMessage(deps: Deps, m: ReturnType<typeof extractAgentMessages>[number]) {
  const { pool, log } = deps;
  const i = m.externalChatId.indexOf(':');
  const platform = m.externalChatId.slice(0, i) as Platform;
  const userId = m.externalChatId.slice(i + 1);
  if (i < 0 || (platform !== 'messenger' && platform !== 'instagram')) {
    log.warn('agent message for unknown chat id'); return;
  }
  const conv = await q.findConversation(pool, platform, userId);
  if (!conv) { log.warn('agent message for unknown conversation'); return; }
  const text = stripBb(m.text);
  const bxId = `bx:${m.bitrixMessageId}`;
  const rowId = await q.insertMessage(pool, { conversationId: conv.id, direction: 'out', sender: 'agent', text, externalMessageId: bxId, route: 'forward', status: 'received' });
  if (!rowId) return; // duplicate event
  try {
    const sent = await deps.sendMeta(platform, userId, text);
    await q.setMessageStatus(pool, rowId, 'sent', { meta_message_id: sent.messageId });
    await q.touchAgentMessage(pool, conv.id);
    await deps.bitrix.sendDeliveryStatus({
      bitrixMessageId: m.bitrixMessageId, bitrixChatId: m.bitrixChatId, externalMessageId: sent.messageId, chatId: m.externalChatId,
    });
  } catch (e) {
    log.error({ err: (e as Error).message }, 'delivering agent message failed');
    await q.setMessageStatus(pool, rowId, 'failed', { error: (e as Error).message });
  }
}
