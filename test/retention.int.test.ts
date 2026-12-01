import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import * as q from '../src/db/queries.js';

// Runs only with a throwaway database: TEST_DATABASE_URL=postgres://... npm test
const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d('message-text retention against Postgres', () => {
  const pool = new pg.Pool({ connectionString: url });
  let conversationId: string;

  async function aged(days: number, m: Partial<Parameters<typeof q.insertMessage>[1]> = {}): Promise<string> {
    const id = (await q.insertMessage(pool, {
      conversationId, direction: 'in', sender: 'customer', text: 'fictional text', status: 'processed', ...m,
    }))!;
    await pool.query("UPDATE messages SET created_at = now() - ($2 * interval '1 day') WHERE id=$1", [id, days]);
    return id;
  }
  const row = async (id: string) => (await pool.query('SELECT * FROM messages WHERE id=$1', [id])).rows[0];

  beforeAll(async () => { await migrate(pool); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations RESTART IDENTITY CASCADE');
    conversationId = (await q.upsertConversation(pool, 'messenger', 'U1', new Date())).id;
  });

  it('clears only the text past the retention period and keeps the row and its metadata', async () => {
    const old = await aged(91, { externalMessageId: 'mid-old', route: 'ai', meta: { model: 'm1' } });
    const recent = await aged(89);
    const before = await row(old);
    expect(await q.deleteOldMessageText(pool, 90)).toBe(1);
    expect(await row(old)).toEqual({ ...before, text: null });
    expect(before).toMatchObject({ route: 'ai', status: 'processed', meta_json: { model: 'm1' } });
    expect((await row(recent)).text).toBe('fictional text');
  });
  it('clears old bot, agent and failed rows', async () => {
    const ids = [
      await aged(91, { direction: 'out', sender: 'bot', status: 'sent' }),
      await aged(91, { direction: 'out', sender: 'agent', status: 'sent' }),
      await aged(91, { status: 'failed' }),
    ];
    expect(await q.deleteOldMessageText(pool, 90)).toBe(3);
    for (const id of ids) expect((await row(id)).text).toBeNull();
  });
  it('keeps the text of an unprocessed inbound row, which startup recovery still needs', async () => {
    const id = await aged(91, { status: 'received' });
    expect(await q.deleteOldMessageText(pool, 90)).toBe(0);
    expect((await row(id)).text).toBe('fictional text');
  });
  it('clears an agent reply stuck in received', async () => {
    const id = await aged(91, { direction: 'out', sender: 'agent', status: 'received' });
    expect(await q.deleteOldMessageText(pool, 90)).toBe(1);
    expect(await row(id)).toMatchObject({ text: null, status: 'received' });
  });
  it('uses the retention period it is given', async () => {
    const id = await aged(91);
    expect(await q.deleteOldMessageText(pool, 92)).toBe(0);
    expect((await row(id)).text).toBe('fictional text');
  });
  it('finds nothing on a second run', async () => {
    await aged(91);
    expect(await q.deleteOldMessageText(pool, 90)).toBe(1);
    expect(await q.deleteOldMessageText(pool, 90)).toBe(0);
  });
});
