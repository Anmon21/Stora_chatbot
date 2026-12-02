import type { Pool } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { MetaSender, SendResult } from '../meta/send.js';
import type { BitrixClient } from '../bitrix/client.js';
import type { Platform } from '../meta/webhook.js';
import type { AgentMessage } from '../bitrix/events.js';
import { sendWindow } from '../meta/window.js';
import * as q from '../db/queries.js';
import { T } from './templates.js';
import { chatName, profileName } from './pipeline.js';
import type { Alerter } from './alerts.js';

export type AgentReplyDeps = {
  pool: Pool; log: Logger; sendMeta: MetaSender; bitrix: BitrixClient; now?: () => Date; alert?: Alerter;
  /** Agent rows whose delivery is in progress in this process: recovery leaves them alone. */
  sending?: Set<string>;
};

const BB_TAGS = /\[\/?(?:b|i|u|s|url|br|code|quote|size|color|img|p)(?:=[^\]]*)?\]/gi;
const stripBb = (s: string) => s.replace(BB_TAGS, '').trim();

/**
 * Makes a failed delivery visible to the agent. UNVERIFIED: no documented Bitrix24 method for a service message in an
 * Open Line connector chat was confirmed, so this goes through imconnector.send.messages and appears as a clearly
 * marked "[SYSTEM]" message on the customer side of the chat.
 */
async function notifyAgent(d: AgentReplyDeps, platform: Platform, userId: string, rowId: string, text: string) {
  const chatId = `${platform}:${userId}`;
  try {
    await d.bitrix.sendMessage({ userId: chatId, name: profileName(platform), chatName: chatName(platform, userId), chatId, messageId: `system:${rowId}`, text });
  } catch (e) {
    d.log.error({ err: (e as Error).message }, 'could not notify agent about a failed delivery');
  }
}

/**
 * Agent replies left `received` from before the cutoff (the process stopped while handling them; Bitrix24 already had
 * its 200 and does not resend): marked `failed`, never resent, since the customer may have them already. The agent is
 * told once per row. Returns how many.
 */
export async function failStuckAgentReplies(d: AgentReplyDeps, cutoff: q.Cutoff): Promise<number> {
  const rows = await q.failStuckAgentRows(d.pool, cutoff, [...(d.sending ?? [])]);
  if (!rows.length) return 0;
  d.log.warn({ count: rows.length }, 'agent replies interrupted before delivery was confirmed: marked failed');
  d.alert?.('agent_delivery_failed');
  for (const r of rows) await notifyAgent(d, r.platform, r.external_user_id, r.id, T.AGENT_FAIL_SEND);
  return rows.length;
}

/**
 * Agent reply from Bitrix24 → Meta, with the 24h / 7d / expired window logic (spec 9.3).
 * A redelivered event resends a reply stuck in `received` for over 60 s (unless recovery already marked it failed), so
 * delivery is at-least-once: a crash between the Meta send and the status update sends the reply again.
 */
export async function handleAgentMessage(d: AgentReplyDeps, m: AgentMessage): Promise<void> {
  const i = m.externalChatId.indexOf(':');
  const platform = m.externalChatId.slice(0, i) as Platform;
  const userId = m.externalChatId.slice(i + 1);
  if (i < 0 || (platform !== 'messenger' && platform !== 'instagram')) { d.log.warn('agent message for unknown chat id'); return; }
  const conv = await q.findConversation(d.pool, platform, userId);
  if (!conv) { d.log.warn('agent message for unknown conversation'); return; }
  const text = stripBb(m.text);
  const externalMessageId = `bx:${m.bitrixMessageId}`;
  const rowId = (await q.insertMessage(d.pool, {
    conversationId: conv.id, direction: 'out', sender: 'agent', text, externalMessageId, route: 'forward', status: 'received',
  })) ?? (await q.claimStaleAgentRow(d.pool, externalMessageId));
  if (!rowId) return; // duplicate event
  d.sending?.add(rowId);
  try {
    await deliver(d, m, conv, platform, userId, text, rowId);
  } finally {
    d.sending?.delete(rowId);
  }
}

async function deliver(d: AgentReplyDeps, m: AgentMessage, conv: q.Conversation, platform: Platform, userId: string, text: string, rowId: string) {
  if (conv.state === 'opted_out') {
    // The customer asked for no automated messages; an agent reply would go out on the same channel, so it is held back.
    d.log.warn('agent reply not sent: customer opted out');
    d.alert?.('agent_delivery_failed');
    await q.setMessageStatus(d.pool, rowId, 'failed', { error: 'opted_out' });
    await notifyAgent(d, platform, userId, rowId, T.AGENT_FAIL_OPTED_OUT);
    return;
  }
  const window = sendWindow(conv.last_customer_message_at, (d.now ?? (() => new Date()))());
  if (window === 'expired') {
    d.log.warn('agent reply not sent: customer window expired');
    d.alert?.('agent_delivery_failed');
    await q.setMessageStatus(d.pool, rowId, 'failed', { error: 'window_expired' });
    await notifyAgent(d, platform, userId, rowId, T.AGENT_FAIL_EXPIRED);
    return;
  }
  let sent: SendResult;
  try {
    sent = await d.sendMeta(platform, userId, text, window === 'human_agent' ? { humanAgent: true } : undefined);
  } catch (e) {
    d.log.error({ err: (e as Error).message }, 'delivering agent message failed');
    d.alert?.('agent_delivery_failed');
    await q.setMessageStatus(d.pool, rowId, 'failed', { error: (e as Error).message, window });
    await notifyAgent(d, platform, userId, rowId, T.AGENT_FAIL_SEND);
    return;
  }
  // The customer has the message from here on: a later failure must not report it as undelivered (the agent would resend).
  await q.setMessageStatus(d.pool, rowId, 'sent', { meta_message_id: sent.messageId, window });
  await q.touchAgentMessage(d.pool, conv.id);
  try {
    await d.bitrix.sendDeliveryStatus({ bitrixMessageId: m.bitrixMessageId, bitrixChatId: m.bitrixChatId, externalMessageId: sent.messageId, chatId: m.externalChatId });
  } catch (e) {
    d.log.error({ err: (e as Error).message }, 'sending delivery status to Bitrix24 failed');
    d.alert?.('processing_failed');
  }
}
