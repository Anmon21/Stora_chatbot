import type { Pool } from './index.js';
import type { Platform } from '../meta/webhook.js';

export type Conversation = {
  id: string; platform: Platform; external_user_id: string; state: 'bot' | 'human' | 'closed';
  bitrix_chat_id: string | null; last_customer_message_at: Date | null;
};

export async function upsertConversation(pool: Pool, platform: Platform, externalUserId: string, customerAt?: Date): Promise<Conversation> {
  const r = await pool.query<Conversation>(
    `INSERT INTO conversations (platform, external_user_id, last_customer_message_at)
     VALUES ($1,$2,$3)
     ON CONFLICT (platform, external_user_id)
     DO UPDATE SET last_customer_message_at = COALESCE($3, conversations.last_customer_message_at), updated_at = now()
     RETURNING *`,
    [platform, externalUserId, customerAt ?? null],
  );
  return r.rows[0]!;
}

export async function findConversation(pool: Pool, platform: Platform, externalUserId: string): Promise<Conversation | null> {
  const r = await pool.query<Conversation>('SELECT * FROM conversations WHERE platform=$1 AND external_user_id=$2', [platform, externalUserId]);
  return r.rows[0] ?? null;
}

/** Inserts a message; returns its id, or null when external_message_id already exists (duplicate). */
export async function insertMessage(pool: Pool, m: {
  conversationId: string; direction: 'in' | 'out'; sender: 'customer' | 'bot' | 'agent' | 'system';
  text: string | null; externalMessageId?: string | null; route?: string | null;
  status?: 'received' | 'processed' | 'sent' | 'failed'; meta?: Record<string, unknown>;
}): Promise<string | null> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO messages (conversation_id, direction, sender, text, external_message_id, route, status, meta_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (external_message_id) DO NOTHING
     RETURNING id`,
    [m.conversationId, m.direction, m.sender, m.text, m.externalMessageId ?? null, m.route ?? null, m.status ?? 'received', m.meta ?? {}],
  );
  return r.rows[0]?.id ?? null;
}

export async function setMessageStatus(pool: Pool, id: string, status: 'processed' | 'sent' | 'failed', meta?: Record<string, unknown>) {
  await pool.query(`UPDATE messages SET status=$2, meta_json = meta_json || $3::jsonb WHERE id=$1`, [id, status, meta ?? {}]);
}

export async function setBitrixChatId(pool: Pool, conversationId: string, chatId: string) {
  await pool.query('UPDATE conversations SET bitrix_chat_id=$2, updated_at=now() WHERE id=$1', [conversationId, chatId]);
}

export async function touchAgentMessage(pool: Pool, conversationId: string) {
  await pool.query('UPDATE conversations SET last_agent_message_at=now(), updated_at=now() WHERE id=$1', [conversationId]);
}
