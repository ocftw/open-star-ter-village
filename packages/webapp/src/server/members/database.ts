import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { readPersistenceConfig } from '@/server/persistence/config';
import { applyMigrations } from '@/server/persistence/migrations';

let pool: WakeTolerantPool | undefined;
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
 *
 * pg-pool also applies `connectionTimeoutMillis` to waiting for a free pooled
 * client, so with only it, a wake that holds every connect would block each
 * page request for up to 30 s. {@link WakeTolerantPool} bounds the checkout
 * separately (`MEMBER_CHECKOUT_WAIT_MS`).
 *
 * Connection budget (of 20): this Next.js pool 4 + the game server's store
 * pool 5 (`GAME_STORE_SEQUELIZE_OPTIONS`) = 9 per running machine. During a
 * deploy the old and new machines overlap, 2 x 9 = 18, which leaves 2 for an
 * admin session (`psql`, `export-contacts`).
 */
export const MEMBER_POOL_OPTIONS = {
  max: 4,
  connectionTimeoutMillis: 30_000,
  statement_timeout: 2_000,
  query_timeout: 2_500,
} as const;

/**
 * Longest a member request waits for a pooled client: a warm connect takes
 * milliseconds, a wake 8-15 s. Past it the request fails with
 * {@link MemberDatabaseWakingError} and the page shows its unavailable notice;
 * the connect itself goes on (up to `connectionTimeoutMillis`), so the next
 * request finds the pool warm.
 */
export const MEMBER_CHECKOUT_WAIT_MS = 3_000;

export class MemberDatabaseWakingError extends Error {
  readonly name = 'MemberDatabaseWakingError';
  readonly code = 'MEMBER_DATABASE_WAKING';

  constructor() {
    super('The member database is waking up. Try again in a few seconds.');
  }
}

type ConnectCallback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/**
 * A pg Pool whose checkout gives up after `checkoutWaitMs` while the pool's
 * own connects keep their full `connectionTimeoutMillis`. A client that
 * arrives after its caller gave up is released straight back, warming the
 * pool for the next request. `pool.query` checks out through `connect`, so
 * it is bounded too.
 */
export class WakeTolerantPool extends Pool {
  constructor(config: PoolConfig, private readonly checkoutWaitMs = MEMBER_CHECKOUT_WAIT_MS) {
    super(config);
  }

  /**
   * Checkout bounded only by the pool's own `connectionTimeoutMillis`, for
   * work that should ride out a wake rather than give up (the schema
   * migration). It still uses one of the pool's connections.
   */
  connectThroughWake(): Promise<PoolClient> {
    return super.connect();
  }

  connect(): Promise<PoolClient>;
  connect(callback: ConnectCallback): void;
  connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    const checkout = new Promise<PoolClient>((resolve, reject) => {
      let gaveUp = false;
      const timer = setTimeout(() => {
        gaveUp = true;
        reject(new MemberDatabaseWakingError());
      }, this.checkoutWaitMs);
      timer.unref?.();
      super.connect().then((client) => {
        clearTimeout(timer);
        if (gaveUp) client.release();
        else resolve(client);
      }, (error: Error) => {
        clearTimeout(timer);
        if (!gaveUp) reject(error);
      });
    });
    if (!callback) return checkout;
    checkout.then(
      (client) => callback(undefined, client, (release) => client.release(release as Error | boolean | undefined)),
      (error: Error) => callback(error, undefined, () => undefined),
    );
  }
}

export function memberFeaturesEnabled(): boolean {
  return readPersistenceConfig(process.env).mode === 'member';
}

/** Waits for `work` up to `waitMs`, then rejects with {@link MemberDatabaseWakingError}; `work` goes on. */
function waitThroughWake<T>(work: Promise<T>, waitMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new MemberDatabaseWakingError()), waitMs);
    timer.unref?.();
    work.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function migrate(pool: WakeTolerantPool): Promise<void> {
  const client = await pool.connectThroughWake();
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
    pool = new WakeTolerantPool({ connectionString: databaseUrl, ...MEMBER_POOL_OPTIONS });
    pool.on('error', () => console.warn('Member database connection lost'));
  }
  // The first request of a fresh process runs the migration. During a wake
  // its connect takes 8-15 s, longer than a request may wait for a checkout.
  // So the migration connects with the full connect limit and runs on in the
  // background, while each caller waits only the checkout wait and then gets
  // MemberDatabaseWakingError (a retry notice, not a migration failure); the
  // next request after the wake finds the schema ready.
  schemaReady ??= migrate(pool).catch(() => {
    schemaReady = undefined;
    throw new Error('Member database migration failed');
  });
  await waitThroughWake(schemaReady, MEMBER_CHECKOUT_WAIT_MS);
  return pool;
}
