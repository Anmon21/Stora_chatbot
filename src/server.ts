import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Pool } from './db/index.js';
import type { Logger } from './logger.js';
import { verifyMetaSignature } from './meta/signature.js';
import { parseWebhook, type InboundEvent } from './meta/webhook.js';
import { enqueueInbound, type QueueDeps } from './core/pipeline.js';
import { loadAuth, saveAuth } from './bitrix/auth.js';
import { extractAgentMessages, extractFinishedChats, parseBitrixBody, tokensMatch } from './bitrix/events.js';
import { handleAgentMessage, type AgentReplyDeps } from './core/agent-reply.js';
import * as q from './db/queries.js';

export type Deps = QueueDeps & AgentReplyDeps & {
  /** Counts work started outside the queue (agent replies), so a shutdown waits for it. */
  track?: <T>(work: Promise<T>) => Promise<T>;
  fetchImpl?: typeof fetch;
};

/**
 * A Bitrix24 request body as an object, or null when it is not one. Anyone can post to these routes, so a bad body must be
 * a 400: a 500 would let a stranger raise webhook_error, or keep its cooldown armed so a real failure goes unreported.
 */
function readBitrixBody(req: FastifyRequest): Record<string, any> | null {
  try {
    const body: unknown = parseBitrixBody(req.body as Buffer, req.headers['content-type']);
    return typeof body === 'object' ? (body as Record<string, any> | null) : null;
  } catch {
    return null;
  }
}

export function buildServer(deps: Deps): FastifyInstance {
  const { cfg, pool, log } = deps;
  const app = Fastify({ loggerInstance: log as any, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 1_048_576 });

  // Keep raw bytes: Meta signs them, and Bitrix24 bodies are form-urlencoded.
  app.addContentTypeParser(['application/json', 'application/x-www-form-urlencoded'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  // 4xx keeps Fastify's default response; a server error is logged, alerted and answered without details.
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) return reply.code(status).send(err);
    // A JSON SyntaxError message quotes the text it failed on, which can hold customer data: log its name only.
    log.error({ err: err.name === 'SyntaxError' ? err.name : err.message, route: req.routeOptions.url }, 'request failed');
    deps.alert?.('webhook_error');
    return reply.code(status).type('text/plain').send('error');
  });

  app.get('/health', async (_req, reply) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        pool.query('SELECT 1'),
        new Promise<never>((_res, rej) => { timer = setTimeout(() => rej(new Error('database check timed out')), 3000); }),
      ]);
      return { ok: true };
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'health check failed');
      return reply.code(503).send({ ok: false });
    } finally {
      clearTimeout(timer);
    }
  });

  // ---- Meta ----
  app.get('/webhooks/meta', async (req, reply) => {
    const query = req.query as Record<string, string | undefined>;
    if (query['hub.mode'] === 'subscribe' && tokensMatch(cfg.META_VERIFY_TOKEN, query['hub.verify_token'])) {
      return reply.type('text/plain').send(query['hub.challenge'] ?? '');
    }
    return reply.code(403).send('forbidden');
  });

  app.post('/webhooks/meta', async (req, reply) => {
    const raw = req.body as Buffer | undefined; // undefined: no body and no content type
    if (!raw || !verifyMetaSignature(cfg.META_APP_SECRET, raw, req.headers['x-hub-signature-256'] as string | undefined)) {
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
        void enqueueInbound(deps, {
          messageId: item.messageId, conversationId: item.conversationId, platform: item.ev.platform,
          userId: item.ev.externalUserId, mid: item.ev.mid, text: item.ev.text,
        });
      }
    });
    return reply.code(200).send('ok');
  });

  // ---- Bitrix24 ----
  // Initial installation path (ONAPPINSTALL). Tokens arrive under `auth`.
  app.post('/bitrix/install', async (req, reply) => {
    const body = readBitrixBody(req);
    if (!body) return reply.code(400).send('bad json');
    const a = body.auth;
    if (![a?.access_token, a?.refresh_token, a?.application_token, a?.member_id, a?.domain].every((v) => typeof v === 'string' && v !== '')) {
      return reply.code(400).send('missing auth');
    }
    if (a.domain !== cfg.BITRIX_DOMAIN) {
      log.warn('bitrix install rejected: unexpected portal domain');
      return reply.code(403).send('unexpected domain');
    }
    // Verify the token really belongs to our local app: app.info CODE must equal client_id.
    const f = deps.fetchImpl ?? fetch;
    // URLSearchParams, unlike encodeURIComponent, does not throw on a lone surrogate.
    const info = await f(`https://${a.domain}/rest/app.info.json?${new URLSearchParams({ auth: a.access_token })}`, { signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json() as Promise<{ result?: { CODE?: string } }>).catch(() => ({ result: undefined }));
    if (info?.result?.CODE !== cfg.BITRIX_CLIENT_ID) {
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
    const body = readBitrixBody(req);
    if (!body) return reply.code(400).send('bad json');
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
          const work = handleAgentMessage(deps, m).catch((e) => {
            log.error({ err: (e as Error).message }, 'agent message handling failed');
            deps.alert?.('processing_failed');
          });
          deps.track?.(work);
        }
      });
    } else if (event === 'ONIMCONNECTORDIALOGFINISH') {
      for (const chat of extractFinishedChats(body, cfg.BITRIX_CONNECTOR_ID)) {
        const closed = await q.closeByExternalChat(pool, chat).catch((e) => { log.error({ err: (e as Error).message }, 'closing chat failed'); return false; });
        log.info({ closed }, 'bitrix dialog finished');
      }
    } else {
      log.info({ event }, 'bitrix event ignored');
    }
    return reply.code(200).send('ok');
  });

  return app;
}
