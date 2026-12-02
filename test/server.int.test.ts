import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import qs from 'qs';
import { migrate } from '../src/db/migrate.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { buildServer, type Deps } from '../src/server.js';
import { saveAuth } from '../src/bitrix/auth.js';
import { createMetaSender } from '../src/meta/send.js';
import { MockOrderService } from '../src/orders/mock.js';
import { withTimeoutAndRetry } from '../src/orders/resilient.js';
import { createRateLimiter } from '../src/core/rate-limit.js';
import { createKeyedQueue } from '../src/core/keyed-queue.js';
import { createLlmClient } from '../src/llm/client.js';
import { T } from '../src/core/templates.js';
import type { AlertKind } from '../src/core/alerts.js';
import * as q from '../src/db/queries.js';

// Failure cases through the real routes. Meta, Bitrix24, the Order API and Gemini are faked; all data is fictional.
// Runs only with a throwaway database: TEST_DATABASE_URL=postgres://... npm test
const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const MONDAY_10_LOCAL = new Date('2026-12-07T02:00:00Z'); // Ulaanbaatar UTC+8
const QUESTION = 'Хураамж хэд вэ?'; // no keyword and no identifier, so it reaches the AI step

d('failure cases at the HTTP routes', () => {
  const pool = new pg.Pool({ connectionString: url });
  const cfg = () => loadConfig({
    PUBLIC_BASE_URL: 'https://bot.example.com', DATABASE_URL: url!, META_APP_SECRET: 'test_secret', META_VERIFY_TOKEN: 'v', META_GRAPH_VERSION: 'v27.0',
    MESSENGER_PAGE_TOKEN: 'test_page_token', BITRIX_CLIENT_ID: 'local.1', BITRIX_CLIENT_SECRET: 's', BITRIX_DOMAIN: 'x.bitrix24.com', BITRIX_LINE_ID: '5',
    GEMINI_API_KEY: 'test_gemini_key', LLM_MODEL: 'test-model',
  });

  const sent: string[] = []; // texts that reached the Meta Send API
  const toBitrix: string[] = [];
  const delivered: number[] = [];
  const alerts: AlertKind[] = [];
  const tasks: Array<Promise<unknown>> = [];
  let app: ReturnType<typeof buildServer>;
  let n = 0;

  const metaFetch = (async (_u: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).message.text);
    return Response.json({ message_id: `out${++n}` });
  }) as unknown as typeof fetch;

  function start(over: Partial<Deps> = {}) {
    const queue = createKeyedQueue();
    const c = cfg();
    app = buildServer({
      cfg: c, pool, log: createLogger('silent'), sendMeta: createMetaSender(c, metaFetch),
      bitrix: {
        sendMessage: async (p: any) => { toBitrix.push(p.text); return { SUCCESS: true, DATA: { RESULT: [{ SUCCESS: true, session: { ID: '1', CHAT_ID: '77' } }] } }; },
        sendDeliveryStatus: async (p: any) => { delivered.push(p.bitrixMessageId); },
      } as unknown as Deps['bitrix'],
      orders: new MockOrderService(), allow: createRateLimiter(), llm: null, faq: null,
      now: () => MONDAY_10_LOCAL, alert: (k) => { alerts.push(k); },
      run: (key, task) => { const p = queue(key, task); tasks.push(p); return p; },
      ...over,
    });
    return app;
  }

  /**
   * The routes answer first and start their work in setImmediate. An immediate queued after the response runs after the
   * route's own, so by then every processing task is in `tasks`.
   */
  async function processed() {
    await new Promise((r) => setImmediate(r));
    await Promise.all(tasks);
  }

  const delivery = (text: string) => JSON.stringify({
    object: 'page',
    entry: [{ id: 'P1', messaging: [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, timestamp: MONDAY_10_LOCAL.getTime(), message: { mid: 'm_fictional_1', text } }] }],
  });
  const sign = (body: string, secret = 'test_secret') => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  /** Posts a delivery, correctly signed unless told otherwise; `null` leaves the signature header out. */
  const postMeta = (body: string, signature: string | null = sign(body)) => app.inject({
    method: 'POST', url: '/webhooks/meta', payload: body,
    headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-hub-signature-256': signature }) },
  });

  const count = async (table: 'messages' | 'conversations') => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
  const inbound = async () => (await pool.query(`SELECT status, route, meta_json FROM messages WHERE direction='in'`)).rows;
  /** The welcome has its own tests; the others start with a conversation that was welcomed already. */
  const seedWelcomed = async () => { await q.markWelcomed(pool, (await q.upsertConversation(pool, 'messenger', 'U1')).id); };
  const state = async () => (await q.findConversation(pool, 'messenger', 'U1'))!.state;

  beforeAll(async () => { await migrate(pool); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations, bitrix_auth RESTART IDENTITY CASCADE');
    for (const list of [sent, toBitrix, delivered, alerts, tasks]) list.length = 0;
  });
  afterEach(async () => {
    await processed();
    await app.close();
    vi.restoreAllMocks();
  });

  it('unsigned and wrongly signed Meta posts get 401 and store nothing', async () => {
    start();
    const body = delivery('99112233');
    const bad: Array<[string, string | null]> = [
      ['no signature header', null],
      ['signed with another secret', sign(body, 'wrong_secret')],
      ['signature of a different body', sign(delivery('88001122'))],
      ['digest without the sha256= prefix', sign(body).slice('sha256='.length)],
    ];
    for (const [name, signature] of bad) expect((await postMeta(body, signature)).statusCode, name).toBe(401);
    await processed();
    expect(tasks).toHaveLength(0);
    expect(await count('conversations')).toBe(0);
    expect(await count('messages')).toBe(0);
    expect(sent).toEqual([]);
    expect(toBitrix).toEqual([]);
    expect(alerts).toEqual([]);

    // Control: the same body, correctly signed, is accepted, so only the signature caused the rejections.
    await seedWelcomed();
    expect((await postMeta(body)).statusCode).toBe(200);
    await processed();
    expect(await count('conversations')).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('the same signed delivery twice gets 200 twice, one stored message, one reply', async () => {
    start();
    await seedWelcomed();
    const body = delivery('99112233');
    expect((await postMeta(body)).statusCode).toBe(200);
    await processed();
    expect((await postMeta(body)).statusCode).toBe(200);
    await processed();
    expect(tasks).toHaveLength(1);
    expect(await inbound()).toMatchObject([{ status: 'processed', route: 'order_lookup' }]);
    expect(await count('messages')).toBe(2); // the customer message and the one reply
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('••••4821');
  });

  it('a Bitrix event with a wrong application_token gets 403 and sends nothing', async () => {
    start();
    await q.upsertConversation(pool, 'messenger', 'U1', new Date(MONDAY_10_LOCAL.getTime() - 3600_000));
    await saveAuth(pool, {
      accessToken: 'test_access', refreshToken: 'test_refresh', expiresAt: new Date(Date.now() + 3600_000),
      domain: 'x.bitrix24.com', memberId: 'test_member', applicationToken: 'test_app_token',
    });
    const post = (applicationToken: string | undefined) => app.inject({
      method: 'POST', url: '/webhooks/bitrix', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: qs.stringify({
        event: 'ONIMCONNECTORMESSAGEADD', auth: { application_token: applicationToken },
        data: { MESSAGES: [{ im: { message_id: 101, chat_id: 5 }, chat: { id: 'messenger:U1' }, message: { text: 'Сайн байна уу' } }] },
      }),
    });
    const query = vi.spyOn(pool, 'query');
    for (const token of ['wrong', 'test_app_tokeX', undefined]) {
      query.mockClear();
      expect((await post(token)).statusCode, String(token)).toBe(403);
      await processed();
      // Handling an agent message queries the database as soon as it starts: the token check must be the only query.
      expect(query.mock.calls.map((c) => c[0]), String(token)).toEqual([expect.stringContaining('FROM bitrix_auth')]);
    }
    expect(sent).toEqual([]);
    expect(delivered).toEqual([]);
    expect(await count('messages')).toBe(0);
    expect(alerts).toEqual([]);

    // Control: with the right token the same event reaches the customer.
    expect((await post('test_app_token')).statusCode).toBe(200);
    await vi.waitFor(() => expect(delivered).toEqual([101])); // the delivery status is the handler's last step
    expect(sent).toEqual(['Сайн байна уу']);
  });
  it('agent message handling is tracked, so a shutdown waits for it; a Meta message goes through the inbound tracker', async () => {
    const tracked: Array<Promise<unknown>> = [];
    const inboundTracker = { active: new Set<string>(), unrecorded: new Set<string>() };
    start({ track: (p) => { tracked.push(p); return p; }, inbound: inboundTracker });
    await q.upsertConversation(pool, 'messenger', 'U1', new Date(MONDAY_10_LOCAL.getTime() - 3600_000));
    await saveAuth(pool, {
      accessToken: 'test_access', refreshToken: 'test_refresh', expiresAt: new Date(Date.now() + 3600_000),
      domain: 'x.bitrix24.com', memberId: 'test_member', applicationToken: 'test_app_token',
    });
    const res = await app.inject({
      method: 'POST', url: '/webhooks/bitrix', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: qs.stringify({
        event: 'ONIMCONNECTORMESSAGEADD', auth: { application_token: 'test_app_token' },
        data: { MESSAGES: [{ im: { message_id: 102, chat_id: 5 }, chat: { id: 'messenger:U1' }, message: { text: 'Сайн байна уу' } }] },
      }),
    });
    expect(res.statusCode).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(tracked).toHaveLength(1);
    await Promise.all(tracked);
    expect(delivered).toEqual([102]);

    expect((await postMeta(delivery('99112233'))).statusCode).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(inboundTracker.active.size).toBe(1);
    await processed();
    expect(inboundTracker.active.size).toBe(0);
    expect((await inbound())[0].status).toBe('processed');
  });

  it('a hanging Order API: ORDER_SERVICE_DOWN, handoff, alert', async () => {
    const hang = vi.fn(() => new Promise<never>(() => {}));
    start({ orders: withTimeoutAndRetry({ findByPhone: hang, findByOrderNumber: hang }, 20) });
    await seedWelcomed();
    expect((await postMeta(delivery('99112233'))).statusCode).toBe(200);
    await processed();
    expect(hang).toHaveBeenCalledTimes(2); // one retry
    expect(sent).toEqual([T.ORDER_SERVICE_DOWN]);
    expect(await state()).toBe('human');
    expect(toBitrix).toHaveLength(1);
    expect(toBitrix[0]).toContain('99112233');
    expect(alerts).toEqual(['order_service_down']);
    expect(await inbound()).toMatchObject([{ status: 'processed' }]);
  });

  /** The real Gemini client over a fake fetch that always answers with `response()`. */
  async function gemini(response: () => Response) {
    await seedWelcomed();
    const fetchImpl = vi.fn(async () => response());
    start({ llm: createLlmClient(cfg(), fetchImpl as unknown as typeof fetch), faq: 'Хураамж: 5%' });
    return fetchImpl;
  }
  const answering = (text: string, finishReason: string) => () => Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason }] });

  async function expectHandoff(meta: Record<string, unknown>) {
    expect(sent).toEqual([T.HANDOFF_OPEN]);
    expect(await state()).toBe('human');
    expect(toBitrix).toHaveLength(1);
    expect(toBitrix[0]).toContain(QUESTION);
    expect(await inbound()).toMatchObject([{ status: 'processed', route: 'handoff', meta_json: meta }]);
    expect(alerts).toEqual([]);
  }

  it('control: a valid Gemini answer is sent to the customer', async () => {
    const fetchImpl = await gemini(answering('{"reply":"Хураамж 5%","needs_human":false}', 'STOP'));
    expect((await postMeta(delivery(QUESTION))).statusCode).toBe(200);
    await processed();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(['Хураамж 5%']);
    expect(await state()).toBe('bot');
  });

  // The cut-off case carries a well-formed reply, so only the finishReason check keeps it from the customer.
  it.each([
    ['STOP with text that is not JSON', 'STOP', 'not json', 'not json'],
    ['MAX_TOKENS', 'MAX_TOKENS', '{"reply":"FICTIONAL CUT-OFF REPLY","needs_human":false}', 'FICTIONAL CUT-OFF REPLY'],
  ])('invalid Gemini output hands off and the raw text is never sent (%s)', async (_name, finishReason, raw, marker) => {
    const fetchImpl = await gemini(answering(raw, finishReason));
    expect((await postMeta(delivery(QUESTION))).statusCode).toBe(200);
    await processed();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expectHandoff({ ai_handoff: 'invalid', finishReason });
    expect([...sent, ...toBitrix].join('\n')).not.toContain(marker);
  });

  it('a Gemini 429 hands off', async () => {
    const fetchImpl = await gemini(() => Response.json({ error: { message: 'FICTIONAL QUOTA ERROR' } }, { status: 429 }));
    expect((await postMeta(delivery(QUESTION))).statusCode).toBe(200);
    await processed();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expectHandoff({ ai_handoff: 'error', error: 'LLM request failed (429)' });
    expect([...sent, ...toBitrix].join('\n')).not.toContain('FICTIONAL QUOTA ERROR');
  });
});
