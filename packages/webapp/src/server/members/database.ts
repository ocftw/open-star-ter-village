import { Pool } from 'pg';
import { readPersistenceConfig } from '@/server/persistence/config';
import { applyMigrations } from '@/server/persistence/migrations';

let pool: Pool | undefined;
let schemaReady: Promise<void> | undefined;

/**
 * Fly Managed Postgres (Developer plan) sleeps after 15 idle minutes and takes
 * 8-15 s to wake; there is no PgBouncer and at most 20 connections.
 *
 * Wake time is spent only in the connect phase, so only that limit is long.
 * node-postgres starts `query_timeout` when a query is sent on a client that
 * `pool.connect()` has already returned (pg-pool checks out, then
 * `client.query` arms the timer), and `statement_timeout` is enforced by the
 * server once the session is up. Neither counts connect or wake time, so a
 * query on an established connection still fails fast.
 * `connectionTimeoutMillis` also bounds waiting for a free pooled client.
 *
 * Connection budget (of 20): this Next.js pool 5 + the game server's store
 * pool 5 (`MemberPostgresStore`) = 10, leaving room for a deploy overlap and
 * admin sessions.
 */
export const MEMBER_POOL_OPTIONS = {
  max: 5,
  connectionTimeoutMillis: 30_000,
  statement_timeout: 2_000,
  query_timeout: 2_500,
} as const;

export function memberFeaturesEnabled(): boolean {
  return readPersistenceConfig(process.env).mode === 'member';
}

async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await applyMigrations(
      (sql, bind) => client.query(sql, bind),
      async (sql) => (await client.query<{ id: string }>(sql)).rows,
    );
    await client.query('commit');
    client.release();
  } catch (error) {
    // Closing the failed connection rolls back its transaction and releases the lock.
    client.release(true);
    throw error;
  }
}

export async function memberDatabase(): Promise<Pool> {
  const { databaseUrl } = readPersistenceConfig(process.env);
  if (!databaseUrl) throw new Error('Member features are unavailable');
  if (!pool) {
    pool = new Pool({ connectionString: databaseUrl, ...MEMBER_POOL_OPTIONS });
    pool.on('error', () => console.warn('Member database connection lost'));
  }
  schemaReady ??= migrate(pool).catch(() => {
    schemaReady = undefined;
    throw new Error('Member database migration failed');
  });
  await schemaReady;
  return pool;
}
