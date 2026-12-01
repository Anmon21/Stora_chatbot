import type { Pool } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { MetaSender } from '../meta/send.js';
import type { BitrixClient } from '../bitrix/client.js';
import type { Platform } from '../meta/webhook.js';
import type { AgentMessage } from '../bitrix/events.js';
import { sendWindow } from '../meta/window.js';
import * as q from '../db/queries.js';
import { T } from './templates.js';
import { chatName, profileName } from './pipeline.js';

export type AgentReplyDeps = { pool: Pool; log: Logger; sendMeta: MetaSender; bitrix: BitrixClient; now?: () => Date };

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
 * Agent reply from Bitrix24 → Meta, with the 24h / 7d / expired window logic (spec 9.3).
 * A redelivered event resends a reply stuck in `received`, so delivery is at-least-once: a crash between the Meta send
 * and the status update sends the reply again.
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

  const window = sendWindow(conv.last_customer_message_at, (d.now ?? (() => new Date()))());
  if (window === 'expired') {
    d.log.warn('agent reply not sent: customer window expired');
    await q.setMessageStatus(d.pool, rowId, 'failed', { error: 'window_expired' });
    await notifyAgent(d, platform, userId, rowId, T.AGENT_FAIL_EXPIRED);
    return;
  }
  try {
    const sent = await d.sendMeta(platform, userId, text, window === 'human_agent' ? { humanAgent: true } : undefined);
    await q.setMessageStatus(d.pool, rowId, 'sent', { meta_message_id: sent.messageId, window });
    await q.touchAgentMessage(d.pool, conv.id);
    await d.bitrix.sendDeliveryStatus({ bitrixMessageId: m.bitrixMessageId, bitrixChatId: m.bitrixChatId, externalMessageId: sent.messageId, chatId: m.externalChatId });
  } catch (e) {
    d.log.error({ err: (e as Error).message }, 'delivering agent message failed');
    await q.setMessageStatus(d.pool, rowId, 'failed', { error: (e as Error).message, window });
    await notifyAgent(d, platform, userId, rowId, T.AGENT_FAIL_SEND);
  }
}
