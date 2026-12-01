import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createPool, type Pool } from '../src/db/index.js';
import { buildServer, type Deps } from '../src/server.js';

const cfg = loadConfig({
  PUBLIC_BASE_URL: 'https://bot.example.com', DATABASE_URL: 'postgres://x', META_APP_SECRET: 'test_secret', META_VERIFY_TOKEN: 'v',
  META_GRAPH_VERSION: 'v27.0', BITRIX_CLIENT_ID: 'local.1', BITRIX_CLIENT_SECRET: 's', BITRIX_DOMAIN: 'x.bitrix24.com', BITRIX_LINE_ID: '5',
});

const apps: Array<ReturnType<typeof buildServer>> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((a) => a.close())); });

/** A server whose database is the given fake query function. */
function server(query: (sql: string) => Promise<unknown>) {
  const alert = vi.fn();
  const pool = { query: vi.fn(query) };
  const app = buildServer({ cfg, pool: pool as unknown as Pool, log: createLogger('silent'), alert } as unknown as Deps);
  apps.push(app);
  return { app, alert, pool };
}
const dbDown = async () => { throw new Error('connection refused'); };

describe('GET /health', () => {
  it('200 {ok:true} when the database answers', async () => {
    const { app, pool } = server(async () => ({ rows: [] }));
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(pool.query).toHaveBeenCalledWith('SELECT 1');
  });
  it('503 {ok:false} when the query rejects', async () => {
    const res = await server(dbDown).app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false });
  });
  it('503 within 3 s when the query never resolves', async () => {
    const { app } = server(() => new Promise<never>(() => {}));
    await app.ready();
    const started = Date.now();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false });
    expect(Date.now() - started).toBeLessThan(3500);
  });
});

describe('error alerts at the HTTP routes', () => {
  const body = JSON.stringify({ object: 'page', entry: [{ messaging: [{ sender: { id: 'U1' }, recipient: { id: 'P1' }, timestamp: 5, message: { mid: 'm1', text: 'hi' } }] }] });
  const signed = (secret: string) => ({ 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') });

  it('a webhook POST whose DB call throws → 500, body "error", alert webhook_error', async () => {
    const { app, alert } = server(dbDown);
    const res = await app.inject({ method: 'POST', url: '/webhooks/meta', headers: signed('test_secret'), payload: body });
    expect(res.statusCode).toBe(500);
    expect(res.body).toBe('error');
    expect(alert.mock.calls).toEqual([['webhook_error']]);
  });
  it('a bad signature (401) raises no alert', async () => {
    const { app, alert } = server(dbDown);
    const res = await app.inject({ method: 'POST', url: '/webhooks/meta', headers: signed('wrong'), payload: body });
    expect(res.statusCode).toBe(401);
    expect(alert).not.toHaveBeenCalled();
  });
  it('a 4xx raised by the framework keeps its status and raises no alert', async () => {
    const { app, alert } = server(dbDown);
    const res = await app.inject({ method: 'POST', url: '/webhooks/meta', headers: { 'content-type': 'application/json' }, payload: 'x'.repeat(1_048_577) });
    expect(res.statusCode).toBe(413);
    expect(alert).not.toHaveBeenCalled();
  });
  it('a failing agent message raises processing_failed', async () => {
    const stored = { application_token: 'app-token' };
    const { app, alert } = server(async (sql) => {
      if (sql.includes('bitrix_auth')) return { rows: [stored] };
      throw new Error('connection refused');
    });
    const res = await app.inject({
      method: 'POST', url: '/webhooks/bitrix', headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        event: 'ONIMCONNECTORMESSAGEADD', auth: { application_token: 'app-token' },
        data: { MESSAGES: [{ im: { message_id: 1, chat_id: 5 }, chat: { id: 'messenger:U1' }, message: { text: 'hi' } }] },
      }),
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(alert.mock.calls).toEqual([['processing_failed']]));
  });
});

describe('createPool', () => {
  it('gives up on a connection after 5 s', async () => {
    const pool = createPool('postgres://postgres:test@127.0.0.1:1/postgres');
    expect(pool.options.connectionTimeoutMillis).toBe(5000);
    await pool.end();
  });
});
