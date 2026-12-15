import { Client, Pool } from 'pg';
import { MIGRATION_LOCK_KEY } from '@/server/persistence/migrations';
import { startSlowConnectProxy } from '@/server/persistence/slowConnectProxy';
import { MEMBER_POOL_OPTIONS, memberDatabase } from './database';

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
    max: 5,
    connectionTimeoutMillis: 30_000,
    statement_timeout: 2_000,
    query_timeout: 2_500,
  });
});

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
