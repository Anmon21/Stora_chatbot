import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { processInbound, type Inbound, type PipelineDeps } from '../src/core/pipeline.js';
import { MockOrderService } from '../src/orders/mock.js';
import { OrderServiceDown, withTimeoutAndRetry } from '../src/orders/resilient.js';
import { createRateLimiter } from '../src/core/rate-limit.js';
import type { AlertKind } from '../src/core/alerts.js';
import * as q from '../src/db/queries.js';
import { T } from '../src/core/templates.js';
import type { LlmClient } from '../src/llm/client.js';

// Runs only with a throwaway database: TEST_DATABASE_URL=postgres://... npm test
const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const MONDAY_10_LOCAL = new Date('2026-12-07T02:00:00Z'); // Ulaanbaatar UTC+8
const SUNDAY_10_LOCAL = new Date('2026-12-06T02:00:00Z');
const llmReturning = (text: string | Error) => { const calls: number[] = []; const llm: LlmClient = { async complete() { calls.push(1); if (text instanceof Error) throw text; return { text, model: 'm1', latencyMs: 9, inputTokens: 1, outputTokens: 2 }; } }; return { llm, calls }; };

d('pipeline against Postgres (mock Meta and Bitrix24)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const sent: string[] = [];
  const bitrixCalls: Array<{ text: string; messageId: string }> = [];
  const alerts: AlertKind[] = [];
  let deps: PipelineDeps;
  let n = 0;
  let welcomed = true; // existing tests start with the welcome already done; the welcome tests turn this off

  const cfg = (extra: Record<string, string> = {}) => loadConfig({
    PUBLIC_BASE_URL: 'https://bot.example.com', DATABASE_URL: url!, META_APP_SECRET: 's', META_VERIFY_TOKEN: 'v', META_GRAPH_VERSION: 'v27.0',
    BITRIX_CLIENT_ID: 'local.1', BITRIX_CLIENT_SECRET: 's', BITRIX_DOMAIN: 'x.bitrix24.com', BITRIX_LINE_ID: '5', ...extra,
  });
  const mk = (over: Partial<PipelineDeps> = {}): PipelineDeps => ({
    cfg: cfg(), pool, log: createLogger('silent'),
    sendMeta: (async (_p: string, _u: string, text: string) => { sent.push(text); return { messageId: `out${++n}` }; }) as any,
    bitrix: { sendMessage: async (p: any) => { bitrixCalls.push({ text: p.text, messageId: p.messageId }); return { SUCCESS: true, DATA: { RESULT: [{ SUCCESS: true, session: { ID: '1', CHAT_ID: '77' } }] } }; } } as any,
    orders: new MockOrderService(), allow: () => true,
    llm: null, faq: null, now: () => MONDAY_10_LOCAL, alert: (k) => { alerts.push(k); }, ...over,
  });

  async function receive(text: string | null, user = 'U1', override?: PipelineDeps): Promise<Inbound> {
    const conv = await q.upsertConversation(pool, 'messenger', user, new Date());
    if (welcomed) await q.markWelcomed(pool, conv.id);
    const mid = `mid${++n}`;
    const id = (await q.insertMessage(pool, { conversationId: conv.id, direction: 'in', sender: 'customer', text, externalMessageId: mid }))!;
    const inb: Inbound = { messageId: id, conversationId: conv.id, platform: 'messenger', userId: user, mid, text };
    await processInbound(override ?? deps, inb);
    return inb;
  }
  const state = async (user = 'U1') => (await q.findConversation(pool, 'messenger', user))!.state;

  beforeAll(async () => { await migrate(pool); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations RESTART IDENTITY CASCADE');
    sent.length = 0; bitrixCalls.length = 0; alerts.length = 0; deps = mk(); welcomed = true;
  });

  it('replies with order status for a phone number, no AI, no handoff', async () => {
    await receive('сайн байна уу 9911 2233 бараа хаана явна');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('••••4821');
    expect(sent[0]).not.toContain('SM-');
    expect(await state()).toBe('bot');
    expect(bitrixCalls).toHaveLength(0);
    expect(alerts).toEqual([]);
  });
  it('says not found with the masked query', async () => {
    await receive('55112233');
    expect(sent[0]).toContain('••••••33');
    expect(sent[0]).toContain('олдсонгүй');
  });
  it('non-lookup text hands off: notice + history to Bitrix24, state human', async () => {
    await receive('Танай хураамж хэд вэ?');
    expect(sent).toEqual(['Таныг ажилтантай холбож байна. Түр хүлээнэ үү.']);
    expect(await state()).toBe('human');
    expect(bitrixCalls[0]!.text).toContain('[Bot-той харилцсан түүх]');
    expect(bitrixCalls[0]!.text).toContain('Харилцагч: Танай хураамж хэд вэ?');
    const conv = await q.findConversation(pool, 'messenger', 'U1');
    expect(conv!.bitrix_chat_id).toBe('77');
  });
  it('while human, forwards customer messages to Bitrix24 and sends nothing back', async () => {
    await receive('Танай хураамж хэд вэ?');
    sent.length = 0; bitrixCalls.length = 0;
    await receive('99112233');
    expect(sent).toHaveLength(0);
    expect(bitrixCalls).toHaveLength(1);
    expect(bitrixCalls[0]!.text).toBe('99112233');
  });
  it('closed returns to bot on the next message', async () => {
    const c = await q.upsertConversation(pool, 'messenger', 'U1', new Date());
    await q.setState(pool, c.id, 'closed');
    await receive('99112233');
    expect(sent[0]).toContain('••••4821');
    expect(await state()).toBe('bot');
  });
  it('non-text gets the NON_TEXT template', async () => {
    await receive(null);
    expect(sent[0]).toContain('зөвхөн текст');
    expect(await state()).toBe('bot');
  });
  it('rate limit: stops silently', async () => {
    await receive('99112233', 'U1', mk({ allow: createRateLimiter(1, 60_000) }));
    sent.length = 0;
    const limited = mk({ allow: () => false });
    await receive('99112233', 'U1', limited);
    expect(sent).toHaveLength(0);
  });
  it('order service down: template, then handoff without the generic notice', async () => {
    const hang = () => new Promise<never>(() => {});
    await receive('99112233', 'U1', mk({ orders: withTimeoutAndRetry({ findByPhone: hang, findByOrderNumber: hang }, 20) }));
    expect(sent).toEqual(['Захиалгын мэдээллийг одоо шалгах боломжгүй байна. Таныг ажилтантай холбож байна.']);
    expect(await state()).toBe('human');
    expect(bitrixCalls).toHaveLength(1);
    expect(OrderServiceDown).toBeDefined();
    expect(alerts).toEqual(['order_service_down']);
  });
  it('duplicate external_message_id is stored once', async () => {
    const c = await q.upsertConversation(pool, 'messenger', 'U1', new Date());
    const a = await q.insertMessage(pool, { conversationId: c.id, direction: 'in', sender: 'customer', text: 'x', externalMessageId: 'dup' });
    const b = await q.insertMessage(pool, { conversationId: c.id, direction: 'in', sender: 'customer', text: 'x', externalMessageId: 'dup' });
    expect(a).not.toBeNull();
    expect(b).toBeNull();
  });
  describe('Day 3: keyword, AI, working hours', () => {
    const FAQ = 'Хураамж: 5%';
    it('keyword hands off without calling the LLM', async () => {
      const { llm, calls } = llmReturning('{"reply":"x","needs_human":false}');
      await receive('Ажилтантай холбоорой', 'U1', mk({ llm, faq: FAQ }));
      expect(calls).toHaveLength(0);
      expect(sent).toEqual(['Таныг ажилтантай холбож байна. Түр хүлээнэ үү.']);
      expect(await state()).toBe('human');
      const r = await pool.query(`SELECT route FROM messages WHERE direction='in'`);
      expect(r.rows[0].route).toBe('handoff');
    });
    it('keyword in Latin upper-case still hands off', async () => {
      await receive('AJILTAN bn uu', 'U1', mk({ llm: llmReturning('x').llm, faq: FAQ }));
      expect(await state()).toBe('human');
    });
    it('AI reply is sent, route ai, meta logged, state stays bot', async () => {
      const { llm } = llmReturning('{"reply":"Хураамж 5%","needs_human":false}');
      await receive('Хураамж хэд вэ?', 'U1', mk({ llm, faq: FAQ }));
      expect(sent).toEqual(['Хураамж 5%']);
      expect(await state()).toBe('bot');
      const r = await pool.query(`SELECT route, meta_json FROM messages WHERE direction='out'`);
      expect(r.rows[0].route).toBe('ai');
      expect(r.rows[0].meta_json).toMatchObject({ model: 'm1', latencyMs: 9, inputTokens: 1, outputTokens: 2 });
    });
    it('the current message is not duplicated in the LLM context', async () => {
      const seen: string[][] = [];
      const llm: LlmClient = { async complete(_s, m) { seen.push(m.map((x) => x.content)); return { text: '{"reply":"ok","needs_human":false}', model: 'm', latencyMs: 1 }; } };
      await receive('Хураамж хэд вэ?', 'U1', mk({ llm, faq: FAQ }));
      expect(seen[0]).toEqual(['Хураамж хэд вэ?']);
    });
    it('batched messages: each AI call sees earlier turns and its own message once', async () => {
      const seen: string[][] = [];
      const llm: LlmClient = { async complete(_s, m) { seen.push(m.map((x) => x.content)); return { text: `{"reply":"reply ${seen.length}","needs_human":false}`, model: 'm', latencyMs: 1 }; } };
      // One webhook POST: both messages are stored before either is processed.
      const conv = await q.upsertConversation(pool, 'messenger', 'U1', new Date());
      await q.markWelcomed(pool, conv.id);
      const batch: Inbound[] = [];
      for (const text of ['q1', 'q2']) {
        const mid = `mid-${text}`;
        const messageId = (await q.insertMessage(pool, { conversationId: conv.id, direction: 'in', sender: 'customer', text, externalMessageId: mid, status: 'received' }))!;
        batch.push({ messageId, conversationId: conv.id, platform: 'messenger', userId: 'U1', mid, text });
      }
      for (const inb of batch) await processInbound(mk({ llm, faq: FAQ }), inb);
      expect(seen).toEqual([['q1'], ['q1', 'reply 1', 'q2']]);
    });
    it.each([
      ['needs_human', '{"reply":"x","needs_human":true}'],
      ['invalid JSON', 'oops'],
      ['client error', new Error('timeout')],
    ])('AI %s → handoff', async (_n, out) => {
      await receive('Хураамж хэд вэ?', 'U1', mk({ llm: llmReturning(out as any).llm, faq: FAQ }));
      expect(sent).toEqual(['Таныг ажилтантай холбож байна. Түр хүлээнэ үү.']);
      expect(await state()).toBe('human');
    });
    it('no llm or no faq → handoff without calling anything', async () => {
      const { llm, calls } = llmReturning('{"reply":"x","needs_human":false}');
      await receive('Хураамж хэд вэ?', 'U1', mk({ llm, faq: null }));
      expect(calls).toHaveLength(0);
      expect(await state()).toBe('human');
    });
    it('order lookup still wins over the AI', async () => {
      const { llm, calls } = llmReturning('{"reply":"x","needs_human":false}');
      await receive('99112233', 'U1', mk({ llm, faq: FAQ }));
      expect(calls).toHaveLength(0);
      expect(sent[0]).toContain('••••4821');
    });
    it('outside working hours the customer gets the closed-hours notice and the handoff still happens', async () => {
      await receive('Ажилтантай холбоорой', 'U1', mk({ now: () => SUNDAY_10_LOCAL }));
      expect(sent[0]).toContain('09:00');
      expect(await state()).toBe('human');
      expect(bitrixCalls).toHaveLength(1);
    });
  });

  describe('Day 3: return to the bot', () => {
    const ago = (h: number) => `now() - interval '${h} hours'`;
    async function humanConv(user: string, o: { customerH?: number; agentH?: number; handoffH?: number }) {
      const c = await q.upsertConversation(pool, 'messenger', user, new Date());
      await q.setState(pool, c.id, 'human', { handoff: true });
      await pool.query(`UPDATE conversations SET last_customer_message_at = ${o.customerH === undefined ? 'NULL' : ago(o.customerH)},
        last_agent_message_at = ${o.agentH === undefined ? 'NULL' : ago(o.agentH)}, handoff_at = ${o.handoffH === undefined ? 'NULL' : ago(o.handoffH)} WHERE id=$1`, [c.id]);
      return c;
    }
    it('sweep closes human chats idle for the timeout and leaves recent ones', async () => {
      await humanConv('OLD', { customerH: 13, agentH: 14, handoffH: 15 });
      await humanConv('RECENT_CUSTOMER', { customerH: 1, agentH: 20, handoffH: 20 });
      await humanConv('RECENT_AGENT', { customerH: 20, agentH: 2, handoffH: 20 });
      const bot = await q.upsertConversation(pool, 'messenger', 'BOT', new Date(Date.now() - 50 * 3600_000));
      expect(await q.closeIdleHumanConversations(pool, 12)).toBe(1);
      expect(await state('OLD')).toBe('closed');
      expect(await state('RECENT_CUSTOMER')).toBe('human');
      expect(await state('RECENT_AGENT')).toBe('human');
      expect((await q.getConversation(pool, bot.id)).state).toBe('bot');
    });
    it('sweep uses handoff_at when it is the only timestamp', async () => {
      await humanConv('ONLY_HANDOFF', { handoffH: 13 });
      expect(await q.closeIdleHumanConversations(pool, 12)).toBe(1);
    });
    it('closeByExternalChat closes a human chat and reports unknown chats', async () => {
      await humanConv('U7', { customerH: 1 });
      expect(await q.closeByExternalChat(pool, 'messenger:U7')).toBe(true);
      expect(await state('U7')).toBe('closed');
      expect(await q.closeByExternalChat(pool, 'messenger:NOPE')).toBe(false);
      expect(await q.closeByExternalChat(pool, 'garbage')).toBe(false);
    });
    it('after closing, the next customer message starts in bot', async () => {
      await humanConv('U1', { customerH: 13, agentH: 13, handoffH: 13 });
      await q.closeIdleHumanConversations(pool, 12);
      await receive('99112233');
      expect(sent[0]).toContain('••••4821');
      expect(await state()).toBe('bot');
    });
  });

  describe('Day 3 review fixes: partial failures', () => {
    it('AI reply fails to send → customer is handed off with history, AI meta recorded', async () => {
      let calls = 0;
      const flaky = (async (_p: string, _u: string, text: string) => { if (++calls === 1) throw new Error('meta 503'); sent.push(text); return { messageId: `o${++n}` }; }) as any;
      const { llm } = llmReturning('{"reply":"Хураамж 5%","needs_human":false}');
      await receive('Хураамж хэд вэ?', 'U1', mk({ llm, faq: 'f', sendMeta: flaky }));
      expect(await state()).toBe('human');
      expect(sent).toEqual(['Таныг ажилтантай холбож байна. Түр хүлээнэ үү.']);
      expect(bitrixCalls).toHaveLength(1);
      const r = await pool.query(`SELECT status, route, meta_json FROM messages WHERE direction='in'`);
      expect(r.rows[0]).toMatchObject({ status: 'processed', route: 'handoff' });
      expect(r.rows[0].meta_json).toMatchObject({ ai_handoff: 'send_failed', model: 'm1' });
    });
    it('Bitrix24 failure during handoff → chat stays in bot, customer told nothing false, message failed', async () => {
      const down = mk({ bitrix: { sendMessage: async () => { throw new Error('bitrix down'); } } as any });
      await receive('Ажилтантай холбоорой', 'U1', down);
      expect(await state()).toBe('bot');
      expect(sent).toHaveLength(0);
      const r = await pool.query(`SELECT status FROM messages WHERE direction='in'`);
      expect(r.rows[0].status).toBe('failed');
      expect(alerts).toEqual(['processing_failed']);
    });
  });

  describe('welcome and opt-out', () => {
    const routeOf = async (id: string) => (await pool.query('SELECT route, status FROM messages WHERE id=$1', [id])).rows[0];
    const failFirst = (): PipelineDeps => {
      let calls = 0;
      return mk({ sendMeta: (async (_p: string, _u: string, text: string) => { if (++calls === 1) throw new Error('meta 503'); sent.push(text); return { messageId: `o${++n}` }; }) as any });
    };

    it('the welcome goes out once, before the answer', async () => {
      welcomed = false;
      await receive('99112233');
      expect(sent).toHaveLength(2);
      expect(sent[0]).toBe(T.WELCOME);
      expect(sent[1]).toContain('••••4821');
      await receive('99112233');
      expect(sent).toHaveLength(3);
      expect((await q.findConversation(pool, 'messenger', 'U1'))!.welcomed_at).not.toBeNull();
    });
    it('a greeting as the first message gets only the welcome; later greetings go to the AI path', async () => {
      welcomed = false;
      const inb = await receive('Сайн байна уу!');
      expect(sent).toEqual([T.WELCOME]);
      expect(await routeOf(inb.messageId)).toEqual({ route: 'template', status: 'processed' });
      await receive('hi');
      expect(sent).toHaveLength(2); // welcomed already: the normal path answers
      expect(sent[0]).toBe(T.WELCOME);
    });
    it('a first message that only starts with a greeting is still answered', async () => {
      welcomed = false;
      await receive('Сайн байна уу 99112233');
      expect(sent).toHaveLength(2);
      expect(sent[1]).toContain('••••4821');
    });
    it('a failed welcome does not block the answer and is retried on the next message', async () => {
      welcomed = false;
      const flaky = failFirst();
      await receive('99112233', 'U1', flaky);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('••••4821');
      expect((await q.findConversation(pool, 'messenger', 'U1'))!.welcomed_at).toBeNull();
      await receive('99112233', 'U1', flaky);
      expect(sent[1]).toBe(T.WELCOME);
    });
    it('a closed chat that was never welcomed gets the welcome too; a human chat does not', async () => {
      welcomed = false;
      const c = await q.upsertConversation(pool, 'messenger', 'U1', new Date());
      await q.setState(pool, c.id, 'closed');
      await receive('99112233');
      expect(sent[0]).toBe(T.WELCOME);
      sent.length = 0;
      const h = await q.upsertConversation(pool, 'messenger', 'U2', new Date());
      await q.setState(pool, h.id, 'human');
      await receive('hello', 'U2');
      expect(sent).toEqual([]);
    });
    it('opt-out as the very first message sends only the confirmation', async () => {
      welcomed = false;
      const inb = await receive('Зогс');
      expect(sent).toEqual([T.OPT_OUT_CONFIRM]);
      expect(await state()).toBe('opted_out');
      expect(bitrixCalls).toHaveLength(0);
      expect(await routeOf(inb.messageId)).toEqual({ route: 'template', status: 'processed' });
    });
    it('opted out: silence, no forwarding, no AI', async () => {
      await receive('stop');
      sent.length = 0;
      const { llm, calls } = llmReturning('{"reply":"x","needs_human":false}');
      const inb = await receive('Хураамж хэд вэ? 99112233', 'U1', mk({ llm, faq: 'f' }));
      expect(sent).toEqual([]);
      expect(bitrixCalls).toHaveLength(0);
      expect(calls).toHaveLength(0);
      expect(await state()).toBe('opted_out');
      expect(await routeOf(inb.messageId)).toEqual({ route: 'template', status: 'processed' });
    });
    it('opted out: a sticker or photo (non-text) gets no automated reply either', async () => {
      await receive('stop');
      sent.length = 0;
      const inb = await receive(null);
      expect(sent).toEqual([]);
      expect(bitrixCalls).toHaveLength(0);
      expect(await state()).toBe('opted_out');
      expect(await routeOf(inb.messageId)).toEqual({ route: 'template', status: 'processed' });
    });
    it('opted out: a handoff keyword reaches a person and the chat becomes human', async () => {
      await receive('зогс');
      sent.length = 0;
      const inb = await receive('ажилтан');
      expect(await state()).toBe('human');
      expect(bitrixCalls).toHaveLength(1);
      expect(sent).toEqual(['Таныг ажилтантай холбож байна. Түр хүлээнэ үү.']);
      expect(await routeOf(inb.messageId)).toMatchObject({ route: 'handoff' });
    });
    it('opted out: "эхлэх" turns the bot back on', async () => {
      await receive('зогс');
      sent.length = 0;
      await receive('Эхлэх!');
      expect(sent).toEqual([T.OPT_IN_CONFIRM]);
      expect(await state()).toBe('bot');
      await receive('99112233');
      expect(sent[1]).toContain('••••4821');
    });
    it('opt-out while talking to a person: confirmation only, nothing to Bitrix24', async () => {
      const c = await q.upsertConversation(pool, 'messenger', 'U1', new Date());
      await q.setState(pool, c.id, 'human', { handoff: true });
      await receive('зогс');
      expect(sent).toEqual([T.OPT_OUT_CONFIRM]);
      expect(bitrixCalls).toHaveLength(0);
      expect(await state()).toBe('opted_out');
    });
    it('a longer sentence containing the word is not an opt-out', async () => {
      await receive('машины зогсоол хаана вэ');
      expect(await state()).not.toBe('opted_out');
    });
    it('deletion requests are handed to a person', async () => {
      await receive('delete my data');
      expect(await state()).toBe('human');
    });
  });
});
