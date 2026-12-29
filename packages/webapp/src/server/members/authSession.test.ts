/**
 * The real Auth.js session path (next-auth `auth()` -> @auth/core's session
 * action -> `memberAdapter` -> pg-adapter) with the member pool's checkout
 * timing out as it does while the database wakes.
 */
import { createServer, type Socket } from 'node:net';
import { cookies, headers } from 'next/headers';
import { AuthError } from 'next-auth';
import type { Pool } from 'pg';
import { currentMember, memberErrorType } from './auth';
import { MEMBER_POOL_OPTIONS, MemberDatabaseWakingError, memberDatabase, WakeTolerantPool } from './database';

jest.mock('next/headers', () => ({ cookies: jest.fn(), headers: jest.fn() }));
jest.mock('./providers', () => ({ memberProviders: () => [] }));
jest.mock('./database', () => ({ ...jest.requireActual('./database'), memberDatabase: jest.fn() }));

const SESSION_TOKEN = 'opaque-session-token';
// next-auth assumes https without x-forwarded-proto, as in production.
const COOKIE = '__Secure-authjs.session-token';

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test', DATABASE_URL: 'configured', AUTH_SECRET: 'test-secret-test-secret-test-secret', AUTH_TRUST_HOST: 'true',
  });
  jest.mocked(cookies).mockReturnValue({
    get: (name: string) => name === COOKIE ? { name, value: SESSION_TOKEN } : undefined,
  } as ReturnType<typeof cookies>);
  jest.mocked(headers).mockReturnValue(new Headers({
    cookie: `${COOKIE}=${SESSION_TOKEN}`, host: 'localhost:3000',
  }) as unknown as ReturnType<typeof headers>);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

/** A pool answering pg-adapter's two session queries. */
function poolWith(rows: { sessions: object[]; users: object[] }): Pool {
  return {
    query: jest.fn(async (sql: string) => {
      const found = sql.includes('from sessions') ? rows.sessions : sql.includes('from users') ? rows.users : [];
      return { rows: found, rowCount: found.length };
    }),
  } as unknown as Pool;
}

test('a session lookup that times out while the database wakes throws instead of reading as signed out', async () => {
  // A TCP server that accepts and never answers: every connect hangs, as during a wake.
  const sockets = new Set<Socket>();
  const server = createServer((socket) => { sockets.add(socket); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const pool = new WakeTolerantPool({ connectionString: `postgres://u@127.0.0.1:${port}/db`, ...MEMBER_POOL_OPTIONS, connectionTimeoutMillis: 1_000 }, 100);
  pool.on('error', () => undefined);
  jest.mocked(memberDatabase).mockResolvedValue(pool);
  try {
    await expect(currentMember()).rejects.toBeInstanceOf(MemberDatabaseWakingError);
  } finally {
    sockets.forEach((socket) => socket.destroy());
    await pool.end().catch(() => undefined);
    await new Promise((resolve) => server.close(resolve));
  }
}, 10_000);

test('a token with no stored session is still signed out (no error)', async () => {
  jest.mocked(memberDatabase).mockResolvedValue(poolWith({ sessions: [], users: [] }));
  await expect(currentMember()).resolves.toBeUndefined();
});

test('a stored session resolves to its member', async () => {
  jest.mocked(memberDatabase).mockResolvedValue(poolWith({
    sessions: [{ sessionToken: SESSION_TOKEN, userId: 'u1', expires: new Date(Date.now() + 86_400_000) }],
    users: [{ id: 'u1', nickname: 'Host', email: null, emailVerified: null }],
  }));
  await expect(currentMember()).resolves.toEqual({ id: 'u1', nickname: 'Host' });
});

test('a failed session refresh (updateSession) throws too, instead of signing the member out', async () => {
  const pool = poolWith({
    // Due for its sliding-expiry refresh, so Auth.js writes it back.
    sessions: [{ sessionToken: SESSION_TOKEN, userId: 'u1', expires: new Date(Date.now() + 86_400_000) }],
    users: [{ id: 'u1', nickname: 'Host', email: null, emailVerified: null }],
  });
  const read = jest.mocked(pool.query).getMockImplementation()!;
  jest.mocked(pool.query).mockImplementation((async (sql: string) => {
    if (/^\s*update sessions/i.test(sql)) throw new MemberDatabaseWakingError();
    return (read as (sql: string) => unknown)(sql);
  }) as never);
  jest.mocked(memberDatabase).mockResolvedValue(pool);
  await expect(currentMember()).rejects.toBeInstanceOf(MemberDatabaseWakingError);
});

test('labels an Auth.js error by its stable type, not its minified class name or message', () => {
  class v extends AuthError { static type = 'InvalidCheck' as const; }
  const error = new v('private detail');
  error.name = 'v';
  expect(memberErrorType(error)).toBe('InvalidCheck');
  expect(memberErrorType(new MemberDatabaseWakingError())).toBe('MemberDatabaseWakingError');
  expect(memberErrorType('private detail')).toBe('Unknown');
});
