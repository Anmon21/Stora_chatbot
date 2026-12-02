/**
 * Deletes one person's conversation and messages from the database (a data-deletion request).
 *   npm run delete-user -- <messenger|instagram> <userId> [--yes]
 *   docker compose exec app node dist/scripts/delete-user-data.js <messenger|instagram> <userId> [--yes]
 * Without --yes it only counts and deletes nothing. Reads DATABASE_URL from the environment. It cannot touch Bitrix24:
 * the chat there is deleted by hand (docs/deploy.md, "Deleting a person's data").
 */
import { createPool, type Pool } from '../src/db/index.js';

export type DeletionCounts = { conversations: number; messages: number; /** false for a dry run */ deleted: boolean };

/** Counts, and unless `dryRun`, deletes the conversation's messages and then the conversation in one transaction. */
export async function deleteUserData(pool: Pool, platform: string, userId: string, opts: { dryRun: boolean }): Promise<DeletionCounts> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const conv = await client.query<{ id: string }>(
      'SELECT id FROM conversations WHERE platform=$1 AND external_user_id=$2 FOR UPDATE', [platform, userId]);
    const ids = conv.rows.map((r) => r.id);
    const msgCount = ids.length
      ? (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE conversation_id = ANY($1::bigint[])', [ids])).rows[0]!.n
      : 0;
    if (!opts.dryRun && ids.length) {
      await client.query('DELETE FROM messages WHERE conversation_id = ANY($1::bigint[])', [ids]);
      await client.query('DELETE FROM conversations WHERE id = ANY($1::bigint[])', [ids]);
    }
    await client.query('COMMIT');
    return { conversations: ids.length, messages: msgCount, deleted: !opts.dryRun };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const yes = args.includes('--yes');
  const [platform, userId, ...rest] = args.filter((a) => a !== '--yes');
  if ((platform !== 'messenger' && platform !== 'instagram') || !userId || rest.length) {
    console.error('usage: delete-user-data <messenger|instagram> <userId> [--yes]');
    process.exit(2);
  }
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(2); }
  const pool = createPool(process.env.DATABASE_URL);
  try {
    const who = `${platform} user ••${userId.slice(-4)}`; // never print the whole id
    const r = await deleteUserData(pool, platform, userId, { dryRun: !yes });
    if (!yes) {
      console.log(`DRY RUN for ${who}: conversation ${r.conversations ? 'exists' : 'not found'}, ${r.messages} messages. Nothing deleted. Add --yes to delete.`);
    } else {
      console.log(`Deleted for ${who}: ${r.conversations} conversation, ${r.messages} messages. Now delete the chat in Bitrix24 by hand.`);
    }
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error((e as Error).message); process.exit(1); });
