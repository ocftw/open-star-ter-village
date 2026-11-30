/**
 * plans #14 Phase 1 acceptance (BGIO-P2, BGIO-P3) against a real PostgreSQL.
 * Skipped unless TEST_DATABASE_URL points at a disposable server (a superuser
 * on a local/CI throwaway cluster); each run creates and drops its own
 * database and login role.
 */
import { randomBytes } from 'node:crypto';
import type { Game, Server, State } from 'boardgame.io';
import { Client as BgioClient, LobbyClient } from 'boardgame.io/client';
import { Async } from 'boardgame.io/internal';
import { SocketIO } from 'boardgame.io/multiplayer';
import { Client as PgClient } from 'pg';
import { startGameServer, type RunningGameServer } from '../gameServer';
import { hostIdentity } from './hostToken';
import { MemberPostgresStore, StaleStateError } from './memberStore';
import { issueTestHostToken } from './testHostToken';

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));
jest.setTimeout(60_000);

const BASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = BASE_URL ? describe : describe.skip;

const suffix = randomBytes(4).toString('hex');
const DB_NAME = `osv_p14_${suffix}`;
const APP_ROLE = `osv_p14_app_${suffix}`;
const APP_PASSWORD = randomBytes(18).toString('base64url');
const SECRET = randomBytes(32).toString('base64url');
/** boardgame.io's `Type.ASYNC` (the enum itself is not exported from `boardgame.io/internal`). */
const TYPE_ASYNC = 1;

let appUrl: string;
let admin: PgClient;
const servers: RunningGameServer[] = [];
const clients: { stop(): void }[] = [];

const counter: Game<{ n: number }> = {
  name: 'counter',
  minPlayers: 2,
  maxPlayers: 2,
  setup: () => ({ n: 0 }),
  moves: { bump: ({ G }) => { G.n += 1; } },
};

function withDatabase(url: string, database: string, user?: { name: string; password: string }) {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user) {
    parsed.username = user.name;
    parsed.password = user.password;
  }
  return parsed.toString();
}

const q = async <T extends object = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await admin.query(sql, params)).rows as T[];

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timeout: ${check.toString()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Row count of every table in the public schema, keyed by table name. */
async function tableCounts(): Promise<Record<string, number>> {
  const tables = await q<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`);
  const counts: Record<string, number> = {};
  for (const { table_name } of tables) {
    counts[table_name] = Number((await q<{ n: string }>(`select count(*) as n from "${table_name}"`))[0].n);
  }
  return counts;
}

async function start(statements?: string[]) {
  const running = await startGameServer({
    games: [counter],
    port: 0,
    origins: [],
    env: { MATCH_PERSISTENCE: 'member', DATABASE_URL: appUrl, GAME_SERVER_AUTH_SECRET: SECRET },
    storeOverrides: {
      endGameRetryDelaysMs: [10],
      ...(statements ? { sequelizeOptions: { logging: (sql: string) => { statements.push(sql); } } } : {}),
    },
  });
  servers.push(running);
  const url = `http://localhost:${running.port}`;
  await until(async () => ((await (await fetch(`${url}/health`)).json()) as { persistence: string }).persistence === 'on');
  return { url, lobby: new LobbyClient({ server: url }) };
}

function connect(url: string, matchID: string, playerID: string, credentials: string) {
  const client = BgioClient({ game: counter, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
  client.start();
  clients.push(client);
  return client;
}

const storeFor = (logging?: (sql: string) => void) =>
  new MemberPostgresStore({
    databaseUrl: appUrl,
    resumeWindowHours: 24,
    endGameRetryDelaysMs: [10],
    sequelizeOptions: logging ? { logging } : {},
  });

const asMember = <T>(fn: () => Promise<T>) => hostIdentity.run({ userId: 'member-p14' }, fn);
const rowOf = async (matchID: string) =>
  (await q<{ state_id: number; state: { G: { n: number } }; metadata: unknown; updated_at: Date }>(
    'select state_id, state, metadata, updated_at from matches where match_id = $1', [matchID]))[0];

describeDb('plans #14 Phase 1: wrapped bgio-postgres (real database)', () => {
  beforeAll(async () => {
    const root = new PgClient({ connectionString: BASE_URL });
    await root.connect();
    await root.query(`create database ${DB_NAME}`);
    await root.query(`create role ${APP_ROLE} login password '${APP_PASSWORD}'`);
    await root.end();
    appUrl = withDatabase(BASE_URL!, DB_NAME, { name: APP_ROLE, password: APP_PASSWORD });
    admin = new PgClient({ connectionString: withDatabase(BASE_URL!, DB_NAME) });
    await admin.connect();
    await admin.query(`grant all on schema public to ${APP_ROLE}`);
    // Apply every migration (matches and #531's member tables) before any test counts rows.
    const store = storeFor();
    await store.connect();
    await store.flushAndClose();
  });

  afterAll(async () => {
    await admin?.end();
    if (!BASE_URL) return;
    const root = new PgClient({ connectionString: BASE_URL });
    await root.connect();
    await root.query(`drop database if exists ${DB_NAME} with (force)`);
    await root.query(`drop role if exists ${APP_ROLE}`);
    await root.end();
  });

  beforeEach(() => {
    for (const level of ['warn', 'info', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  });

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.stop());
    await Promise.all(servers.splice(0).map((running) => running.stop(2_000)));
    jest.restoreAllMocks();
  });

  it('BGIO-P2: MemberPostgresStore is a boardgame.io StorageAPI.Async adapter', async () => {
    const store = storeFor();
    expect(store).toBeInstanceOf(Async);
    expect(store.type()).toBe(TYPE_ASYNC);
    await store.flushAndClose();
  });

  it('BGIO-P2: a stale metadata-only write is rejected and leaves the row unchanged', async () => {
    const store = storeFor();
    await store.connect();
    await asMember(() => store.createMatch('p2-meta', { initialState: initial(), metadata: metadata() }));
    await store.setState('p2-meta', { ...initial(), _stateID: 1 });
    await q(`update matches set state_id = 5, metadata = '{"writer":"newer"}'::jsonb where match_id = 'p2-meta'`);
    const before = await rowOf('p2-meta');

    await expect(store.setMetadata('p2-meta', { ...metadata(), setupData: 'stale' } as Server.MatchData))
      .rejects.toBeInstanceOf(StaleStateError);
    expect(await rowOf('p2-meta')).toEqual(before);
    await store.flushAndClose();
  });

  it('BGIO-P2: a stale setState is rejected and leaves the row unchanged', async () => {
    const store = storeFor();
    await store.connect();
    await asMember(() => store.createMatch('p2-stale', { initialState: initial(), metadata: metadata() }));
    await store.setState('p2-stale', { ...initial(), _stateID: 2 });
    await q(`update matches set state_id = 9 where match_id = 'p2-stale'`);
    const before = await rowOf('p2-stale');

    await expect(store.setState('p2-stale', { ...initial(G(3)), _stateID: 3 })).rejects.toBeInstanceOf(StaleStateError);
    expect(await rowOf('p2-stale')).toEqual(before);
    await store.flushAndClose();
  });

  it('BGIO-P2: a retry writing the latest state after skipped versions is accepted', async () => {
    const store = storeFor();
    await store.connect();
    await asMember(() => store.createMatch('p2-skip', { initialState: initial(), metadata: metadata() }));
    await store.setState('p2-skip', { ...initial(G(1)), _stateID: 1 });
    await store.setState('p2-skip', { ...initial(G(7)), _stateID: 7 });
    const row = await rowOf('p2-skip');
    expect(row.state_id).toBe(7);
    expect(row.state.G.n).toBe(7);
    await store.flushAndClose();
  });

  it('BGIO-P2: N moves over HTTP and socket apply once each, with no lease or owner query and no match_leases table', async () => {
    const N = 5;
    const statements: string[] = [];
    const { url, lobby } = await start(statements);
    const token = await issueTestHostToken(new TextEncoder().encode(SECRET), { sub: 'member-p2' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const { playerCredentials } = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice' });
    await lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Bob' });
    const alice = connect(url, matchID, '0', playerCredentials);
    await until(() => Boolean(alice.getState()?.isConnected));

    for (let move = 1; move <= N; move += 1) {
      alice.moves.bump();
      await until(() => alice.getState()?.G.n === move);
    }
    await until(async () => (await rowOf(matchID))?.state_id === N);
    // Let any duplicate write land before asserting it did not happen.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const row = await rowOf(matchID);
    expect(row.state_id).toBe(N);
    expect(row.state.G.n).toBe(N);
    expect(alice.getState()!.G.n).toBe(N);

    expect(statements.length).toBeGreaterThan(0);
    expect(statements.some((sql) => /for update/i.test(sql))).toBe(true);
    expect(statements.join('\n')).not.toMatch(/lease|owner/i);
    expect(await q(`select 1 from information_schema.tables where table_name = 'match_leases'`)).toEqual([]);
  });

  it('BGIO-P3: a guest createMatch, joins and moves over the HTTP lobby change no table in the public schema', async () => {
    const { url, lobby } = await start();
    const before = await tableCounts();
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['matches', 'users', 'accounts', 'sessions', 'verification_token']));

    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 });
    const a = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Guest A' });
    const b = await lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Guest B' });
    const guestA = connect(url, matchID, '0', a.playerCredentials);
    const guestB = connect(url, matchID, '1', b.playerCredentials);
    await until(() => Boolean(guestA.getState()?.isConnected && guestB.getState()?.isConnected));
    guestA.moves.bump();
    guestA.events.endTurn!();
    await until(() => guestB.getState()?.ctx.currentPlayer === '1');
    guestB.moves.bump();
    await until(() => guestA.getState()?.G.n === 2);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(await tableCounts()).toEqual(before);
    expect(await q('select 1 from matches where match_id = $1', [matchID])).toEqual([]);
  });

  it('BGIO-P3: a member createMatch over the HTTP lobby creates exactly one matches row and changes no other table', async () => {
    const { lobby } = await start();
    const before = await tableCounts();
    const token = await issueTestHostToken(new TextEncoder().encode(SECRET), { sub: 'member-p3' });

    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });

    expect(await tableCounts()).toEqual({ ...before, matches: before.matches + 1 });
    expect(await q('select host_user_id from matches where match_id = $1', [matchID])).toEqual([{ host_user_id: 'member-p3' }]);
  });
});

function G(n: number) {
  return { n };
}

function initial(g = G(0)): State {
  return {
    G: g,
    ctx: { numPlayers: 2, turn: 1, currentPlayer: '0', playOrder: ['0', '1'], playOrderPos: 0, phase: null, activePlayers: null },
    plugins: {},
    _undo: [],
    _redo: [],
    _stateID: 0,
  } as unknown as State;
}

function metadata(): Server.MatchData {
  return {
    gameName: 'counter',
    players: { 0: { id: 0, name: 'Alice' }, 1: { id: 1 } },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as Server.MatchData;
}
