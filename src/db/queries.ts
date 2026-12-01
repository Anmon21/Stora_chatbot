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

/**
 * Takes over an agent reply left in `received` for over `olderThanSeconds`; returns its id, else null. The single UPDATE
 * restarts the row's age, so of several simultaneous redeliveries only one gets it.
 */
export async function claimStaleAgentRow(pool: Pool, externalMessageId: string, olderThanSeconds = 60): Promise<string | null> {
  const r = await pool.query<{ id: string }>(
    `UPDATE messages SET created_at=now()
      WHERE external_message_id=$1 AND sender='agent' AND status='received' AND created_at < now() - ($2 * interval '1 second')
      RETURNING id`,
    [externalMessageId, olderThanSeconds],
  );
  return r.rows[0]?.id ?? null;
}

export async function setMessageStatus(pool: Pool, id: string, status: 'processed' | 'sent' | 'failed', meta?: Record<string, unknown>) {
  await pool.query(`UPDATE messages SET status=$2, meta_json = meta_json || $3::jsonb WHERE id=$1`, [id, status, meta ?? {}]);
}

export async function setBitrixChatId(pool: Pool, conversationId: string, chatId: string) {
  await pool.query('UPDATE conversations SET bitrix_chat_id=$2, updated_at=now() WHERE id=$1', [conversationId, chatId]);
}

/** Records a delivered agent reply. An agent who is answering means the chat is `human`, even if the idle sweep closed it first. */
export async function touchAgentMessage(pool: Pool, conversationId: string) {
  await pool.query("UPDATE conversations SET last_agent_message_at=now(), state='human', updated_at=now() WHERE id=$1", [conversationId]);
}

export async function getConversation(pool: Pool, id: string): Promise<Conversation> {
  const r = await pool.query<Conversation>('SELECT * FROM conversations WHERE id=$1', [id]);
  return r.rows[0]!;
}

export async function setState(pool: Pool, id: string, state: Conversation['state'], opts: { handoff?: boolean } = {}) {
  await pool.query(
    `UPDATE conversations SET state=$2, handoff_at = CASE WHEN $3 THEN now() ELSE handoff_at END, updated_at=now() WHERE id=$1`,
    [id, state, !!opts.handoff],
  );
}

export type HistoryRow = { direction: 'in' | 'out'; sender: 'customer' | 'bot' | 'agent' | 'system'; text: string | null };

/**
 * Last `limit` text messages of a conversation, oldest first. `beforeInbound` leaves out inbound rows with that id or a
 * later one (the message being processed and those still queued behind it); outbound rows are kept whatever their id,
 * since the reply to an earlier message of a batch is stored after the later messages.
 */
export async function recentMessages(pool: Pool, conversationId: string, limit: number, opts: { beforeInbound?: string } = {}): Promise<HistoryRow[]> {
  const r = await pool.query<HistoryRow>(
    `SELECT direction, sender, text FROM (
       SELECT id, direction, sender, text FROM messages
        WHERE conversation_id=$1 AND text IS NOT NULL AND ($3::bigint IS NULL OR direction <> 'in' OR id < $3::bigint)
        ORDER BY id DESC LIMIT $2
     ) t ORDER BY id`,
    [conversationId, limit, opts.beforeInbound ?? null],
  );
  return r.rows;
}

export type PendingMessage = {
  id: string; conversation_id: string; platform: Platform; external_user_id: string; external_message_id: string; text: string | null;
};

/** Inbound messages still `received` after `olderThanSeconds` (crash recovery on startup). */
export async function pendingInbound(pool: Pool, olderThanSeconds = 60): Promise<PendingMessage[]> {
  const r = await pool.query<PendingMessage>(
    `SELECT m.id, m.conversation_id, c.platform, c.external_user_id, m.external_message_id, m.text
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.status='received' AND m.direction='in' AND m.created_at < now() - ($1 || ' seconds')::interval
      ORDER BY m.id`,
    [String(olderThanSeconds)],
  );
  return r.rows;
}

export async function setMessageRoute(pool: Pool, id: string, route: string) {
  await pool.query('UPDATE messages SET route=$2 WHERE id=$1', [id, route]);
}

export async function setMessageMeta(pool: Pool, id: string, meta: Record<string, unknown>) {
  await pool.query(`UPDATE messages SET meta_json = meta_json || $2::jsonb WHERE id=$1`, [id, meta]);
}

/** Return-to-bot sweep: closes `human` chats with no customer/agent/handoff activity for `idleHours`. Returns how many. */
export async function closeIdleHumanConversations(pool: Pool, idleHours: number): Promise<number> {
  const r = await pool.query(
    `UPDATE conversations SET state='closed', updated_at=now()
      WHERE state='human'
        AND COALESCE(GREATEST(last_customer_message_at, last_agent_message_at, handoff_at), updated_at) < now() - ($1 * interval '1 hour')`,
    [idleHours],
  );
  return r.rowCount ?? 0;
}

/**
 * Retention: sets the text of messages older than `days` to NULL; the rows and their metadata stay. Returns how many.
 * Inbound rows still `received` are skipped: startup recovery needs their text to process them.
 */
export async function deleteOldMessageText(pool: Pool, days: number): Promise<number> {
  const r = await pool.query(
    `UPDATE messages SET text=NULL
      WHERE text IS NOT NULL AND NOT (status='received' AND direction='in') AND created_at < now() - ($1 * interval '1 day')`,
    [days],
  );
  return r.rowCount ?? 0;
}

/** Closes a `human` chat by its external key `{platform}:{userId}` (Bitrix24 dialog-finish). True when one was closed. */
export async function closeByExternalChat(pool: Pool, externalChatId: string): Promise<boolean> {
  const i = externalChatId.indexOf(':');
  if (i < 0) return false;
  const r = await pool.query(
    `UPDATE conversations SET state='closed', updated_at=now() WHERE platform=$1 AND external_user_id=$2 AND state='human'`,
    [externalChatId.slice(0, i), externalChatId.slice(i + 1)],
  );
  return (r.rowCount ?? 0) > 0;
}
