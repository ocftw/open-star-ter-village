/**
 * plans #14 Phase 1 acceptance (BGIO-P2, BGIO-P3) against a real PostgreSQL.
 * Skipped unless TEST_DATABASE_URL points at a disposable server (a superuser
 * on a local/CI throwaway cluster); each run creates and drops its own
 * database and login role.
 */
import { randomBytes } from 'node:crypto';
import type { Game, LogEntry, Server, State } from 'boardgame.io';
import { INVALID_MOVE } from 'boardgame.io/core';
import { Client as BgioClient, LobbyClient } from 'boardgame.io/client';
import { Async } from 'boardgame.io/internal';
import { SocketIO } from 'boardgame.io/multiplayer';
import { Client as PgClient } from 'pg';
import { startGameServer, type RunningGameServer } from '../gameServer';
import { REMATCH_HOST_CHANGE, type RematchMetadata } from '../rematch';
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
  moves: {
    bump: ({ G }) => { G.n += 1; },
    // Server-only, so the client sends it instead of rejecting it locally.
    nope: { move: () => INVALID_MOVE, client: false },
  },
};

/** One SQL statement as Sequelize logs it, with its bind parameters. */
interface Statement { sql: string; bind?: unknown[] }
const isDataChange = ({ sql }: Statement) => /^Executing \([^)]*\):\s*(insert|update|delete|merge)\b/i.test(sql);
const isMatchesUpdate = ({ sql }: Statement) => /^Executing \([^)]*\):\s*update matches set host_user_id/i.test(sql);
/** `state_id` bound by the store's `update matches` statement (6th parameter). */
const boundStateID = ({ bind }: Statement) => Number(bind?.[5]);
const logInto = (statements: Statement[]) =>
  // Sequelize passes the query options (including `bind`) as the second argument.
  ((sql: string, options?: { bind?: unknown[] }) => { statements.push({ sql, bind: options?.bind }); }) as (sql: string) => void;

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

async function start(statements?: Statement[]) {
  const running = await startGameServer({
    games: [counter],
    port: 0,
    origins: [],
    env: { MATCH_PERSISTENCE: 'member', DATABASE_URL: appUrl, GAME_SERVER_AUTH_SECRET: SECRET },
    storeOverrides: {
      endGameRetryDelaysMs: [10],
      ...(statements ? { sequelizeOptions: { logging: logInto(statements) } } : {}),
    },
  });
  servers.push(running);
  const url = `http://localhost:${running.port}`;
  await until(async () => ((await (await fetch(`${url}/health`)).json()) as { persistence: string }).persistence === 'on');
  return { running, url, lobby: new LobbyClient({ server: url }) };
}

/** Stop a server and wait for its in-flight work and final writes (explicit drain). */
async function drain(running: RunningGameServer) {
  servers.splice(servers.indexOf(running), 1);
  clients.splice(0).forEach((client) => client.stop());
  await running.stop(4_000);
}

function connect(url: string, matchID: string, playerID: string, credentials: string) {
  const client = BgioClient({ game: counter, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
  client.start();
  clients.push(client);
  return client;
}

const storeFor = (statements?: Statement[]) =>
  new MemberPostgresStore({
    databaseUrl: appUrl,
    resumeWindowHours: 24,
    endGameRetryDelaysMs: [10],
    sequelizeOptions: statements ? { logging: logInto(statements) } : {},
  });

const asMember = <T>(fn: () => Promise<T>) => hostIdentity.run({ userId: 'member-p14' }, fn);
const rowOf = async (matchID: string) =>
  (await q<{ state_id: number; state: { G: { n: number } }; metadata: unknown; host_user_id: string; updated_at: Date }>(
    'select state_id, state, metadata, host_user_id, updated_at from matches where match_id = $1', [matchID]))[0];
const memberToken = (sub: string) => issueTestHostToken(new TextEncoder().encode(SECRET), { sub });
const deltalog = (type: string) => [{ action: { type: 'MAKE_MOVE', payload: { type, args: [] } }, _stateID: 0, turn: 1, phase: '' }] as unknown as LogEntry[];

/** A member match with both seats joined and connected; resolves once the row records both connections. */
async function memberMatch(url: string, lobby: LobbyClient, sub: string) {
  const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${await memberToken(sub)}` } });
  const a = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice' });
  const b = await lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Bob' });
  const alice = connect(url, matchID, '0', a.playerCredentials);
  const bob = connect(url, matchID, '1', b.playerCredentials);
  await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
  await until(async () => {
    const players = ((await rowOf(matchID))?.metadata as Server.MatchData | undefined)?.players;
    return Boolean(players?.[0]?.isConnected && players?.[1]?.isConnected);
  });
  return { matchID, alice, bob };
}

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
    // #452 v3: matches.host_user_id references users(id), so every member host needs a users row.
    await admin.query(`insert into users (id, nickname) select unnest($1::text[]), 'Host'`,
      [['member-p14', 'member-p2', 'member-p2-invalid', 'member-p3']]);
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

  it('BGIO-P2: an equal-_stateID setState with a different payload and a deltalog leaves state, log and row unchanged', async () => {
    const statements: Statement[] = [];
    const store = storeFor(statements);
    await store.connect();
    await asMember(() => store.createMatch('p2-equal', { initialState: initial(), metadata: metadata() }));
    await store.setState('p2-equal', { ...initial(G(1)), _stateID: 1 }, deltalog('bump'));
    const before = await rowOf('p2-equal');
    statements.length = 0;

    // What boardgame.io's Master sends for an invalid move: same _stateID, error-only state.
    await store.setState('p2-equal', { ...initial(G(99)), _stateID: 1 }, deltalog('nope'));

    expect(statements).toEqual([]);
    expect(await rowOf('p2-equal')).toEqual(before);
    const { state, log } = await store.fetch('p2-equal', { state: true, log: true });
    expect(state.G).toEqual(G(1));
    expect(log.map((entry) => entry.action.payload.type)).toEqual(['bump']);
    await store.flushAndClose();
  });

  it('BGIO-P2: a rematch guest-host change does not delete a newer row and is rejected as stale', async () => {
    const statements: Statement[] = [];
    const store = storeFor(statements);
    await store.connect();
    await asMember(() => store.createMatch('p2-host', { initialState: initial(), metadata: metadata() }));
    await store.setState('p2-host', { ...initial(G(1)), _stateID: 1 });
    await q(`update matches set state_id = 3, state = jsonb_set(state, '{_stateID}', '3') where match_id = 'p2-host'`);
    const before = await rowOf('p2-host');
    statements.length = 0;

    const promote = { ...metadata(), [REMATCH_HOST_CHANGE]: { userId: undefined } } as RematchMetadata;
    await expect(store.setMetadata('p2-host', promote)).rejects.toBeInstanceOf(StaleStateError);

    expect(await rowOf('p2-host')).toEqual(before);
    expect(statements.some((s) => /delete from matches where match_id = \$1 and state_id <= \$2/i.test(s.sql))).toBe(false);
    // The diverged copy (and its host change) left memory: the next lookup reloads the newer row.
    expect(store.hostUserId('p2-host')).toBeUndefined();
    expect((await store.fetch('p2-host', { state: true })).state._stateID).toBe(3);
    expect(store.hostUserId('p2-host')).toBe('member-p14');
    await store.flushAndClose();
  });

  it('BGIO-P2: a rematch guest-host change deletes the row when it is not newer', async () => {
    const statements: Statement[] = [];
    const store = storeFor(statements);
    await store.connect();
    await asMember(() => store.createMatch('p2-host-ok', { initialState: initial(), metadata: metadata() }));
    await store.setState('p2-host-ok', { ...initial(G(1)), _stateID: 1 });

    await store.setMetadata('p2-host-ok', { ...metadata(), [REMATCH_HOST_CHANGE]: { userId: undefined } } as RematchMetadata);

    expect(await rowOf('p2-host-ok')).toBeUndefined();
    expect(statements.filter(isDataChange).map((s) => s.sql.replace(/^Executing \([^)]*\):\s*/, '')))
      .toContainEqual(expect.stringMatching(/^delete from matches where match_id = \$1 and state_id <= \$2/));
    expect(store.hostUserId('p2-host-ok')).toBeUndefined();
    await store.flushAndClose();
  });

  it('BGIO-P2: N moves over HTTP and socket commit versions 1..N once each, with no lease, owner or advisory lock and no match_leases table', async () => {
    const N = 5;
    const statements: Statement[] = [];
    const { running, url, lobby } = await start(statements);
    const { matchID, alice, bob } = await memberMatch(url, lobby, 'member-p2');
    // The row can show both seats connected while the second connect's own
    // metadata write is still queued (the first write serialized the shared
    // players object late): let it land before the gameplay window opens.
    await until(() => running.persistence.store!.unsavedMatchIDs().length === 0);
    // Gameplay window only: startup (migrations take an advisory lock), create, joins and connects are excluded.
    statements.length = 0;

    for (let move = 1; move <= N; move += 1) {
      alice.moves.bump();
      // Bob is not optimistic for Alice's move: he sees version `move` only after the server saved and broadcast it.
      await until(() => bob.getState()?._stateID === move && bob.getState()?.G.n === move);
      expect((await rowOf(matchID)).state_id).toBe(move);
    }
    const gameplay = statements.splice(0);

    const committed = gameplay.filter(isMatchesUpdate).map(boundStateID);
    expect(committed).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(gameplay.some((s) => /for update/i.test(s.sql))).toBe(true);
    const gameplaySql = gameplay.map((s) => s.sql).join('\n');
    expect(gameplaySql).not.toMatch(/pg_advisory|advisory/i);
    expect(gameplaySql).not.toMatch(/lease|owner/i);

    // Drain: stop the server, then check nothing wrote another version (disconnects may rewrite metadata at N).
    await drain(running);
    expect(statements.filter(isMatchesUpdate).map(boundStateID).filter((id) => id !== N)).toEqual([]);
    const row = await rowOf(matchID);
    expect(row.state_id).toBe(N);
    expect(row.state.G.n).toBe(N);
    expect(await q(`select 1 from information_schema.tables where table_name = 'match_leases'`)).toEqual([]);
  });

  it('BGIO-P2: an invalid move over the socket leaves the stored row unchanged', async () => {
    const statements: Statement[] = [];
    const { running, url, lobby } = await start(statements);
    const { matchID, alice, bob } = await memberMatch(url, lobby, 'member-p2-invalid');
    alice.moves.bump();
    await until(() => bob.getState()?._stateID === 1);
    await until(async () => (await rowOf(matchID))?.state_id === 1);
    const before = await rowOf(matchID);
    const setState = jest.spyOn(MemberPostgresStore.prototype, 'setState');
    statements.length = 0;

    alice.moves.nope();
    // Master re-sends the current _stateID for the rejected move.
    await until(() => setState.mock.calls.some(([id, state]) => id === matchID && state._stateID === 1));
    await Promise.all(setState.mock.results.map((result) => result.value));

    // Master still writes metadata (updatedAt) for the rejected move; that is a
    // metadata-only write at the same version, so only state_id and state are checked.
    expect(statements.filter(isDataChange).filter((s) => !isMatchesUpdate(s) || boundStateID(s) !== 1)).toEqual([]);
    const after = await rowOf(matchID);
    expect(after.state_id).toBe(before.state_id);
    expect(after.state).toEqual(before.state);
    await drain(running);
    expect(await rowOf(matchID)).toMatchObject({ state_id: before.state_id, state: before.state });
  });

  it('BGIO-P3: a guest createMatch, joins and moves over the HTTP lobby change no table in the public schema', async () => {
    const statements: Statement[] = [];
    const { running, url, lobby } = await start(statements);
    const before = await tableCounts();
    statements.length = 0;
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
    // Drain: stop the server so any deferred write (including disconnects) has happened.
    await drain(running);

    expect(statements.filter(isDataChange).map((s) => s.sql)).toEqual([]);
    expect(await tableCounts()).toEqual(before);
    expect(await q('select 1 from matches where match_id = $1', [matchID])).toEqual([]);
  });

  it('BGIO-P3: a member createMatch over the HTTP lobby creates exactly one matches row and changes no other table', async () => {
    const { lobby } = await start();
    const before = await tableCounts();
    const token = await memberToken('member-p3');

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
