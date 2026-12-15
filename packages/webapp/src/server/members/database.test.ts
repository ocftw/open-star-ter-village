import { createServer, type Socket } from 'node:net';
import { Client, Pool } from 'pg';
import { GAME_STORE_SEQUELIZE_OPTIONS } from '@/server/persistence/memberStore';
import { MIGRATION_LOCK_KEY } from '@/server/persistence/migrations';
import { startSlowConnectProxy } from '@/server/persistence/slowConnectProxy';
import {
  MEMBER_CHECKOUT_WAIT_MS, MEMBER_POOL_OPTIONS, MemberDatabaseWakingError, memberDatabase, WakeTolerantPool,
} from './database';

const databaseUrl = process.env.TEST_DATABASE_URL;
const testDb = databaseUrl ? test : test.skip;

async function expectRejectionDuringLock(
  locker: Client,
  lock: string,
  operation: () => Promise<unknown>,
  expectedError: object,
) {
  await locker.query('begin');
  let pending: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await locker.query(lock);
    pending = operation();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The database wait did not time out')), 4_000);
    });
    await expect(Promise.race([pending, deadline])).rejects.toMatchObject(expectedError);
  } finally {
    clearTimeout(timer);
    await locker.query('rollback');
    await pending?.catch(() => undefined);
  }
}

testDb('bounds blocked member migrations and session reads, then recovers when locks clear', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, DATABASE_URL: databaseUrl, MATCH_PERSISTENCE: 'member' });
  const locker = new Client({ connectionString: databaseUrl });
  await locker.connect();
  try {
    await expectRejectionDuringLock(locker, `select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`,
      memberDatabase, { message: 'Member database migration failed' });

    const pool = await memberDatabase();
    const readSession = () => pool.query('select 1 from sessions where "sessionToken" = $1', ['missing-session']);
    await expectRejectionDuringLock(locker, 'lock table sessions in access exclusive mode',
      readSession, { code: '57014' });
    await expect(readSession()).resolves.toMatchObject({ rowCount: 0 });
  } finally {
    await locker.end();
    await (await memberDatabase()).end();
    jest.restoreAllMocks();
  }
}, 15_000);

test('sizes the member pool for the 20-connection plan and gives only connecting time to a database wake', () => {
  expect(MEMBER_POOL_OPTIONS).toEqual({
    max: 4,
    connectionTimeoutMillis: 30_000,
    statement_timeout: 2_000,
    query_timeout: 2_500,
  });
  expect(MEMBER_CHECKOUT_WAIT_MS).toBe(3_000);
  // A deploy overlap runs two machines, each with both pools; keep 2 of 20 for an admin session.
  expect(2 * (MEMBER_POOL_OPTIONS.max + GAME_STORE_SEQUELIZE_OPTIONS.pool.max)).toBe(18);
});

test('fails member requests fast while every connect hangs on a waking database', async () => {
  // Accepts TCP connections and never answers: a database still waking.
  const sockets = new Set<Socket>();
  const server = createServer((socket) => { sockets.add(socket); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const pool = new WakeTolerantPool({ connectionString: `postgres://u@127.0.0.1:${port}/db`, ...MEMBER_POOL_OPTIONS }, 200);
  try {
    const started = Date.now();
    // More requests than the pool has connections: the extra ones wait for a
    // pooled client, which pg-pool alone would bound only by the 30 s connect limit.
    const requests = Array.from({ length: MEMBER_POOL_OPTIONS.max + 2 }, () => pool.query('select 1'));
    const results = await Promise.allSettled([...requests, pool.connect()]);
    expect(results.map((result) => result.status === 'rejected' && result.reason instanceof MemberDatabaseWakingError))
      .toEqual(results.map(() => true));
    expect(Date.now() - started).toBeLessThan(1_500);
    // The connects themselves are still in progress, warming the pool.
    expect(pool.totalCount).toBe(MEMBER_POOL_OPTIONS.max);
  } finally {
    sockets.forEach((socket) => socket.destroy());
    await pool.end().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

testDb('a request during a wake fails fast, and the connect it started serves the next request', async () => {
  const proxy = await startSlowConnectProxy(databaseUrl!, 1_500);
  const pool = new WakeTolerantPool({ connectionString: proxy.url, ...MEMBER_POOL_OPTIONS }, 300);
  try {
    const started = Date.now();
    await expect(pool.query('select 1 as ok')).rejects.toBeInstanceOf(MemberDatabaseWakingError);
    expect(Date.now() - started).toBeLessThan(1_000);
    // The connect finishes in the background and its client returns to the pool.
    await new Promise((resolve) => setTimeout(resolve, 1_700));
    expect(pool.idleCount).toBe(1);
    const warm = Date.now();
    await expect(pool.query('select 1 as ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
    expect(Date.now() - warm).toBeLessThan(300);
  } finally {
    await pool.end();
    await proxy.close();
  }
}, 10_000);

testDb('a fresh process asks for a retry during a wake, and its migration still completes for the next request', async () => {
  // The first request of a process runs the migration; this wake (4.5 s) is
  // longer than the checkout wait (3 s).
  const proxy = await startSlowConnectProxy(databaseUrl!, 4_500);
  jest.replaceProperty(process, 'env', { ...process.env, DATABASE_URL: proxy.url, MATCH_PERSISTENCE: 'member' });
  let fresh!: typeof import('./database');
  jest.isolateModules(() => { fresh = jest.requireActual('./database'); });
  try {
    const started = Date.now();
    await expect(fresh.memberDatabase()).rejects.toBeInstanceOf(fresh.MemberDatabaseWakingError);
    expect(Date.now() - started).toBeLessThan(MEMBER_CHECKOUT_WAIT_MS + 1_000);
    // The migration's connect rode out the wake in the background.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const warm = Date.now();
    const pool = await fresh.memberDatabase();
    expect(Date.now() - warm).toBeLessThan(1_000);
    await expect(pool.query('select 1 from users limit 1')).resolves.toBeDefined();
  } finally {
    await (await fresh.memberDatabase().catch(() => undefined))?.end();
    await proxy.close();
    jest.restoreAllMocks();
  }
}, 20_000);

testDb('connects through a slow database wake, then still fails a slow query fast', async () => {
  // The wake (4 s) is longer than the query and statement timeouts (2-2.5 s).
  const proxy = await startSlowConnectProxy(databaseUrl!, 4_000);
  const pool = new Pool({ connectionString: proxy.url, ...MEMBER_POOL_OPTIONS });
  try {
    const started = Date.now();
    await expect(pool.query('select 1 as ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_900);

    const slow = Date.now();
    await expect(pool.query('select pg_sleep(10)')).rejects.toMatchObject({ code: '57014' });
    expect(Date.now() - slow).toBeLessThan(3_000);
  } finally {
    await pool.end();
    await proxy.close();
  }
}, 20_000);
