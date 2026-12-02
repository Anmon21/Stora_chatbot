import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { createLogger } from '../src/logger.js';
import { handleAgentMessage, type AgentReplyDeps } from '../src/core/agent-reply.js';
import type { AlertKind } from '../src/core/alerts.js';
import { T } from '../src/core/templates.js';
import * as q from '../src/db/queries.js';

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const NOW = new Date('2026-12-10T12:00:00Z');
const H = 3600_000;

d('agent replies (mock Meta and Bitrix24)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const sends: Array<{ text: string; humanAgent?: boolean }> = [];
  const notices: string[] = [];
  const delivered: number[] = [];
  const alerts: AlertKind[] = [];
  let failSend = false;
  let failStatus = false;
  let n = 0;
  const deps = (): AgentReplyDeps => ({
    pool, log: createLogger('silent'), now: () => NOW, alert: (k) => { alerts.push(k); },
    sendMeta: (async (_p: string, _u: string, text: string, opts?: { humanAgent?: boolean }) => {
      if (failSend) throw new Error('meta said no');
      sends.push({ text, humanAgent: opts?.humanAgent }); return { messageId: `out${++n}` };
    }) as any,
    bitrix: {
      sendMessage: async (p: any) => { notices.push(p.text); return { SUCCESS: true, DATA: { RESULT: [{ SUCCESS: true }] } }; },
      sendDeliveryStatus: async (p: any) => { if (failStatus) throw new Error('status call refused'); delivered.push(p.bitrixMessageId); },
    } as any,
  });
  const agentMsg = (id: number, text = 'Сайн байна уу') => ({ bitrixMessageId: id, bitrixChatId: 5, externalChatId: 'messenger:U1', text });
  async function conversationWithCustomerAt(msAgo: number | null) {
    const c = await q.upsertConversation(pool, 'messenger', 'U1', msAgo === null ? undefined : new Date(NOW.getTime() - msAgo));
    if (msAgo === null) await pool.query('UPDATE conversations SET last_customer_message_at = NULL WHERE id=$1', [c.id]);
    return c;
  }
  const rowStatus = async (ext: string) => (await pool.query(`SELECT status, meta_json FROM messages WHERE external_message_id=$1`, [ext])).rows[0];

  beforeAll(async () => { await migrate(pool); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => { await pool.query('TRUNCATE messages, conversations RESTART IDENTITY CASCADE'); sends.length = 0; notices.length = 0; delivered.length = 0; alerts.length = 0; failSend = false; failStatus = false; });

  it('within 24h: plain send, marked delivered', async () => {
    await conversationWithCustomerAt(1 * H);
    await handleAgentMessage(deps(), agentMsg(1));
    expect(sends).toEqual([{ text: 'Сайн байна уу', humanAgent: undefined }]);
    expect(delivered).toEqual([1]);
    expect((await rowStatus('bx:1')).status).toBe('sent');
    expect(alerts).toEqual([]);
  });
  it('between 24h and 7d: sent with the HUMAN_AGENT tag', async () => {
    await conversationWithCustomerAt(30 * H);
    await handleAgentMessage(deps(), agentMsg(2));
    expect(sends[0]!.humanAgent).toBe(true);
    expect(delivered).toEqual([2]);
  });
  it('after 7d: not sent, row failed, agent sees a [SYSTEM] notice, no delivery status', async () => {
    await conversationWithCustomerAt(8 * 24 * H);
    await handleAgentMessage(deps(), agentMsg(3));
    expect(sends).toHaveLength(0);
    expect(delivered).toHaveLength(0);
    expect((await rowStatus('bx:3')).status).toBe('failed');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^\[SYSTEM\]/);
    expect(alerts).toEqual(['agent_delivery_failed']);
  });
  it('no recorded customer message: treated as expired, never sent untagged', async () => {
    await conversationWithCustomerAt(null);
    await handleAgentMessage(deps(), agentMsg(4));
    expect(sends).toHaveLength(0);
    expect((await rowStatus('bx:4')).status).toBe('failed');
  });
  it('Meta error: row failed with the error, agent sees a [SYSTEM] notice', async () => {
    await conversationWithCustomerAt(30 * H);
    failSend = true;
    await handleAgentMessage(deps(), agentMsg(5));
    const r = await rowStatus('bx:5');
    expect(r.status).toBe('failed');
    expect(r.meta_json.error).toContain('meta said no');
    expect(notices[0]).toMatch(/^\[SYSTEM\]/);
    expect(delivered).toHaveLength(0);
    expect(alerts).toEqual(['agent_delivery_failed']);
  });
  it('Meta delivered but the delivery-status call fails: row stays sent, no notice, processing_failed', async () => {
    const c = await conversationWithCustomerAt(1 * H);
    failStatus = true;
    const dd = deps();
    const logged = vi.spyOn(dd.log, 'error');
    await handleAgentMessage(dd, agentMsg(13));
    expect(sends).toHaveLength(1);
    const r = await rowStatus('bx:13');
    expect(r.status).toBe('sent');
    expect(r.meta_json.error).toBeUndefined();
    expect(notices).toEqual([]);
    expect(alerts).toEqual(['processing_failed']);
    expect(logged).toHaveBeenCalledWith({ err: 'status call refused' }, expect.any(String));
    expect((await q.getConversation(pool, c.id)).state).toBe('human');
  });
  it('an agent reply reopens a chat the idle sweep already closed', async () => {
    const c = await conversationWithCustomerAt(1 * H);
    await q.setState(pool, c.id, 'closed');
    await handleAgentMessage(deps(), agentMsg(7));
    expect((await q.getConversation(pool, c.id)).state).toBe('human');
  });
  it('a failed delivery does not change the chat state', async () => {
    const c = await conversationWithCustomerAt(1 * H);
    await q.setState(pool, c.id, 'closed');
    failSend = true;
    await handleAgentMessage(deps(), agentMsg(8));
    expect((await q.getConversation(pool, c.id)).state).toBe('closed');
  });
  it('a duplicate event is ignored', async () => {
    await conversationWithCustomerAt(1 * H);
    await handleAgentMessage(deps(), agentMsg(6));
    await handleAgentMessage(deps(), agentMsg(6));
    expect(sends).toHaveLength(1);
  });

  /** A row left in `received`, as when the process dies between storing the reply and recording the send. */
  async function stuckAgentRow(id: number, ageSeconds: number) {
    const c = await conversationWithCustomerAt(1 * H);
    await q.insertMessage(pool, { conversationId: c.id, direction: 'out', sender: 'agent', text: 'Сайн байна уу', externalMessageId: `bx:${id}`, route: 'forward', status: 'received' });
    await pool.query(`UPDATE messages SET created_at = now() - ($2 * interval '1 second') WHERE external_message_id=$1`, [`bx:${id}`, ageSeconds]);
  }
  it('a reply stuck in received for over 60 s is delivered on redelivery', async () => {
    await stuckAgentRow(9, 120);
    await handleAgentMessage(deps(), agentMsg(9));
    expect(sends).toHaveLength(1);
    expect(delivered).toEqual([9]);
    expect((await rowStatus('bx:9')).status).toBe('sent');
  });
  it('a fresh received row is still a duplicate', async () => {
    await stuckAgentRow(10, 0);
    await handleAgentMessage(deps(), agentMsg(10));
    expect(sends).toHaveLength(0);
    expect((await rowStatus('bx:10')).status).toBe('received');
  });
  it('two simultaneous redeliveries send once', async () => {
    await stuckAgentRow(11, 120);
    await Promise.all([handleAgentMessage(deps(), agentMsg(11)), handleAgentMessage(deps(), agentMsg(11))]);
    expect(sends).toHaveLength(1);
    expect((await rowStatus('bx:11')).status).toBe('sent');
  });
  it.each(['sent', 'failed'] as const)('an old %s row is not resent on redelivery', async (status) => {
    await stuckAgentRow(12, 120);
    await pool.query(`UPDATE messages SET status=$1 WHERE external_message_id='bx:12'`, [status]);
    await handleAgentMessage(deps(), agentMsg(12));
    expect(sends).toHaveLength(0);
  });

  it('opted-out chat: nothing is sent to Meta, the row fails, the agent is told, the state stays opted_out', async () => {
    const c = await conversationWithCustomerAt(1 * H);
    await q.setState(pool, c.id, 'opted_out');
    await handleAgentMessage(deps(), agentMsg(90));
    expect(sends).toEqual([]);
    expect(delivered).toEqual([]);
    expect(await rowStatus('bx:90')).toMatchObject({ status: 'failed', meta_json: { error: 'opted_out' } });
    expect(notices).toEqual([T.AGENT_FAIL_OPTED_OUT]);
    expect(alerts).toEqual(['agent_delivery_failed']);
    const after = (await pool.query('SELECT state, last_agent_message_at FROM conversations WHERE id=$1', [c.id])).rows[0];
    expect(after).toEqual({ state: 'opted_out', last_agent_message_at: null });
  });
});
