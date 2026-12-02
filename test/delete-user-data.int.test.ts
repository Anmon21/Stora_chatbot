import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { deleteUserData } from '../scripts/delete-user-data.js';
import * as q from '../src/db/queries.js';

// Runs only with a throwaway database: TEST_DATABASE_URL=postgres://... npm test
const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d('deleteUserData against Postgres (fictional ids)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const count = async (t: 'messages' | 'conversations') => (await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n as number;

  async function seed(platform: 'messenger' | 'instagram', user: string, messages: number) {
    const c = await q.upsertConversation(pool, platform, user, new Date());
    for (let k = 0; k < messages; k++) {
      await q.insertMessage(pool, { conversationId: c.id, direction: k % 2 ? 'out' : 'in', sender: k % 2 ? 'bot' : 'customer', text: 'fictional', externalMessageId: `${platform}-${user}-${k}` });
    }
    return c;
  }

  beforeAll(async () => { await migrate(pool); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query('TRUNCATE messages, conversations RESTART IDENTITY CASCADE');
    await seed('messenger', 'FICT_A', 3);
    await seed('messenger', 'FICT_B', 2);
    await seed('instagram', 'FICT_A', 1); // same id on another platform: a different person
  });

  it('dry run counts and deletes nothing', async () => {
    expect(await deleteUserData(pool, 'messenger', 'FICT_A', { dryRun: true })).toEqual({ conversations: 1, messages: 3, deleted: false });
    expect(await count('messages')).toBe(6);
    expect(await count('conversations')).toBe(3);
  });
  it('deletes the messages and the conversation of that person only', async () => {
    expect(await deleteUserData(pool, 'messenger', 'FICT_A', { dryRun: false })).toEqual({ conversations: 1, messages: 3, deleted: true });
    expect(await q.findConversation(pool, 'messenger', 'FICT_A')).toBeNull();
    expect(await q.findConversation(pool, 'messenger', 'FICT_B')).not.toBeNull();
    expect(await q.findConversation(pool, 'instagram', 'FICT_A')).not.toBeNull();
    expect(await count('messages')).toBe(3);
  });
  it('is idempotent and an unknown id gives zeros', async () => {
    await deleteUserData(pool, 'messenger', 'FICT_A', { dryRun: false });
    expect(await deleteUserData(pool, 'messenger', 'FICT_A', { dryRun: false })).toEqual({ conversations: 0, messages: 0, deleted: true });
    expect(await deleteUserData(pool, 'messenger', 'NOBODY', { dryRun: true })).toEqual({ conversations: 0, messages: 0, deleted: false });
    expect(await count('conversations')).toBe(2);
  });
  it('rolls back completely when the conversation delete fails', async () => {
    const c = (await q.findConversation(pool, 'messenger', 'FICT_B'))!;
    await pool.query('CREATE TABLE IF NOT EXISTS _blocker (cid BIGINT REFERENCES conversations(id))');
    await pool.query('INSERT INTO _blocker VALUES ($1)', [c.id]);
    try {
      await expect(deleteUserData(pool, 'messenger', 'FICT_B', { dryRun: false })).rejects.toThrow();
      expect(await count('messages')).toBe(6);
    } finally { await pool.query('DROP TABLE _blocker'); }
  });
});
