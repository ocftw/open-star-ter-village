/**
 * Real-PostgreSQL integration tests. Skipped unless TEST_DATABASE_URL points
 * at a disposable server (a superuser on a local/CI throwaway cluster); each
 * run creates and drops its own database and login role.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Game, Server, State } from 'boardgame.io';
import { Client as BgioClient, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import * as Sentry from '@sentry/node';
import { PostgresStore } from 'bgio-postgres';
import { Client as PgClient } from 'pg';
import { GAME_VERSION } from '@/game/gameVersion';
import { summarizeResult } from '@/game/core/summarizeResult';
import { startGameServer, type RunningGameServer } from '../gameServer';
import { applyMigrations, MIGRATIONS } from './migrations';
import { storedCredential } from './seatCredential';
import { seatCredentialHash } from './seatsSql';
import { hostIdentity } from './hostToken';
import { MemberPostgresStore, StaleStateError } from './memberStore';
import { issueTestHostToken } from './testHostToken';
import { MATCH_HISTORY_SQL, ONGOING_SEATS_SQL } from '../members/memberMatches';
import { startSlowConnectProxy } from './slowConnectProxy';

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));
jest.setTimeout(60_000);

const BASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = BASE_URL ? describe : describe.skip;

const suffix = randomBytes(4).toString('hex');
const DB_NAME = `osv_it_${suffix}`;
const APP_ROLE = `osv_app_${suffix}`;
const APP_PASSWORD = randomBytes(18).toString('base64url');
const SECRET = randomBytes(32).toString('base64url');
const SEAT_SENTINEL = 'seat-sentinel';

let adminUrl: string;
let appUrl: string;
let admin: PgClient;
const servers: RunningGameServer[] = [];
const clients: { stop(): void }[] = [];
let logs: string[] = [];

const counter: Game<{ n: number }> = {
  name: 'counter',
  minPlayers: 2,
  maxPlayers: 4,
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

const memberEnv = (extra: Record<string, string> = {}) => ({
  MATCH_PERSISTENCE: 'member',
  DATABASE_URL: appUrl,
  GAME_SERVER_AUTH_SECRET: SECRET,
  ...extra,
});

async function start(env: Record<string, string | undefined>) {
  const running = await startGameServer({
    games: [counter],
    port: 0,
    origins: [],
    env,
    storeOverrides: { endGameRetryDelaysMs: [10], backgroundRetryMs: 100, backgroundRetryMaxMs: 200 },
  });
  servers.push(running);
  const url = `http://localhost:${running.port}`;
  return { running, url, lobby: new LobbyClient({ server: url }) };
}

function connect(url: string, matchID: string, playerID: string, credentials: string) {
  const client = BgioClient({ game: counter, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
  client.start();
  clients.push(client);
  return client;
}

async function memberMatch(lobby: LobbyClient, sub = 'member-1') {
  const token = await issueTestHostToken(new TextEncoder().encode(SECRET), { sub });
  const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
  const a = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice', data: { note: SEAT_SENTINEL } });
  const b = await lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Bob' });
  return { matchID, credA: a.playerCredentials, credB: b.playerCredentials };
}

const health = async (url: string) => ((await (await fetch(`${url}/health`)).json()) as { persistence: string }).persistence;
const storeFor = (resumeWindowHours = 24, logging?: (sql: string) => void) =>
  new MemberPostgresStore({
    databaseUrl: appUrl,
    resumeWindowHours,
    endGameRetryDelaysMs: [10],
    sequelizeOptions: logging ? { logging } : {},
  });

describeDb('PostgreSQL persistence (real database)', () => {
  beforeAll(async () => {
    adminUrl = BASE_URL!;
    const root = new PgClient({ connectionString: adminUrl });
    await root.connect();
    await root.query(`create database ${DB_NAME}`);
    await root.query(`create role ${APP_ROLE} login password '${APP_PASSWORD}'`);
    await root.end();
    adminUrl = withDatabase(BASE_URL!, DB_NAME);
    appUrl = withDatabase(BASE_URL!, DB_NAME, { name: APP_ROLE, password: APP_PASSWORD });
    admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`grant all on schema public to ${APP_ROLE}`);
    const legacy = new PgClient({ connectionString: appUrl });
    await legacy.connect();
    try {
      await legacy.query('create table osv_schema_migrations (id text primary key, applied_at timestamptz not null default now())');
      for (const migration of MIGRATIONS.slice(0, 2)) {
        await legacy.query(migration.sql);
        await legacy.query('insert into osv_schema_migrations (id) values ($1)', [migration.id]);
      }
      await legacy.query(`insert into matches
        (match_id, game_name, game_version, host_user_id, state, initial_state, metadata, state_id)
        values ('legacy-orphan', 'counter', $1, 'no-user-row', $2, $2, $3, 0)`,
      [GAME_VERSION, initial(), metadata()]);
      await legacy.query(`insert into users (id, contact_email, nickname)
        values ('member-1', 'private-contact@example.test', 'Alice'), ('member-2', null, 'Bob'),
               ('member-3', null, 'Chris'), ('member-4', null, 'Dora')`);
    } finally {
      await legacy.end();
    }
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
    logs = [];
    jest.mocked(Sentry.captureException).mockClear();
    for (const level of ['warn', 'info', 'error', 'log'] as const) {
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(JSON.stringify(args)); });
    }
  });

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.stop());
    await Promise.all(servers.splice(0).map((running) => running.stop(2_000)));
    await q(`grant select, insert, update, delete on all tables in schema public to ${APP_ROLE}`).catch(() => undefined);
    jest.restoreAllMocks();
  });

  function expectNoSecrets() {
    const everything = logs.join('\n') + JSON.stringify(jest.mocked(Sentry.captureException).mock.calls);
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(APP_PASSWORD);
    expect(everything).not.toContain(SEAT_SENTINEL);
  }

  it('migrates idempotently to the accepted schema, with no match_leases table (DB-A3, DB-C1)', async () => {
    const first = storeFor();
    await first.connect();
    await first.flushAndClose();
    const second = storeFor();
    await second.connect();
    await second.flushAndClose();
    expect(await q('select id from osv_schema_migrations order by id')).toEqual([
      { id: '0001_matches' }, { id: '0002_member_accounts' }, { id: '0003_match_seats' },
      { id: '0004_match_seat_credential_hash' }, { id: '0005_match_log_and_hashed_credentials' }, { id: '0006_keep_finished_match_seats' },
    ]);

    const columns = await q<{ column_name: string; data_type: string; is_nullable: string }>(
      `select column_name, data_type, is_nullable from information_schema.columns
        where table_name = 'matches' order by ordinal_position`);
    expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable])).toEqual([
      ['match_id', 'text', 'NO'],
      ['game_name', 'text', 'NO'],
      ['game_version', 'text', 'NO'],
      ['host_user_id', 'text', 'NO'],
      ['state', 'jsonb', 'NO'],
      ['initial_state', 'jsonb', 'NO'],
      ['metadata', 'jsonb', 'NO'],
      ['result', 'jsonb', 'YES'],
      ['state_id', 'integer', 'NO'],
      ['is_gameover', 'boolean', 'NO'],
      ['abandoned_at', 'timestamp with time zone', 'YES'],
      ['created_at', 'timestamp with time zone', 'NO'],
      ['updated_at', 'timestamp with time zone', 'NO'],
      ['log', 'jsonb', 'NO'],
    ]);
    expect((await q<{ reloptions: string[] }>(`select reloptions from pg_class where relname = 'matches'`))[0].reloptions)
      .toEqual(['fillfactor=70']);
    const indexes = Object.fromEntries((await q<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes where tablename = 'matches'`)).map((i) => [i.indexname, i.indexdef]));
    expect(indexes.matches_active_idx).toMatch(/\(game_name\) WHERE \(is_gameover = false\)/);
    expect(indexes.matches_host_idx).toMatch(/\(host_user_id, created_at\)/);
    expect(await q(`select 1 from information_schema.tables where table_name = 'match_leases'`)).toEqual([]);
  });

  it('preserves legacy orphan snapshots and checks new host IDs and cascading seat links', async () => {
    expect(await q("select convalidated from pg_constraint where conname = 'matches_host_user_fk'"))
      .toEqual([{ convalidated: false }]);
    expect(await q("select host_user_id, state_id from matches where match_id = 'legacy-orphan'"))
      .toEqual([{ host_user_id: 'no-user-row', state_id: 0 }]);
    await q("update matches set state_id = 1 where match_id = 'legacy-orphan'");
    await expect(q("update matches set host_user_id = 'another-orphan' where match_id = 'legacy-orphan'"))
      .rejects.toMatchObject({ code: '23503' });
    const { lobby } = await start(memberEnv());
    const { matchID } = await memberMatch(lobby);
    await q("insert into match_seats (match_id, player_id, user_id) values ($1, '0', 'member-1')", [matchID]);
    await expect(q("insert into match_seats (match_id, player_id, user_id) values ($1, '1', 'member-1')", [matchID]))
      .rejects.toMatchObject({ code: '23505' });
    await expect(q("insert into match_seats (match_id, player_id, user_id) values ($1, '1', 'no-user-row')", [matchID]))
      .rejects.toMatchObject({ code: '23503' });
    await q('delete from matches where match_id = $1', [matchID]);
    expect(await q('select 1 from match_seats where match_id = $1', [matchID])).toEqual([]);
  });

  it('waits out a slow database wake when connecting, then fails a slow query fast', async () => {
    // 6 s: longer than the old 3 s connect and 5 s pool-acquire limits.
    const proxy = await startSlowConnectProxy(appUrl, 6_000);
    const store = new MemberPostgresStore({ databaseUrl: proxy.url, resumeWindowHours: 24 });
    try {
      await store.connect();
      expect(store.status()).toBe('on');
      const slow = Date.now();
      // query_timeout and statement_timeout are both 5 s; whichever fires first is fine.
      await expect(store.sequelize.query('select pg_sleep(10)')).rejects.toThrow();
      expect(Date.now() - slow).toBeLessThan(6_500);
    } finally {
      await store.flushAndClose();
      await proxy.close();
    }
  }, 30_000);

  const bearer = async (sub: string, claims = {}) => ({
    Authorization: `Bearer ${await issueTestHostToken(new TextEncoder().encode(SECRET), { sub, ...claims })}`,
  });
  const post = (url: string, body: object, headers = {}) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const links = (id: string) => q('select player_id, user_id from match_seats where match_id = $1 order by player_id', [id]);

  it('atomically seats members, rejects concurrent second seats, and replays only the same join request', async () => {
    const { lobby, url } = await start(memberEnv());
    const headers = await bearer('member-1');
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 4 }, { headers });
    const match = `${url}/games/counter/${matchID}`;
    const hostBody = { playerID: '0', playerName: 'Alice', joinRequestID: randomUUID() };
    const host = await post(`${match}/join`, hostBody, headers);
    expect(host.status).toBe(200);
    const hostSeat = await host.json();
    const replay = await post(`${match}/join`, hostBody, headers);
    expect(replay.status).toBe(200);
    const replaySeat = await replay.json();
    expect(replaySeat.playerID).toBe('0');
    expect(replaySeat.playerCredentials === hostSeat.playerCredentials).toBe(true);
    expect((await post(`${match}/join`, { ...hostBody, joinRequestID: randomUUID() }, headers)).status).toBe(409);
    const expired = await bearer('member-2', { expiresInSeconds: -60 });
    expect((await post(`${match}/join`, { playerID: '1', playerName: 'Bob' }, expired)).status).toBe(401);

    const otherHeaders = await bearer('member-2');
    const attempts = await Promise.all(['1', '2'].map((playerID) =>
      post(`${match}/join`, { playerID, playerName: 'Bob', joinRequestID: randomUUID() }, otherHeaders)));
    expect(attempts.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ persistence: 'on' });
    const otherSeat = await attempts.find((res) => res.ok)!.json();
    expect(await attempts.find((res) => !res.ok)!.text()).toContain('already has a seat');
    expect(await links(matchID)).toEqual([
      { player_id: '0', user_id: 'member-1' }, { player_id: otherSeat.playerID, user_id: 'member-2' },
    ]);
    const losingSeat = otherSeat.playerID === '1' ? '2' : '1';
    const candidate = { playerID: losingSeat, playerName: 'Chris', joinRequestID: randomUUID() };
    const candidateHeaders = await bearer('member-3');
    // Deny the real INSERT after the match snapshot UPDATE has succeeded.
    await q(`revoke insert on match_seats from ${APP_ROLE}`);
    try {
      expect((await post(`${match}/join`, candidate, candidateHeaders)).status).toBe(503);
      expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ persistence: 'degraded' });
      expect((await lobby.getMatch('counter', matchID)).players[Number(losingSeat)].name).toBeUndefined();
      expect(await q("select metadata->'players'->$2->>'name' as name from matches where match_id = $1",
        [matchID, losingSeat])).toEqual([{ name: null }]);
      expect(await links(matchID)).toHaveLength(2);
      expect((await post(`${match}/join`, { playerID: '3', playerName: 'Guest' })).status).toBe(200);
      expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ persistence: 'degraded' });
    } finally {
      await q(`grant insert on match_seats to ${APP_ROLE}`);
    }
    const recovered = await post(`${match}/join`, candidate, candidateHeaders);
    expect(recovered.status).toBe(200);
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ persistence: 'on' });
    expect((await lobby.getMatch('counter', matchID)).players[Number(losingSeat)].name).toBe('Chris');
    expect(await links(matchID)).toHaveLength(3);
    const { playerCredentials } = await recovered.json();
    await lobby.leaveMatch('counter', matchID, { playerID: losingSeat, credentials: playerCredentials });
    expect(await links(matchID)).toHaveLength(2);
    expect((await post(`${match}/join`, { playerID: losingSeat, playerName: 'Guest' })).status).toBe(200);
    expect(await links(matchID)).toHaveLength(2);

    const guest = await lobby.createMatch('counter', { numPlayers: 2 });
    expect((await post(`${url}/games/counter/${guest.matchID}/join`, hostBody, headers)).status).toBe(200);
    expect(await links(guest.matchID)).toEqual([]);
    expect(await q('select 1 from matches where match_id = $1', [guest.matchID])).toEqual([]);
  });

  it('replays a member join after a restart only while the seat keeps the credential the link was made for', async () => {
    const first = await start(memberEnv());
    const headers = await bearer('member-1');
    const { matchID } = await first.lobby.createMatch('counter', { numPlayers: 3 }, { headers });
    const hostBody = { playerID: '0', playerName: 'Alice', joinRequestID: randomUUID() };
    const host = await (await post(`${first.url}/games/counter/${matchID}/join`, hostBody, headers)).json();
    expect(await q('select credential_hash from match_seats where match_id = $1', [matchID]))
      .toEqual([{ credential_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(JSON.stringify(await q('select * from match_seats where match_id = $1', [matchID])))
      .not.toContain(host.playerCredentials);
    expect(await first.running.stop(2_000)).toBe(true);

    // The restarted server reloads the match from PostgreSQL: the response
    // was lost, so the same join request recovers the same seat.
    const second = await start(memberEnv());
    const match = `${second.url}/games/counter/${matchID}`;
    const replay = await post(`${match}/join`, hostBody, headers);
    expect(replay.status).toBe(200);
    const replaySeat = await replay.json();
    expect(replaySeat.playerID).toBe('0');
    // Only a hash of the credential survived the restart: the seat gets a new one.
    expect(replaySeat.playerCredentials).toEqual(expect.any(String));
    expect(replaySeat.playerCredentials === host.playerCredentials).toBe(false);
    expect(JSON.stringify(await q('select metadata from matches where match_id = $1', [matchID]))).not.toContain(replaySeat.playerCredentials);
    // The same join request still proves the seat if this response is lost too.
    expect((await post(`${match}/join`, hostBody, headers)).status).toBe(200);
    expect((await post(`${match}/join`, { ...hostBody, joinRequestID: randomUUID() }, headers)).status).toBe(409);
  });

  it('allows the token-unavailable fallback only in a guest-hosted match', async () => {
    const { lobby, url } = await start(memberEnv());
    const headers = await bearer('member-1');
    const member = await lobby.createMatch('counter', { numPlayers: 2 }, { headers });
    const guest = await lobby.createMatch('counter', { numPlayers: 2 });
    const guestJoin = { 'X-OSV-Guest-Join': '1' };
    const body = { playerID: '1', playerName: 'Joining member' };
    expect((await post(`${url}/games/counter/${member.matchID}/join`, body, guestJoin)).status).toBe(401);
    expect((await lobby.getMatch('counter', member.matchID)).players[1].name).toBeUndefined();
    expect((await post(`${url}/games/counter/${guest.matchID}/join`, body, guestJoin)).status).toBe(200);
    expect(await links(guest.matchID)).toEqual([]);
  });

  it('links a guest seat with the original credential, checks token and proof, and hides private data', async () => {
    const { lobby, url } = await start(memberEnv());
    const { matchID, credA, credB } = await memberMatch(lobby);
    const match = `${url}/games/counter/${matchID}`;
    const link = (id: string, proof: object, headers?: Record<string, string>) =>
      post(`${match}/seats/${id}/link`, proof, headers);
    const headers = await bearer('member-2');
    const proof = { credentials: credB };
    const expired = await bearer('member-2', { expiresInSeconds: -60 });
    const wrongAudience = await bearer('member-2', { aud: 'fixture-wrong-audience' });
    const tampered = { Authorization: headers.Authorization.replace(/\.[^.]+$/, '.invalid') };
    for (const invalid of [undefined, expired, wrongAudience, tampered]) {
      expect((await link('1', proof, invalid)).status).toBe(401);
    }
    expect((await link('1', {}, headers)).status).toBe(403);
    expect((await link('1', { credentials: credA }, headers)).status).toBe(403);
    expect(await links(matchID)).toEqual([]);
    expect((await link('1', proof, headers)).status).toBe(200);
    expect((await link('1', proof, headers)).status).toBe(200);
    expect((await link('0', { credentials: credA }, headers)).status).toBe(409);
    expect((await link('1', proof, await bearer('member-3'))).status).toBe(409);
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ persistence: 'on' });
    expect(await links(matchID)).toEqual([{ player_id: '1', user_id: 'member-2' }]);
    const [stored] = await q(
      "select host_user_id, metadata->'players'->'1'->>'credentials' as credentials from matches where match_id = $1", [matchID],
    );
    expect(stored).toEqual({ host_user_id: 'member-1', credentials: storedCredential(credB) });

    const guest = await lobby.createMatch('counter', { numPlayers: 2 });
    expect((await post(`${url}/games/counter/${guest.matchID}/seats/1/link`, proof, headers)).status).toBe(409);
    expect(await links(guest.matchID)).toEqual([]);
    const responses = await Promise.all([match, `${url}/games/counter`, `${match}/member-status`].map(async (path) =>
      (await fetch(path)).json()));
    expect(responses[2]).toEqual({ memberHosted: true, ongoing: true });
    expect(JSON.stringify(responses[0])).toContain('Alice');
    for (const privateValue of [credA, credB, headers.Authorization, 'private-contact@example.test', 'private profile name', 'member-1', 'member-2']) {
      expect(JSON.stringify(responses)).not.toContain(privateValue);
      expect(logs.join('\n')).not.toContain(privateValue);
    }
    expectNoSecrets();
  });

  it('rate limits links per verified member and per client IP', async () => {
    const { lobby, url } = await start(memberEnv());
    const { matchID } = await memberMatch(lobby);
    const time = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(Math.floor(time / 60_000) * 60_000 + 1_000);
    const endpoint = `${url}/games/counter/${matchID}/seats/1/link`;
    for (const sub of ['member-1', 'member-2', 'member-3']) {
      const headers = await bearer(sub);
      for (let attempt = 0; attempt < 10; attempt++) expect((await post(endpoint, {}, headers)).status).toBe(403);
      const blocked = await post(endpoint, {}, headers);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBe('59');
    }
    expect((await post(endpoint, {}, await bearer('member-4'))).status).toBe(429);
    jest.mocked(Date.now).mockReturnValue(time + 60_000);
    expect((await post(endpoint, {}, await bearer('member-1'))).status).toBe(403);
  });

  it('keeps a browser with older member authorization in guest play when persistence is off', async () => {
    const { lobby, url } = await start(memberEnv({ MATCH_PERSISTENCE: 'off' }));
    const headers = await bearer('member-1');
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers });
    const match = `${url}/games/counter/${matchID}`;
    const joined = await post(`${match}/join`, { playerName: 'Guest', playerID: '0' }, headers);
    expect(joined.status).toBe(200);
    const seat = await joined.json();
    expect((await post(`${match}/seats/0/link`, { credentials: seat.playerCredentials }, headers)).status).toBe(503);
    expect(await (await fetch(`${match}/member-status`)).json()).toEqual({ memberHosted: false, ongoing: true });
    expect(await links(matchID)).toEqual([]);
    expect(await q('select 1 from matches where match_id = $1', [matchID])).toEqual([]);
    const player = connect(url, matchID, '0', seat.playerCredentials);
    await until(() => Boolean(player.getState()?.isConnected));
    player.moves.bump();
    await until(() => player.getState()?.G.n === 1);
  });

  it('unwrapped bgio-postgres stores a guest match; the wrapper stores nothing anywhere (DB-C1)', async () => {
    const tableRows = async () => {
      const tables = await q<{ table_name: string }>(
        `select table_name from information_schema.tables where table_schema = 'public' and table_name <> 'osv_schema_migrations'`);
      let total = 0;
      for (const { table_name } of tables) total += Number((await q<{ n: string }>(`select count(*) as n from "${table_name}"`))[0].n);
      return total;
    };
    const wrapper = storeFor();
    await wrapper.connect();
    const before = await tableRows();
    await wrapper.createMatch('guest-wrapped', { initialState: initial(), metadata: metadata() });
    await wrapper.setState('guest-wrapped', { ...initial(), _stateID: 1 });
    expect(await tableRows()).toBe(before);
    await wrapper.flushAndClose();

    const unwrapped = new PostgresStore(adminUrl, { logging: false });
    await unwrapped.connect();
    await unwrapped.createMatch('guest-unwrapped', { initialState: initial(), metadata: metadata() });
    expect(await q(`select id from "Games" where id = 'guest-unwrapped'`)).toHaveLength(1);
    await unwrapped.sequelize.close();
    await q('drop table "Games"');
  });

  it('rejects stale writes, accepts skipped versions, and issues no lease or owner query (DB-C4)', async () => {
    const statements: string[] = [];
    const store = storeFor(24, (sql) => statements.push(sql));
    await store.connect();
    await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch('c4', { initialState: initial(), metadata: metadata() }));
    await store.setState('c4', { ...initial(), _stateID: 1 });
    statements.length = 0;
    await store.setState('c4', { ...initial(), _stateID: 6 });
    expect((await q<{ state_id: number }>(`select state_id from matches where match_id = 'c4'`))[0].state_id).toBe(6);
    expect(statements.join('\n')).not.toMatch(/lease|owner/i);
    expect(statements.some((sql) => /for update/i.test(sql))).toBe(true);

    await q(`update matches set state_id = 20 where match_id = 'c4'`);
    await expect(store.setState('c4', { ...initial(), _stateID: 7 })).rejects.toBeInstanceOf(StaleStateError);
    expect((await q<{ state_id: number }>(`select state_id from matches where match_id = 'c4'`))[0].state_id).toBe(20);
    await store.flushAndClose();
  });

  it('restores a member match after a restart with the original credentials; guests have no row (DB-A2)', async () => {
    const first = await start(memberEnv());
    expect(await health(first.url)).toBe('on');
    const { matchID, credA, credB } = await memberMatch(first.lobby);
    const guest = await first.lobby.createMatch('counter', { numPlayers: 2 });
    const alice = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    alice.moves.bump();
    await until(async () => (await q<{ state_id: number }>(`select state_id from matches where match_id = $1`, [matchID]))[0]?.state_id === 1);
    expect(await q('select 1 from matches where match_id = $1', [guest.matchID])).toEqual([]);
    clients.splice(0).forEach((client) => client.stop());
    await servers.splice(0)[0].stop(2_000);

    const second = await start(memberEnv());
    const alice2 = connect(second.url, matchID, '0', credA);
    await until(() => alice2.getState()?.G.n === 1);
    alice2.moves.bump();
    alice2.events.endTurn!();
    const bob2 = connect(second.url, matchID, '1', credB);
    await until(() => bob2.getState()?.ctx.currentPlayer === '1');
    bob2.moves.bump();
    await until(async () => (await q<{ state: { G: { n: number } } }>(`select state from matches where match_id = $1`, [matchID]))[0].state.G.n === 3);
    await expect(second.lobby.getMatch('counter', guest.matchID)).rejects.toThrow();
    expectNoSecrets();
  });

  it('keeps the game history across a restart and refuses NUL and unpaired surrogates before they reach the log (LOG-A1)', async () => {
    const first = await start(memberEnv());
    const { matchID, credA } = await memberMatch(first.lobby);
    const sender = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(sender.getState()?.isConnected));
    (sender.moves.bump as (...args: unknown[]) => void)({ extra: 'a\u0000b' });
    (sender.moves.bump as (...args: unknown[]) => void)({ extra: '\ud800' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    clients.splice(0).forEach((client) => client.stop());
    const alice = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    alice.moves.bump();
    await until(async () => (await q<{ state_id: number }>('select state_id from matches where match_id = $1', [matchID]))[0]?.state_id === 1);
    const refreshed = connect(first.url, matchID, '0', credA);
    await until(() => refreshed.getState()?.G.n === 1);
    const before = refreshed.log!.length;
    expect(before).toBeGreaterThan(0);
    expect(JSON.stringify(await q('select * from matches where match_id = $1', [matchID]))).not.toContain(credA);
    clients.splice(0).forEach((client) => client.stop());
    await servers.splice(0)[0].stop(2_000);

    const second = await start(memberEnv());
    const restored = connect(second.url, matchID, '0', credA);
    const watcher = connect(second.url, matchID, undefined as never, undefined as never);
    await until(() => restored.getState()?.G.n === 1 && watcher.getState()?.G.n === 1);
    expect([restored.log!.length, watcher.log!.length]).toEqual([before, before]);
    expectNoSecrets();
  });

  describe('migration 0005 on rows written before it (CRED-A1, CRED-A3)', () => {
    const CONV_DB = `${DB_NAME}_conv`;
    let conv: PgClient;
    const cq = async <T extends object = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      (await conv.query(sql, params)).rows as T[];
    const run = () => applyMigrations((sql, bind) => conv.query(sql, bind), async (sql) => (await conv.query(sql)).rows);
    const plain = (n: number) => `legacy-plain-credential-${n}`;
    const row = (id: string, players: object, extra: object = {}) => cq(
      `insert into matches (match_id, game_name, game_version, host_user_id, state, initial_state, metadata, state_id)
        values ($1, 'counter', $2, 'member-1', '{}', '{}', $3, 0)`,
      [id, GAME_VERSION, JSON.stringify({ gameName: 'counter', players, ...extra })]);
    const link = (id: string, player: string, user: string, hash: string | null) => cq(
      'insert into match_seats (match_id, player_id, user_id, credential_hash) values ($1, $2, $3, $4)', [id, player, user, hash]);
    const seatsOf = async (id: string) => (await cq<{ player_id: string; user_id: string }>(
      'select player_id, user_id from match_seats where match_id = $1 order by player_id', [id]));

    beforeAll(async () => {
      await admin.query(`create database ${CONV_DB}`);
      conv = new PgClient({ connectionString: withDatabase(BASE_URL!, CONV_DB) });
      await conv.connect();
      await conv.query('create table osv_schema_migrations (id text primary key, applied_at timestamptz not null default now())');
      for (const migration of MIGRATIONS.slice(0, 4)) {
        await conv.query(migration.sql);
        await conv.query('insert into osv_schema_migrations (id) values ($1)', [migration.id]);
      }
      await cq(`insert into users (id) values ('member-1'), ('member-2'), ('member-3')`);
      await row('seated', { 0: { id: 0, name: 'A', credentials: plain(0) }, 1: { id: 1, name: 'B', credentials: plain(1) }, 2: { id: 2 } });
      await link('seated', '0', 'member-1', seatCredentialHash(plain(0)));
      await link('seated', '1', 'member-2', seatCredentialHash(plain(1)));
      await row('rematch', { 0: { id: 0 }, 1: { id: 1, name: 'B', credentials: plain(2) } },
        { osvRematch: { fromMatchID: 'x', joins: [{ seat: '1', credential: plain(2), userId: 'member-2' }] } });
      await link('rematch', '1', 'member-2', seatCredentialHash(plain(2)));
      await conv.query("update matches set updated_at = '2020-01-01T00:00:00Z'");
      await run();
    });

    afterAll(async () => {
      await conv?.end();
      await admin.query(`drop database if exists ${CONV_DB} with (force)`);
    });

    it('stores only hashes that match TypeScript, keeps the links and updated_at, and is a no-op when run again', async () => {
      const text = JSON.stringify(await cq('select metadata, log from matches'));
      for (const n of [0, 1, 2]) expect(text).not.toContain(plain(n));
      const [seated] = await cq<{ metadata: { players: Record<string, { credentials?: string }> }; log: unknown; updated_at: Date }>(
        "select metadata, log, updated_at from matches where match_id = 'seated'");
      expect(seated.metadata.players[0].credentials).toBe(storedCredential(plain(0)));
      expect(seated.metadata.players[2].credentials).toBeUndefined();
      expect(seated.log).toEqual([]);
      expect(seated.updated_at.toISOString()).toBe('2020-01-01T00:00:00.000Z');
      const [rematch] = await cq<{ metadata: { osvRematch: { joins: { credential: string }[] } } }>(
        "select metadata from matches where match_id = 'rematch'");
      expect(rematch.metadata.osvRematch.joins[0].credential).toBe(storedCredential(plain(2)));
      expect(await seatsOf('seated')).toEqual([{ player_id: '0', user_id: 'member-1' }, { player_id: '1', user_id: 'member-2' }]);
      expect(await seatsOf('rematch')).toEqual([{ player_id: '1', user_id: 'member-2' }]);
      expect(await cq("select osv_seat_credential_key($1) as a, osv_seat_credential_key($2) as b", [plain(0), storedCredential(plain(0))]))
        .toEqual([{ a: seatCredentialHash(plain(0)), b: seatCredentialHash(plain(0)) }]);
      const before = JSON.stringify(await cq('select * from matches order by match_id'));
      await run();
      expect(JSON.stringify(await cq('select * from matches order by match_id'))).toBe(before);
      expect(await cq('select count(*)::int as n from osv_schema_migrations')).toEqual([{ n: MIGRATIONS.length }]);
    });

    const setPlayers = (id: string, players: object) =>
      cq("update matches set metadata = jsonb_set(metadata, '{players}', $2::jsonb) where match_id = $1", [id, JSON.stringify(players)]);

    it('keeps a link while the seat is unchanged, and drops it for a new occupant or a leave', async () => {
      const hash = (n: number) => storedCredential(plain(n));
      await setPlayers('seated', { 0: { id: 0, name: 'A2', credentials: hash(0) }, 1: { id: 1, name: 'B', credentials: hash(1) }, 2: { id: 2 } });
      expect(await seatsOf('seated')).toHaveLength(2);
      await setPlayers('seated', { 0: { id: 0, name: 'A2', credentials: hash(0) }, 1: { id: 1, name: 'B', credentials: storedCredential('someone-else') }, 2: { id: 2 } });
      expect(await seatsOf('seated')).toEqual([{ player_id: '0', user_id: 'member-1' }]);
      await setPlayers('seated', { 0: { id: 0 }, 1: { id: 1 }, 2: { id: 2 } });
      expect(await seatsOf('seated')).toEqual([]);
    });

    it('moves the link with a promoted credential', async () => {
      await link('rematch', '0', 'member-3', null).catch(() => undefined);
      await cq("delete from match_seats where match_id = 'rematch' and player_id = '0'");
      await setPlayers('rematch', {
        0: { id: 0, name: 'B', credentials: storedCredential(plain(2)), data: { promotedFromSeat: '1' } }, 1: { id: 1 },
      });
      expect(await seatsOf('rematch')).toEqual([{ player_id: '0', user_id: 'member-2' }]);
    });
  });

  it('reports degraded on mid-run database loss, keeps playing, then writes the latest state (DB-A5, DB-C8)', async () => {
    const { url, lobby } = await start(memberEnv());
    const { matchID, credA, credB } = await memberMatch(lobby);
    const alice = connect(url, matchID, '0', credA);
    const bob = connect(url, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
    await q(`revoke update on matches from ${APP_ROLE}`);
    for (const expected of [1, 2, 3]) {
      alice.moves.bump();
      // Bob sees the server broadcast: the move was published despite the failed write.
      await until(() => bob.getState()!.G.n === expected);
    }
    expect(await health(url)).toBe('degraded');
    expect((await q<{ state_id: number }>(`select state_id from matches where match_id = $1`, [matchID]))[0].state_id).toBe(0);

    await q(`grant update on matches to ${APP_ROLE}`);
    alice.moves.bump();
    await until(async () => (await q<{ state_id: number }>(`select state_id from matches where match_id = $1`, [matchID]))[0].state_id === 4);
    expect(await health(url)).toBe('on');
    expectNoSecrets();
  });

  it('starts degraded, without crashing, when the database is unreachable (DB-A5)', async () => {
    const { url } = await start(memberEnv({ DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none' }));
    expect(await health(url)).toBe('degraded');
  });

  it('skips a row with an unknown game_version and reports it, without crashing startup (DB-A5)', async () => {
    const store = storeFor();
    await store.connect();
    await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch('old-rules', { initialState: initial(), metadata: metadata() }));
    await store.flushAndClose();
    await q(`update matches set game_version = 'retired' where match_id = 'old-rules'`);
    const { url, lobby } = await start(memberEnv());
    expect(await health(url)).toBe('on');
    await expect(lobby.getMatch('counter', 'old-rules')).rejects.toThrow();
    const operations = jest.mocked(Sentry.captureException).mock.calls.map(([, hint]) => (hint as { tags: { operation: string } }).tags.operation);
    expect(operations).toContain('unknown-game-version');
    expect(GAME_VERSION).not.toBe('retired');
  });

  it.each([[24, 23, true], [24, 25, false], [48, 47, true]])(
    'resume window %ih restores a match idle %ih: %s (DB-A3)', async (windowHours, idleHours, restored) => {
      const id = `window-${windowHours}-${idleHours}`;
      const store = storeFor();
      await store.connect();
      await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch(id, { initialState: initial(), metadata: metadata() }));
      await store.flushAndClose();
      await q(`update matches set updated_at = now() - ($2 * interval '1 hour') where match_id = $1`, [id, idleHours]);
      const restarted = storeFor(windowHours);
      await restarted.connect();
      expect(Boolean((await restarted.fetch(id, { state: true })).state)).toBe(restored);
      const [row] = await q<{ abandoned_at: Date | null }>('select abandoned_at from matches where match_id = $1', [id]);
      expect(row.abandoned_at === null).toBe(restored);
      await restarted.flushAndClose();
    });

  it('flags a failed end-game write and clears it when a later retry lands (DB-C9)', async () => {
    const { url, lobby } = await start(memberEnv());
    const { matchID, credA } = await memberMatch(lobby);
    const alice = connect(url, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    const status = async () =>
      ((await (await fetch(`${url}/games/counter/${matchID}/persistence`)).json()) as { endGameUnsaved: boolean }).endGameUnsaved;
    await q(`revoke update on matches from ${APP_ROLE}`);
    alice.events.endGame!({ winners: ['0'] });
    await until(() => Boolean(alice.getState()!.ctx.gameover));
    expect(await status()).toBe(true);
    await q(`grant update on matches to ${APP_ROLE}`);
    await until(async () => !(await status()));
    const [row] = await q<{ is_gameover: boolean; result: unknown }>('select is_gameover, result from matches where match_id = $1', [matchID]);
    expect(row).toEqual({ is_gameover: true, result: { winners: ['0'] } });
    expectNoSecrets();
  });
  describe('a finished match (#419)', () => {
    const resultStore = (hours = 24) => new MemberPostgresStore({
      databaseUrl: appUrl, resumeWindowHours: hours, endGameRetryDelaysMs: [10], summarizeResult,
    });
    const final = (stateID = 1): State => {
      const state = initial();
      return { ...state, G: { table: { scoreBoard: { '0': 3, '1': 8 } } }, ctx: { ...state.ctx, gameover: { winners: ['0'] } }, _stateID: stateID } as State;
    };
    const age = (id: string, hours: number) => q(
      `update matches set result = jsonb_set(result, '{endedAt}', to_jsonb((extract(epoch from now()) * 1000)::bigint - $2::bigint)) where match_id = $1`,
      [id, hours * 3_600_000]);

    it('keeps its board for the grace period and its result afterwards, with everyone gone and across restarts', async () => {
      const id = 'finished-419';
      const store = resultStore();
      await store.connect();
      await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch(id, { initialState: initial(), metadata: metadata() }));
      const seated = (await store.fetch(id, { metadata: true })).metadata!;
      seated.players[1] = { id: 1, name: 'Bob', credentials: `${SEAT_SENTINEL}-1` };
      await store.setMetadata(id, seated);
      await store.setState(id, final());
      const first = (await store.readResult(id))!;
      expect(first.players.map((p) => [p.nickname, p.score, p.rank])).toEqual([['Bob', 8, 1], ['Alice', 3, 2]]);

      // Renamed, then both seats cleared the way the leave route does it.
      const leaving = (await store.fetch(id, { metadata: true })).metadata!;
      leaving.players[1].name = 'Renamed';
      await store.setMetadata(id, leaving);
      for (const seat of [0, 1]) {
        delete leaving.players[seat].name;
        delete leaving.players[seat].credentials;
      }
      await store.wipe(id);
      await store.flushAndClose();
      const [row] = await q<{ abandoned_at: Date | null; result: unknown; metadata: unknown }>('select abandoned_at, result, metadata from matches where match_id = $1', [id]);
      expect(row.abandoned_at).toBeNull();
      expect(row.result).toEqual(first);
      expect(JSON.stringify(row.metadata)).not.toMatch(/credentials|Bob|Alice|Renamed/);

      const within = resultStore();
      await within.connect();
      expect((await within.fetch(id, { state: true })).state?.ctx.gameover).toEqual({ winners: ['0'] });
      expect(await within.listMatches()).toContain(id);
      expect(await within.readResult(id)).toEqual(first);
      await within.flushAndClose();

      for (const hours of [25, 24 * 400]) {
        await age(id, hours); // updated_at stays fresh: only the end of the game counts
        const later = resultStore();
        await later.connect();
        expect((await later.fetch(id, { state: true })).state).toBeUndefined();
        expect(await later.listMatches()).not.toContain(id);
        const kept = (await later.readResult(id))!;
        expect(kept.players).toEqual(first.players);
        expect(kept.winners).toEqual(['1']);
        await later.flushAndClose();
      }
      expectNoSecrets();
    });

    it('counts a row with an unusable result from its last update', async () => {
      const id = 'finished-419-old';
      const store = resultStore();
      await store.connect();
      await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch(id, { initialState: initial(), metadata: metadata() }));
      await store.setState(id, final());
      await store.flushAndClose();
      await q(`update matches set result = '{"version": 2, "endedAt": 1}' where match_id = $1`, [id]);
      const next = resultStore();
      await next.connect();
      expect(await next.listMatches()).toContain(id);
      expect((await next.fetch(id, { state: true })).state).toBeDefined();
      await next.flushAndClose();
    });
  });

  describe('moving a seat (#573)', () => {
    const auth = async (sub: string) => ({
      headers: { Authorization: `Bearer ${await issueTestHostToken(new TextEncoder().encode(SECRET), { sub })}`, 'Content-Type': 'application/json' },
    });
    const move = async (url: string, matchID: string, seat: string, sub: string, expectedSeatVersion = 0) => {
      const response = await fetch(`${url}/games/counter/${matchID}/seats/${seat}/move`, {
        method: 'POST', ...(await auth(sub)), body: JSON.stringify({ confirm: true, expectedSeatVersion }),
      });
      return { status: response.status, body: (await response.json()) as { playerCredentials: string } };
    };
    const memberSeats = async (lobby: LobbyClient, sub = 'member-1') => {
      const host = await auth(sub);
      const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: host.headers });
      const a = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice' }, { headers: host.headers });
      const b = await lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Bob' });
      return { matchID, credA: a.playerCredentials, credB: b.playerCredentials };
    };
    const link = (id: string) => q<{ player_id: string; credential_hash: string; join_request_hash: string | null }>(
      "select player_id, credential_hash, join_request_hash from match_seats where match_id = $1 and user_id = 'member-1'", [id]);

    it('keeps the link through the sync trigger with the new hash, and survives a restart', async () => {
      const first = await start(memberEnv());
      const { matchID, credA } = await memberSeats(first.lobby);
      const [before] = await link(matchID);
      const moved = await move(first.url, matchID, '0', 'member-1');
      expect(moved.status).toBe(200);
      const [after] = await link(matchID);
      expect(after.credential_hash).toBeTruthy();
      expect(after.credential_hash).not.toBe(before.credential_hash);
      expect(after.join_request_hash).toBeNull();
      await servers.splice(0)[0].stop(2_000);

      const second = await start(memberEnv());
      await expect(second.lobby.leaveMatch('counter', matchID, { playerID: '0', credentials: credA })).rejects.toThrow(/403/);
      const check = await fetch(`${second.url}/games/counter/${matchID}/seats/0/check`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ credentials: moved.body.playerCredentials }),
      });
      expect(await check.json()).toMatchObject({ current: true, seatVersion: 1 });
      expectNoSecrets();
    });

    it('known limit: an old process writing the old metadata after a move drops the link', async () => {
      const { running, lobby, url } = await start(memberEnv());
      const { matchID } = await memberSeats(lobby);
      const store = running.persistence.store!;
      const stale = JSON.parse(JSON.stringify((await store.fetch(matchID, { metadata: true })).metadata));
      expect((await move(url, matchID, '0', 'member-1')).status).toBe(200);
      expect(await link(matchID)).toHaveLength(1);
      // Another process that never saw the move persists its copy of the metadata.
      await admin.query('update matches set metadata = $2 where match_id = $1', [matchID, JSON.stringify(stale)]);
      expect(await link(matchID)).toEqual([]);
    });

    it('lists only the member\'s own resumable seats and never reads credentials', async () => {
      await q("delete from matches where host_user_id in ('member-1', 'member-2')"); // rooms of earlier tests
      const { lobby } = await start(memberEnv());
      const { matchID } = await memberSeats(lobby);
      const { matchID: other } = await memberSeats(lobby, 'member-2');
      const rows = await admin.query(ONGOING_SEATS_SQL, ['member-1', 24, GAME_VERSION]);
      expect(rows.rows.map((row) => row.match_id)).toEqual([matchID]);
      expect(rows.fields.map((field) => field.name).sort()).toEqual(['created_at', 'match_id', 'other_players', 'player_id', 'player_name']);
      expect(rows.rows[0]).toMatchObject({ player_id: '0', player_name: 'Alice', other_players: ['Bob'] });
      expect(JSON.stringify(rows.rows)).not.toMatch(/credentials/);
      await q('update matches set is_gameover = true where match_id = $1', [matchID]);
      expect((await admin.query(ONGOING_SEATS_SQL, ['member-1', 24, GAME_VERSION])).rows).toEqual([]);
      await q('update matches set is_gameover = false, abandoned_at = now() where match_id = $1', [matchID]);
      expect((await admin.query(ONGOING_SEATS_SQL, ['member-1', 24, GAME_VERSION])).rows).toEqual([]);
      await q('update matches set abandoned_at = null, game_version = $2 where match_id = $1', [matchID, 'other']);
      expect((await admin.query(ONGOING_SEATS_SQL, ['member-1', 24, GAME_VERSION])).rows).toEqual([]);
      expect((await admin.query(ONGOING_SEATS_SQL, ['member-2', 24, GAME_VERSION])).rows.map((row) => row.match_id)).toEqual([other]);
    });

    it('leaves out expired games and started games somebody left, but lists a waiting room with open seats', async () => {
      await q("delete from matches where host_user_id = 'member-1'");
      const { lobby } = await start(memberEnv());
      const host = await auth('member-1');
      const list = async () => (await admin.query(ONGOING_SEATS_SQL, ['member-1', 24, GAME_VERSION])).rows
        .map((row) => ({ match_id: row.match_id, other_players: row.other_players }));

      const { matchID: waiting } = await lobby.createMatch('counter', { numPlayers: 3 }, { headers: host.headers });
      await lobby.joinMatch('counter', waiting, { playerID: '0', playerName: 'Alice' }, { headers: host.headers });
      expect(await list()).toEqual([{ match_id: waiting, other_players: [] }]);

      const { matchID: started, credA, credB } = await memberSeats(lobby);
      await lobby.updatePlayer('counter', started, { playerID: '0', credentials: credA, data: { started: true } });
      expect((await list()).map((row) => row.match_id)).toEqual([started, waiting]);
      await lobby.leaveMatch('counter', started, { playerID: '1', credentials: credB });
      expect(await list()).toEqual([{ match_id: waiting, other_players: [] }]);

      await q("update matches set updated_at = now() - interval '23 hours' where match_id = $1", [waiting]);
      expect(await list()).toHaveLength(1);
      await q("update matches set updated_at = now() - interval '25 hours' where match_id = $1", [waiting]);
      expect(await list()).toEqual([]);
    });
  });

  describe('match history (#574)', () => {
    const historyStore = () => new MemberPostgresStore({
      databaseUrl: appUrl, resumeWindowHours: 24, endGameRetryDelaysMs: [10], backgroundRetryMs: 50, backgroundRetryMaxMs: 50, reconnectMs: 50, summarizeResult,
    });
    const final = (): State => {
      const state = initial();
      return { ...state, G: { table: { scoreBoard: { '0': 3, '1': 8 } } }, ctx: { ...state.ctx, gameover: { winners: ['1'] } }, _stateID: 1 } as State;
    };
    const revoke = () => q(`revoke update on matches from ${APP_ROLE}`);
    const grant = () => q(`grant update on matches to ${APP_ROLE}`);
    afterEach(grant);

    /** A stored match with member-1 in seat 0 and member-2 in seat 1, both linked. */
    async function seated(id: string) {
      const store = historyStore();
      await store.connect();
      await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch(id, { initialState: initial(), metadata: metadata() }));
      for (const [seat, user] of [[0, 'member-1'], [1, 'member-2']] as const) {
        const staged = structuredClone((await store.fetch(id, { metadata: true })).metadata!);
        staged.players[seat] = { id: seat, name: `P${seat}`, credentials: `${SEAT_SENTINEL}-${id}-${seat}` };
        await store.saveMemberSeat(id, String(seat), user, { metadata: staged });
        // A change made in the same tick as the end of a seat write waits for the next write; requests never are.
        await new Promise((resolve) => setImmediate(resolve));
      }
      /** What the stock leave route does: clear the seat in place, then save or wipe. */
      const leave = async (seat: number) => {
        const current = (await store.fetch(id, { metadata: true })).metadata!;
        delete current.players[seat].name;
        delete current.players[seat].credentials;
        if (Object.values(current.players).some(({ name }) => name)) await store.setMetadata(id, current);
        else await store.wipe(id);
      };
      return { store, leave };
    }
    const users = async (id: string) =>
      (await q<{ user_id: string }>('select user_id from match_seats where match_id = $1 order by user_id', [id])).map((row) => row.user_id);
    const abandoned = async (id: string) =>
      (await q<{ done: boolean }>('select abandoned_at is not null as done from matches where match_id = $1', [id]))[0].done;
    const history = async (user: string, limit = 21, offset = 0) => admin.query(MATCH_HISTORY_SQL, [user, 24, GAME_VERSION, limit, offset]);

    it('drops the link of a mid-game leave, and keeps those of players who leave after the end, the last one too', async () => {
      const mid = await seated('hist-mid');
      await mid.leave(1);
      expect(await users('hist-mid')).toEqual(['member-1']);
      await mid.store.setState('hist-mid', final());
      expect(await users('hist-mid')).toEqual(['member-1']);

      const end = await seated('hist-end');
      await end.store.setState('hist-end', final());
      await end.leave(0);
      await end.leave(1);
      expect(await users('hist-end')).toEqual(['member-1', 'member-2']);
      expect(await abandoned('hist-end')).toBe(false);
      await Promise.all([mid.store.flushAndClose(), end.store.flushAndClose()]);
    });

    it('drops the link of a mid-game leave that was not saved when the next write is the final state', async () => {
      const { store, leave } = await seated('hist-lost-leave');
      await revoke();
      await leave(1);
      expect(await users('hist-lost-leave')).toEqual(['member-1', 'member-2']);
      await store.setState('hist-lost-leave', final());
      await grant();
      await until(async () => (await users('hist-lost-leave')).length === 1);
      expect(await users('hist-lost-leave')).toEqual(['member-1']);
      await store.flushAndClose();
    });

    it('drops every link with the abandoned mark when the last player leaves an unfinished match, also after a failure', async () => {
      const { store, leave } = await seated('hist-wipe');
      await leave(1);
      await revoke();
      await leave(0);
      expect(await users('hist-wipe')).toEqual(['member-1']);
      expect(await abandoned('hist-wipe')).toBe(false);
      await grant();
      await until(() => abandoned('hist-wipe'));
      expect(await users('hist-wipe')).toEqual([]);
      await store.flushAndClose();
    });

    it.each([
      ['', ''],
      [', with links older than the credential hash', "update match_seats set credential_hash = null where match_id = 'hist-promote'"],
    ])('moves the link of a promoted player when the old host\'s leave was not saved before the final state%s', async (_name, age) => {
      await q("delete from matches where match_id = 'hist-promote'");
      const { store } = await seated('hist-promote');
      if (age) await q(age);
      await revoke();
      const current = (await store.fetch('hist-promote', { metadata: true })).metadata!;
      current.players[0] = { ...current.players[1], id: 0, data: { promotedFromSeat: '1' } };
      current.players[1] = { id: 1 };
      await store.setMetadata('hist-promote', current);
      await store.setState('hist-promote', final());
      await grant();
      await until(() => !store.endGameUnsaved('hist-promote'));
      expect(await q("select player_id, user_id from match_seats where match_id = 'hist-promote'")).toEqual([{ player_id: '0', user_id: 'member-2' }]);
      await store.flushAndClose();
    });

    it('keeps the link of a member who moved the seat to another device after the end', async () => {
      const { store, leave } = await seated('hist-move');
      await revoke();
      await store.setState('hist-move', final());
      await grant();
      const staged = structuredClone((await store.fetch('hist-move', { metadata: true })).metadata!);
      staged.players[0].credentials = `${SEAT_SENTINEL}-moved`;
      await store.saveMemberSeat('hist-move', '0', 'member-1', { metadata: staged });
      await until(() => !store.endGameUnsaved('hist-move'));
      await leave(0);
      expect(await users('hist-move')).toEqual(['member-1', 'member-2']);
      await store.flushAndClose();
    });

    it('lists only the member\'s own matches, newest first, with no credentials or member IDs (HIST-A2, HIST-A5)', async () => {
      await q('delete from matches');
      const a = await seated('hist-a');
      const b = await seated('hist-b');
      await b.store.setState('hist-b', final());
      await b.store.flushAndClose();
      await a.leave(1);
      await a.store.flushAndClose();
      await q("update matches set created_at = now() - interval '1 hour' where match_id = 'hist-a'");

      const mine = await history('member-1');
      expect(mine.rows.map((row) => [row.match_id, row.is_gameover, row.player_id])).toEqual([['hist-b', true, '0'], ['hist-a', false, '0']]);
      expect((await history('member-2')).rows.map((row) => row.match_id)).toEqual(['hist-b']);
      expect((await history('member-3')).rows).toEqual([]);
      expect((await history('member-1', 1, 1)).rows.map((row) => row.match_id)).toEqual(['hist-a']);
      expect(JSON.stringify(mine.rows)).not.toMatch(new RegExp(`credentials|member-\\d|${SEAT_SENTINEL}|sha256`));
    });

    it('calls a match ongoing only while the link is for the seat\'s current credential (HIST-A4)', async () => {
      await q('delete from matches');
      const { store } = await seated('hist-live');
      await store.flushAndClose();
      const both = async () => [
        (await history('member-1')).rows.map((row) => row.resumable),
        (await admin.query(ONGOING_SEATS_SQL, ['member-1', 24, GAME_VERSION])).rows.length,
      ];
      expect(await both()).toEqual([[true], 1]);
      for (const hash of ["'other'", 'null']) {
        await q(`update match_seats set credential_hash = ${hash} where match_id = 'hist-live' and user_id = 'member-1'`);
        expect(await both()).toEqual([[false], 0]);
      }
    });

    it('does not list a room a guest opened (HIST-A6)', async () => {
      await q('delete from matches');
      const { lobby } = await start(memberEnv());
      const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 });
      const token = await issueTestHostToken(new TextEncoder().encode(SECRET), { sub: 'member-1' });
      await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice' }, { headers: { Authorization: `Bearer ${token}` } });
      expect((await history('member-1')).rows).toEqual([]);
    });

    it('upgrades a database that has the 0005 trigger, and leaves the links of older abandoned matches', async () => {
      const name = `${DB_NAME}_hist`;
      await admin.query(`create database ${name}`);
      const old = new PgClient({ connectionString: withDatabase(BASE_URL!, name) });
      await old.connect();
      try {
        const before = MIGRATIONS.findIndex(({ id }) => id === '0006_keep_finished_match_seats');
        await old.query('create table osv_schema_migrations (id text primary key, applied_at timestamptz not null default now())');
        for (const migration of MIGRATIONS.slice(0, before)) {
          await old.query(migration.sql);
          await old.query('insert into osv_schema_migrations (id) values ($1)', [migration.id]);
        }
        await old.query("insert into users (id) values ('member-1')");
        const add = async (id: string, gameover: boolean) => {
          await old.query(`insert into matches (match_id, game_name, game_version, host_user_id, state, initial_state, metadata, state_id, is_gameover)
            values ($1, 'counter', $2, 'member-1', '{}', '{}', $3, 0, $4)`,
          [id, GAME_VERSION, JSON.stringify({ players: { 0: { id: 0, name: 'A', credentials: storedCredential(id) } } }), gameover]);
          await old.query("insert into match_seats (match_id, player_id, user_id, credential_hash) values ($1, '0', 'member-1', $2)", [id, seatCredentialHash(id)]);
        };
        const clear = (id: string) => old.query(`update matches set metadata = '{"players": {"0": {"id": 0}}}' where match_id = $1`, [id]);
        const linked = async () => (await old.query('select match_id from match_seats order by match_id')).rows.map((row) => row.match_id);
        await add('before', true);
        await add('after', true);
        await add('unfinished', false);
        await add('abandoned', false);
        await old.query("update matches set abandoned_at = now() where match_id = 'abandoned'");
        await clear('before');
        expect(await linked()).toEqual(['abandoned', 'after', 'unfinished']);

        await applyMigrations((sql, bind) => old.query(sql, bind), async (sql) => (await old.query(sql)).rows);
        await clear('after');
        await clear('unfinished');
        expect(await linked()).toEqual(['abandoned', 'after']);
      } finally {
        await old.end();
        await admin.query(`drop database if exists ${name} with (force)`);
      }
    });
  });
});

function initial(): State {
  return {
    G: { n: 0 },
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
    players: { 0: { id: 0, name: 'Alice', credentials: `${SEAT_SENTINEL}-0` }, 1: { id: 1 } },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as Server.MatchData;
}
