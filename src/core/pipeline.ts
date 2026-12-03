import type { Config } from '../config.js';
import type { Pool } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { MetaSender } from '../meta/send.js';
import type { BitrixClient } from '../bitrix/client.js';
import type { Platform } from '../meta/webhook.js';
import type { OrderService, OrderSummary } from '../orders/types.js';
import { OrderServiceDown } from '../orders/resilient.js';
import * as q from '../db/queries.js';
import { detectIdentifiers } from './identifiers.js';
import { buildOrderReply, mergeOrders } from './order-reply.js';
import { T, handoffNotice } from './templates.js';
import { matchesHandoffKeyword } from './keywords.js';
import { isOptIn, isOptOut } from './opt-out.js';
import { isGreeting } from './greeting.js';
import { askAi } from '../llm/answer.js';
import type { LlmClient } from '../llm/client.js';
import type { Alerter } from './alerts.js';

export type PipelineDeps = {
  cfg: Config; pool: Pool; log: Logger; sendMeta: MetaSender; bitrix: BitrixClient;
  orders: OrderService; allow: (key: string) => boolean;
  /** null = AI disabled (no key/model) */ llm: LlmClient | null;
  /** FAQ text; null = no FAQ, so every non-lookup question goes to a human */ faq: string | null;
  now?: () => Date; alert?: Alerter;
};

export type Inbound = {
  messageId: string; conversationId: string; platform: Platform; userId: string; mid: string; text: string | null;
};

/** Bitrix24 user.name allows only letters, spaces, hyphens, apostrophes (max 25 chars): no digits or bullets. */
export const profileName = (p: Platform) => (p === 'instagram' ? 'Instagram хэрэглэгч' : 'Messenger хэрэглэгч');
/** The masked id suffix goes in the chat name, which has no such restriction. */
export const chatName = (p: Platform, userId: string) => `${profileName(p)} ••${userId.slice(-4)}`;

const orderPattern = (cfg: Config) => (cfg.ORDER_NUMBER_REGEX ? new RegExp(cfg.ORDER_NUMBER_REGEX) : undefined);

/** Sends a bot message to the customer and records it. */
async function say(d: PipelineDeps, i: Inbound, text: string, route: 'template' | 'order_lookup' | 'handoff' | 'ai', meta: Record<string, unknown> = {}) {
  const sent = await d.sendMeta(i.platform, i.userId, text);
  await q.insertMessage(d.pool, {
    conversationId: i.conversationId, direction: 'out', sender: 'bot', text,
    externalMessageId: sent.messageId, route, status: 'sent', meta,
  });
}

async function toBitrix(d: PipelineDeps, i: Inbound, messageId: string, text: string) {
  const chatId = `${i.platform}:${i.userId}`;
  const res = await d.bitrix.sendMessage({
    userId: chatId, name: profileName(i.platform), chatName: chatName(i.platform, i.userId), chatId, messageId, text,
  });
  const r = res.DATA.RESULT[0];
  if (!r?.SUCCESS) throw new Error('bitrix send.messages returned SUCCESS=false');
  if (r.session?.CHAT_ID) await q.setBitrixChatId(d.pool, i.conversationId, r.session.CHAT_ID);
}

/**
 * Sends the conversation so far to Bitrix24 first, and only then sets state = human and tells the customer.
 * If Bitrix24 fails the error propagates: the chat stays in `bot` and the customer is not told an agent is coming.
 */
export async function handoff(d: PipelineDeps, i: Inbound, opts: { announce?: boolean } = {}) {
  const history = await q.recentMessages(d.pool, i.conversationId, 30);
  const lines = history.map((m) => `${m.sender === 'customer' ? 'Харилцагч' : m.sender === 'agent' ? 'Ажилтан' : 'Bot'}: ${m.text}`);
  await toBitrix(d, i, `handoff:${i.conversationId}:${Date.now()}`, ['[Bot-той харилцсан түүх]', ...lines].join('\n'));
  await q.setState(d.pool, i.conversationId, 'human', { handoff: true });
  if (opts.announce !== false) await say(d, i, handoffNotice(d.cfg, (d.now ?? (() => new Date()))()), 'handoff').catch((e) => d.log.error({ err: (e as Error).message }, 'handoff notice failed'));
}

async function lookup(d: PipelineDeps, i: Inbound, text: string): Promise<boolean> {
  const ids = detectIdentifiers(text, orderPattern(d.cfg));
  if (ids.length === 0) return false;
  if (ids.length > 1) d.log.warn({ count: ids.length }, 'several identifiers in one message; using the first');
  const id = ids[0]!;
  let orders: OrderSummary[];
  try {
    // An 8-digit value may be a phone or (if the order format allows) an order number: look up both and merge.
    const re = orderPattern(d.cfg);
    const asOrder = id.kind === 'order' || (re !== undefined && re.test(id.value));
    const lists = await Promise.all([
      id.kind === 'phone' ? d.orders.findByPhone(id.value) : Promise.resolve([]),
      asOrder ? d.orders.findByOrderNumber(id.value) : Promise.resolve([]),
    ]);
    orders = mergeOrders(...lists);
  } catch (e) {
    if (!(e instanceof OrderServiceDown)) throw e;
    d.log.error({ err: e.message }, 'order service down');
    d.alert?.('order_service_down');
    await say(d, i, T.ORDER_SERVICE_DOWN, 'template');
    await handoff(d, i, { announce: false });
    return true;
  }
  await say(d, i, buildOrderReply(orders, id.value), 'order_lookup', { kind: id.kind, results: orders.length });
  return true;
}

/** Keyword → lookup → AI → handoff for a message in `bot` state (spec section 6). Returns the route taken. */
async function answer(d: PipelineDeps, i: Inbound, text: string): Promise<'order_lookup' | 'ai' | 'handoff'> {
  const kw = matchesHandoffKeyword(text);
  if (kw) {
    d.log.info({ keyword: kw }, 'handoff keyword matched');
    await handoff(d, i);
    return 'handoff';
  }
  if (await lookup(d, i, text)) return 'order_lookup';
  if (d.llm && d.faq) {
    // History excludes the current message (already stored), which askAi appends itself, and any queued behind it.
    const history = await q.recentMessages(d.pool, i.conversationId, 6, { beforeInbound: i.messageId });
    const out = await askAi(d.llm, d.faq, history, text, orderPattern(d.cfg));
    if (out.kind === 'reply') {
      try {
        await say(d, i, out.reply, 'ai', out.meta);
        return 'ai';
      } catch (e) {
        // The model answered but Meta rejected the send: hand off rather than leave the customer with nothing.
        d.log.error({ err: (e as Error).message }, 'AI reply failed to send; handing off');
        await q.setMessageMeta(d.pool, i.messageId, { ai_handoff: 'send_failed', ...out.meta });
      }
    } else {
      d.log.info({ reason: out.reason }, 'AI handed off');
      await q.setMessageMeta(d.pool, i.messageId, { ai_handoff: out.reason, ...out.meta });
    }
  }
  await handoff(d, i);
  return 'handoff';
}

/** Bot disclosure, once per conversation. A failure is logged and never stops the answer; the next message tries again. */
async function welcome(d: PipelineDeps, i: Inbound): Promise<boolean> {
  try {
    await say(d, i, T.WELCOME, 'template');
    await q.markWelcomed(d.pool, i.conversationId);
    return true;
  } catch (e) {
    d.log.error({ err: (e as Error).message }, 'welcome message failed');
    return false;
  }
}

/** Customer-message pipeline (spec section 6). */
export async function processInbound(d: PipelineDeps, i: Inbound): Promise<void> {
  try {
    if (i.text === null) {
      // After an opt-out even this automated notice stays unsent (a sticker or like is a common reply to the confirmation).
      const conv = await q.getConversation(d.pool, i.conversationId);
      if (conv.state === 'opted_out') await q.setMessageRoute(d.pool, i.messageId, 'template');
      else await say(d, i, T.NON_TEXT, 'template');
    } else if (!d.allow(`${i.platform}:${i.userId}`)) {
      d.log.warn({ platform: i.platform }, 'rate limit exceeded; message ignored');
    } else {
      const conv = await q.getConversation(d.pool, i.conversationId);
      if (conv.state !== 'opted_out' && isOptOut(i.text)) {
        // Stops automated replies in any state; nothing goes to Bitrix24, not even from a `human` chat.
        await q.setState(d.pool, i.conversationId, 'opted_out');
        await q.setMessageRoute(d.pool, i.messageId, 'template');
        await say(d, i, T.OPT_OUT_CONFIRM, 'template');
      } else if (conv.state === 'opted_out') {
        if (isOptIn(i.text)) {
          await q.setState(d.pool, i.conversationId, 'bot');
          await q.setMessageRoute(d.pool, i.messageId, 'template');
          await say(d, i, T.OPT_IN_CONFIRM, 'template');
        } else if (matchesHandoffKeyword(i.text)) {
          await handoff(d, i);
          await q.setMessageRoute(d.pool, i.messageId, 'handoff');
        } else {
          await q.setMessageRoute(d.pool, i.messageId, 'template'); // silence: no reply, not forwarded
        }
      } else if (conv.state === 'human') {
        await q.setMessageRoute(d.pool, i.messageId, 'forward');
        await toBitrix(d, i, i.mid, i.text);
      } else {
        if (conv.state === 'closed') await q.setState(d.pool, i.conversationId, 'bot');
        const welcomedNow = !conv.welcomed_at && await welcome(d, i);
        if (welcomedNow && isGreeting(i.text)) {
          await q.setMessageRoute(d.pool, i.messageId, 'template'); // the welcome was the greeting
        } else {
          const route = await answer(d, i, i.text);
          await q.setMessageRoute(d.pool, i.messageId, route);
        }
      }
    }
    await q.setMessageStatus(d.pool, i.messageId, 'processed');
  } catch (e) {
    d.log.error({ err: (e as Error).message, platform: i.platform }, 'processing failed');
    d.alert?.('processing_failed'); // before the status write, which fails too when the database is down
    await q.setMessageStatus(d.pool, i.messageId, 'failed', { error: (e as Error).message });
  }
}

/** Inbound rows this process has taken on, so recovery never takes them again. */
export type InboundTracker = {
  /** queued or being processed */ active: Set<string>;
  /** processed, but the final status write failed: the customer may have been answered, so never again in this process */
  unrecorded: Set<string>;
};

export type QueueDeps = PipelineDeps & {
  run: <T>(key: string, task: () => Promise<T>) => Promise<T>; // per-conversation serial queue
  inbound?: InboundTracker;
};

/**
 * Processes an inbound message on its conversation's queue (webhook and recovery alike). Inside the queue the row is
 * checked again, so a message queued twice is answered once. Never rejects.
 */
export function enqueueInbound(d: QueueDeps, i: Inbound): Promise<void> {
  d.inbound?.active.add(i.messageId);
  return d.run(i.conversationId, async () => {
    try {
      let waiting: boolean;
      try {
        waiting = await q.isInboundReceived(d.pool, i.messageId);
      } catch (e) {
        // Not attempted: the next sweep takes it again.
        d.log.error({ err: (e as Error).message }, 'checking a queued message failed');
        d.alert?.('processing_failed');
        return;
      }
      if (!waiting) return;
      try {
        await processInbound(d, i);
      } catch (e) {
        // processInbound throws only when it could not record the outcome (it has logged and alerted already).
        d.inbound?.unrecorded.add(i.messageId);
        d.log.error({ err: (e as Error).message }, 'message status not recorded; it will not be retried by this process');
      }
    } finally {
      d.inbound?.active.delete(i.messageId);
    }
  });
}
