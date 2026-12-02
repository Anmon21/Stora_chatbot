import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import * as q from '../src/db/queries.js';

// Runs only with a throwaway database: TEST_DATABASE_URL=postgres://... npm test
const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d('migration 002 (opted_out state, welcomed_at)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const schema = 'mig002_test';

  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schema}`);
  });
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await pool.end(); });

  it('applies on top of 001 with existing rows, then allows opted_out and rejects junk', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO ${schema}`);
      const { readFileSync } = await import('node:fs');
      await c.query(readFileSync('migrations/001_init.sql', 'utf8'));
      await c.query("INSERT INTO conversations (platform, external_user_id, state) VALUES ('messenger','OLD1','human')");
      await c.query(readFileSync('migrations/002_opt_out_welcome.sql', 'utf8'));
      const old = (await c.query("SELECT state, welcomed_at FROM conversations WHERE external_user_id='OLD1'")).rows[0];
      expect(old).toEqual({ state: 'human', welcomed_at: null });
      await c.query("UPDATE conversations SET state='opted_out' WHERE external_user_id='OLD1'");
      expect((await c.query("SELECT state FROM conversations WHERE external_user_id='OLD1'")).rows[0].state).toBe('opted_out');
      await expect(c.query("UPDATE conversations SET state='junk' WHERE external_user_id='OLD1'")).rejects.toThrow(/check/i);
    } finally { c.release(true); } // true: drop the connection so its search_path does not leak
  });

  it('markWelcomed sets welcomed_at once and never overwrites it', async () => {
    await migrate(pool);
    const conv = await q.upsertConversation(pool, 'messenger', 'MW1', new Date());
    expect(conv.welcomed_at).toBeNull();
    await q.markWelcomed(pool, conv.id);
    const first = (await q.getConversation(pool, conv.id)).welcomed_at;
    expect(first).not.toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    await q.markWelcomed(pool, conv.id);
    expect((await q.getConversation(pool, conv.id)).welcomed_at).toEqual(first);
    await pool.query("DELETE FROM conversations WHERE external_user_id='MW1'");
  });

  it('sweeps and touchAgentMessage never move an opted_out chat', async () => {
    await migrate(pool);
    const conv = await q.upsertConversation(pool, 'messenger', 'OO1', new Date());
    await q.setState(pool, conv.id, 'opted_out');
    await q.touchAgentMessage(pool, conv.id);
    expect(await q.closeIdleHumanConversations(pool, 0)).toBe(0);
    expect(await q.closeByExternalChat(pool, 'messenger:OO1')).toBe(false);
    expect((await q.getConversation(pool, conv.id)).state).toBe('opted_out');
    await pool.query("DELETE FROM conversations WHERE external_user_id='OO1'");
  });
});
