import * as q from '../db/queries.js';
import { enqueueInbound, type QueueDeps } from './pipeline.js';
import { failStuckAgentReplies, type AgentReplyDeps } from './agent-reply.js';

export type RecoveryDeps = QueueDeps & AgentReplyDeps;

/**
 * Messages a stopped process left `received` (run at startup for rows created before it, then every 10 minutes for
 * rows older than 5 minutes):
 * - inbound over 24 hours old: marked `failed` and alerted, not answered;
 * - other inbound: processed on the conversation queue (rows this process already took on are skipped);
 * - agent replies: marked `failed` and the agent is told, never resent.
 */
export async function recover(d: RecoveryDeps, cutoff: q.Cutoff): Promise<{ expired: number; requeued: number; agentFailed: number }> {
  const active = [...(d.inbound?.active ?? [])];
  const expired = await q.expireOldInbound(d.pool, active);
  if (expired) {
    d.log.warn({ count: expired }, 'unprocessed messages older than 24 hours marked failed, not answered');
    d.alert?.('processing_failed');
  }
  const rows = await q.pendingInbound(d.pool, cutoff, [...active, ...(d.inbound?.unrecorded ?? [])]);
  for (const r of rows) {
    void enqueueInbound(d, {
      messageId: r.id, conversationId: r.conversation_id, platform: r.platform, userId: r.external_user_id, mid: r.external_message_id, text: r.text,
    });
  }
  if (rows.length) d.log.info({ count: rows.length }, 'reprocessing unprocessed messages');
  const agentFailed = await failStuckAgentReplies(d, cutoff);
  return { expired, requeued: rows.length, agentFailed };
}
