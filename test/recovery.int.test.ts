import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { enqueueInbound, type Inbound } from '../src/core/pipeline.js';
import { recover, type RecoveryDeps } from '../src/core/recovery.js';
import { handleAgentMessage } from '../src/core/agent-reply.js';
import { createKeyedQueue, type KeyedQueue } from '../src/core/keyed-queue.js';
import { MockOrderService } from '../src/orders/mock.js';
import { T } from '../src/core/templates.js';
import type { AlertKind } from '../src/core/alerts.js';
import * as q from '../src/db/queries.js';

// Runs only with a throwaway database: TEST_DATABASE_URL=postgres://... npm test
const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const SWEEP = { olderThanSeconds: 300 } as const;
type TestDeps = RecoveryDeps & { run: KeyedQueue };

d('recovery of messages left `received` (mock Meta and Bitrix24)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const sent: string[] = [];
  const notices: Array<{ chatId: string; text: string; messageId: string }> = [];
  const alerts: AlertKind[] = [];
  let n = 0;
  let failStatusWrites = false;

  /** Fails the final status writes, as when the database goes away just after the customer was answered. */
  const flakyPool = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (text: unknown, ...rest: unknown[]) => {
          if (failStatusWrites && typeof text === 'string' && text.startsWith('UPDATE messages SET status=$2')) return Promise.reject(new Error('database down'));
          return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const cfg = loadConfig({
    PUBLIC_BASE_URL: 'https://bot.example.com', DATABASE_URL: url!, META_APP_SECRET: 's', META_VERIFY_TOKEN: 'v', META_GRAPH_VERSION: 'v27.0',
    BITRIX_CLIENT_ID: 'local.1', BITRIX_CLIENT_SECRET: 's', BITRIX_DOMAIN: 'x.bitrix24.com', BITRIX_LINE_ID: '5',
  });
  const mk = (): TestDeps => {
    const run = createKeyedQueue();
    return {
      cfg, pool: flakyPool as pg.Pool, log: createLogger('silent'),
      sendMeta: (async (_p: string, _u: string, text: string) => { sent.push(text); return { messageId: `out${++n}` }; }) as any,
      bitrix: {
        sendMessage: async (p: any) => { notices.push({ chatId: p.chatId, text: p.text, messageId: p.messageId }); return { SUCCESS: true, DATA: { RESULT: [{ SUCCESS: true }] } }; },
        sendDeliveryStatus: async () => {},
      } as any,
      orders: new MockOrderService(), allow: () => true, llm: null, faq: null,
      now: () => new Date('2026-12-07T02:00:00Z'), alert: (k) => { alerts.push(k); },
      run, inbound: { active: new Set(), unrecorded: new Set() }, sending: new Set(),
    };
  };
  let deps: TestDeps;

  /** An inbound row that was stored but never processed, `ageSeconds` old. Text is a phone number, so it gets an order reply. */
  async function stuckInbound(ageSeconds: number, user = 'U1', welcomed = true): Promise<Inbound> {
    const conv = await q.upsertConversation(pool, 'messenger', user, new Date());
    if (welcomed) await q.markWelcomed(pool, conv.id); // the welcome is covered by its own test below
    const mid = `mid${++n}`;
    const id = (await q.insertMessage(pool, { conversationId: conv.id, direction: 'in', sender: 'customer', text: '99112233', externalMessageId: mid }))!;
    await pool.query(`UPDATE messages SET created_at = now() - ($2 * interval '1 second') WHERE id=$1`, [id, ageSeconds]);
    return { messageId: id, conversationId: conv.id, platform: 'messenger', userId: user, mid, text: '99112233' };
  }
  async function stuckAgent(ageSeconds: number, bitrixId: number, user = 'U1') {
    const conv = await q.upsertConversation(pool, 'messenger', user, new Date());
    const id = (await q.insertMessage(pool, { conversationId: conv.id, direction: 'out', sender: 'agent', text: 'Сайн байна уу', externalMessageId: `bx:${bitrixId}`, route: 'forward', status: 'received' }))!;
    await pool.query(`UPDATE messages SET created_at = now() - ($2 * interval '1 second') WHERE id=$1`, [id, ageSeconds]);
    return id;
  }
  const row = async (id: string) => (await pool.query('SELECT status, meta_json, text FROM messages WHERE id=$1', [id])).rows[0];
  const dbNow = async () => (await pool.query<{ now: Date }>('SELECT now() AS now')).rows[0]!.now;
  /** A task that holds a conversation's queue until released. */
  function block(run: RecoveryDeps['run'], key: string) {
    let release: (() => void) | undefined;
    let released = false;
    void run(key, () => new Promise<void>((r) => { release = r; if (released) r(); }));
    return () => { released = true; release?.(); };
  }

  beforeAll(async () => { await migrate(pool); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations RESTART IDENTITY CASCADE');
    sent.length = 0; notices.length = 0; alerts.length = 0; failStatusWrites = false; deps = mk();
  });

  describe('inbound', () => {
    it('at startup, answers every row created before the cutoff, however fresh, and none created after it', async () => {
      const killed = await stuckInbound(1, 'U1');
      const older = await stuckInbound(3600, 'U2');
      const cutoff = await dbNow();
      const after = await stuckInbound(0, 'U3');
      const r = await recover(deps, { createdBefore: cutoff });
      await deps.run.idle();
      expect(r.requeued).toBe(2);
      expect(sent).toHaveLength(2);
      expect((await row(killed.messageId)).status).toBe('processed');
      expect((await row(older.messageId)).status).toBe('processed');
      expect((await row(after.messageId)).status).toBe('received');
    });
    it('the sweep answers rows older than 5 minutes only', async () => {
      const old = await stuckInbound(6 * 60, 'U1');
      const fresh = await stuckInbound(60, 'U2');
      await recover(deps, SWEEP);
      await deps.run.idle();
      expect(sent).toHaveLength(1);
      expect((await row(old.messageId)).status).toBe('processed');
      expect((await row(fresh.messageId)).status).toBe('received');
    });
    it('rows older than 24 hours are not answered: marked failed with a reason and alerted, so retention purges them', async () => {
      const stale = await stuckInbound(25 * 3600);
      const r = await recover(deps, { createdBefore: await dbNow() });
      await deps.run.idle();
      expect(r.expired).toBe(1);
      expect(sent).toHaveLength(0);
      const st = await row(stale.messageId);
      expect(st.status).toBe('failed');
      expect(st.meta_json.error).toMatch(/24 hours/);
      expect(alerts).toEqual(['processing_failed']);
      expect(await q.deleteOldMessageText(pool, 1)).toBe(1);
      expect((await row(stale.messageId)).text).toBeNull();
    });
    it('no alert when nothing expired', async () => {
      await recover(deps, SWEEP);
      expect(alerts).toEqual([]);
    });
    it('a row still queued from the webhook is answered once, even when the sweep runs meanwhile', async () => {
      const i = await stuckInbound(10 * 60);
      const release = block(deps.run, i.conversationId);
      void enqueueInbound(deps, i);
      const r = await recover(deps, SWEEP);
      expect(r.requeued).toBe(0);
      release();
      await deps.run.idle();
      expect(sent).toHaveLength(1);
    });
    it('a row queued twice is answered once: the state is checked again inside the queue', async () => {
      const i = await stuckInbound(10 * 60);
      const noTracking = { ...deps, inbound: undefined };
      const release = block(deps.run, i.conversationId);
      void enqueueInbound(noTracking, i);
      void enqueueInbound(noTracking, i);
      release();
      await deps.run.idle();
      expect(sent).toHaveLength(1);
      expect((await row(i.messageId)).status).toBe('processed');
    });
    it('two sweeps while the row waits in the queue answer it once', async () => {
      const i = await stuckInbound(10 * 60);
      const release = block(deps.run, i.conversationId);
      await recover(deps, SWEEP);
      await recover(deps, SWEEP);
      release();
      await deps.run.idle();
      expect(sent).toHaveLength(1);
    });
    it('a row answered but whose status write failed is not answered again by later sweeps', async () => {
      const i = await stuckInbound(10 * 60);
      failStatusWrites = true;
      await recover(deps, SWEEP);
      await deps.run.idle();
      expect(sent).toHaveLength(1);
      expect((await row(i.messageId)).status).toBe('received');
      failStatusWrites = false;
      await recover(deps, SWEEP);
      await recover(deps, SWEEP);
      await deps.run.idle();
      expect(sent).toHaveLength(1);
    });
    it('the same happens after a failed status write on the webhook path', async () => {
      const i = await stuckInbound(0);
      failStatusWrites = true;
      await enqueueInbound(deps, i);
      failStatusWrites = false;
      await pool.query(`UPDATE messages SET created_at = now() - interval '10 minutes' WHERE id=$1`, [i.messageId]);
      await recover(deps, SWEEP);
      await deps.run.idle();
      expect(sent).toHaveLength(1);
    });
    it('such a row is still marked failed once it is 24 hours old', async () => {
      const i = await stuckInbound(10 * 60);
      failStatusWrites = true;
      await recover(deps, SWEEP);
      await deps.run.idle();
      failStatusWrites = false;
      await pool.query(`UPDATE messages SET created_at = now() - interval '25 hours' WHERE id=$1`, [i.messageId]);
      await recover(deps, SWEEP);
      expect((await row(i.messageId)).status).toBe('failed');
    });
    it('a row being processed is not expired under it', async () => {
      const i = await stuckInbound(25 * 3600);
      deps.inbound!.active.add(i.messageId);
      const r = await recover(deps, SWEEP);
      expect(r.expired).toBe(0);
      expect((await row(i.messageId)).status).toBe('received');
    });
    it('a failed re-check leaves the row for the next sweep', async () => {
      const i = await stuckInbound(10 * 60);
      const broken = { ...deps, pool: { query: async () => { throw new Error('database down'); } } as any };
      await enqueueInbound(broken, i);
      expect(deps.inbound!.unrecorded.size).toBe(0);
      await recover(deps, SWEEP);
      await deps.run.idle();
      expect(sent).toHaveLength(1);
    });
  });

  describe('agent replies', () => {
    it('at startup, a row left `received` is marked failed, the agent is told once, and nothing is resent', async () => {
      const id = await stuckAgent(1, 21);
      const r = await recover(deps, { createdBefore: await dbNow() });
      expect(r.agentFailed).toBe(1);
      const st = await row(id);
      expect(st.status).toBe('failed');
      expect(st.meta_json.error).toBeTruthy();
      expect(sent).toEqual([]);
      expect(notices).toEqual([{ chatId: 'messenger:U1', text: T.AGENT_FAIL_SEND, messageId: `system:${id}` }]);
      expect(alerts).toEqual(['agent_delivery_failed']);
      await recover(deps, { createdBefore: await dbNow() });
      await recover(deps, SWEEP);
      expect(notices).toHaveLength(1);
    });
    it('the sweep takes rows older than 5 minutes only', async () => {
      const old = await stuckAgent(6 * 60, 22);
      const fresh = await stuckAgent(60, 23);
      await recover(deps, SWEEP);
      expect((await row(old)).status).toBe('failed');
      expect((await row(fresh)).status).toBe('received');
      expect(notices).toHaveLength(1);
    });
    it('a row created after the startup cutoff is left alone', async () => {
      const cutoff = await dbNow();
      const id = await stuckAgent(0, 24);
      await recover(deps, { createdBefore: cutoff });
      expect((await row(id)).status).toBe('received');
      expect(notices).toEqual([]);
    });
    it('a row whose send is in progress in this process is not marked', async () => {
      const id = await stuckAgent(10 * 60, 25);
      deps.sending!.add(id);
      await recover(deps, SWEEP);
      expect((await row(id)).status).toBe('received');
      expect(notices).toEqual([]);
    });
    it('handleAgentMessage registers its row as sending while it delivers', async () => {
      await q.upsertConversation(pool, 'messenger', 'U1', new Date());
      let seen: string[] = [];
      const slow = { ...deps, sendMeta: (async () => { seen = [...deps.sending!]; return { messageId: 'm' }; }) as any };
      await handleAgentMessage(slow, { bitrixMessageId: 26, bitrixChatId: 5, externalChatId: 'messenger:U1', text: 'hi' });
      expect(seen).toHaveLength(1);
      expect(deps.sending!.size).toBe(0);
    });
    it('simultaneous recoveries notify once', async () => {
      await stuckAgent(10 * 60, 27);
      await Promise.all([recover(deps, SWEEP), recover(mk(), SWEEP)]);
      expect(notices).toHaveLength(1);
    });
    it('a later redelivery of a row marked failed is not resent', async () => {
      await stuckAgent(10 * 60, 28);
      await recover(deps, SWEEP);
      await handleAgentMessage(deps, { bitrixMessageId: 28, bitrixChatId: 5, externalChatId: 'messenger:U1', text: 'Сайн байна уу' });
      expect(sent).toEqual([]);
    });
    it('bot, system and inbound rows are not touched', async () => {
      const conv = await q.upsertConversation(pool, 'messenger', 'U1', new Date());
      const bot = (await q.insertMessage(pool, { conversationId: conv.id, direction: 'out', sender: 'bot', text: 'x', externalMessageId: 'b1', status: 'received' }))!;
      await pool.query(`UPDATE messages SET created_at = now() - interval '10 minutes'`);
      await recover(deps, SWEEP);
      expect((await row(bot)).status).toBe('received');
      expect(notices).toEqual([]);
    });
  });

  describe('opt-out and welcome on the recovery path', () => {
    const queued = (i: Inbound) => enqueueInbound(deps, i);
    it('a recovered first message gets the welcome and then the answer', async () => {
      const i = await stuckInbound(10 * 60, 'W1', false);
      await queued(i);
      expect(sent).toHaveLength(2);
      expect(sent[0]).toBe(T.WELCOME);
    });
    it('a recovered opt-out message gets only the confirmation and the chat is opted out', async () => {
      const i = await stuckInbound(10 * 60, 'W2', false);
      await pool.query('UPDATE messages SET text=$2 WHERE id=$1', [i.messageId, 'зогс']);
      await queued({ ...i, text: 'зогс' });
      expect(sent).toEqual([T.OPT_OUT_CONFIRM]);
      expect((await q.findConversation(pool, 'messenger', 'W2'))!.state).toBe('opted_out');
    });
  });
});
