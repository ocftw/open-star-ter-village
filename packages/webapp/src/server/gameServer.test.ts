import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { connect as connectTcp } from 'node:net';
import type { Game } from 'boardgame.io';
import { Client, LobbyClient } from 'boardgame.io/client';
import { ActivePlayers } from 'boardgame.io/core';
import { SocketIO } from 'boardgame.io/multiplayer';
import game from '@/game';
import { playerView } from '@/game/core/playerView';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { hasPendingResync, RESYNC_RETRY } from './persistence/persistentMaster';
import { storedCredential } from './persistence/seatCredential';
import { issueTestHostToken } from './persistence/testHostToken';
import { startGameServer, type RunningGameServer } from './gameServer';

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));

// socket.io-client is boardgame.io's dependency, not ours.
const { io } = createRequire(require.resolve('boardgame.io/client'))('socket.io-client') as {
  io(url: string, opts?: object): { connected: boolean; on(e: string, cb: (...a: unknown[]) => void): void; emit(e: string, ...a: unknown[]): void; close(): void };
};

// Throwaway secret per run, never written anywhere.
const SECRET = randomBytes(32).toString('base64url');
const secretBytes = new TextEncoder().encode(SECRET);
const MEMBER_ENV = { MATCH_PERSISTENCE: 'member', DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', GAME_SERVER_AUTH_SECRET: SECRET };

const counter: Game<{ n: number }> = {
  name: 'counter',
  minPlayers: 2,
  maxPlayers: 4,
  setup: () => ({ n: 0 }),
  moves: { bump: ({ G }) => { G.n += 1; } },
};

const servers: RunningGameServer[] = [];
const clients: { stop(): void }[] = [];

async function start(games: Game[], env: Record<string, string | undefined>, sql?: FakeMatchesSql, seats?: FakeSeatsSql) {
  const running = await startGameServer({
    games,
    port: 0,
    origins: [],
    env,
    storeOverrides: sql ? { sql, ...(seats ? { seats } : {}), endGameRetryDelaysMs: [1], backgroundRetryMs: 30, backgroundRetryMaxMs: 60 } : {},
  });
  servers.push(running);
  const url = `http://localhost:${running.port}`;
  return { running, url, lobby: new LobbyClient({ server: url }) };
}

function connect(url: string, gameDef: Game, matchID: string, playerID: string | undefined, credentials?: string) {
  const client = Client({ game: gameDef, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
  client.start();
  clients.push(client);
  return client;
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4_000, label = check.toString()) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`condition not met in time: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function seatTwo(lobby: LobbyClient, gameName: string, matchID: string) {
  const a = await lobby.joinMatch(gameName, matchID, { playerID: '0', playerName: 'Alice' });
  const b = await lobby.joinMatch(gameName, matchID, { playerID: '1', playerName: 'Bob' });
  return [a.playerCredentials, b.playerCredentials];
}

const health = async (url: string) => ((await (await fetch(`${url}/health`)).json()) as { persistence: string }).persistence;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  clients.splice(0).forEach((client) => { try { client.stop(); } catch { /* stopped by the test */ } });
  await Promise.all(servers.splice(0).map((running) => running.stop(1_000)));
  jest.restoreAllMocks();
});

describe('health and switch (DB-A5)', () => {
  it('reports off with no DATABASE_URL and with MATCH_PERSISTENCE=off', async () => {
    expect(await health((await start([counter], {})).url)).toBe('off');
    expect(await health((await start([counter], { ...MEMBER_ENV, MATCH_PERSISTENCE: 'off' })).url)).toBe('off');
  });

  it('keeps old member authorization in guest play while persistence is off', async () => {
    const { url, lobby } = await start([counter], { ...MEMBER_ENV, MATCH_PERSISTENCE: 'off' });
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const init = { headers: { Authorization: `Bearer ${token}` } };
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, init);
    const { playerCredentials } = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Guest' }, init);
    const room = `${url}/games/counter/${matchID}`;
    expect(await (await fetch(`${room}/member-status`)).json()).toEqual({ memberHosted: false, ongoing: true });
    const response = await fetch(`${room}/seats/0/link`, { ...init, method: 'POST' });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const guest = connect(url, counter, matchID, '0', playerCredentials);
    await until(() => Boolean(guest.getState()?.isConnected));
    guest.moves.bump();
    await until(() => guest.getState()?.G.n === 1);
  });

  it('reports on with a reachable database, and degraded after mid-run loss while the table keeps playing', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby } = await start([counter], MEMBER_ENV, sql);
    expect(await health(url)).toBe('on');
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [cred] = await seatTwo(lobby, 'counter', matchID);
    const alice = connect(url, counter, matchID, '0', cred);
    await until(() => Boolean(alice.getState()?.isConnected));

    sql.failAll = true;
    alice.moves.bump();
    await until(() => alice.getState()!._stateID === 1);
    alice.moves.bump();
    await until(() => alice.getState()!._stateID === 2);
    expect(alice.getState()!.G.n).toBe(2);
    expect(await health(url)).toBe('degraded');

    sql.failAll = false;
    alice.moves.bump();
    await until(() => sql.rows.get(matchID)?.state_id === 3);
    expect(await health(url)).toBe('on');
  });
});

it('rejects invalid seat proofs and includes retry headers when link attempts hit the limit', async () => {
  const { lobby, url } = await start([counter], MEMBER_ENV, new FakeMatchesSql());
  jest.spyOn(Date, 'now').mockReturnValue(Math.floor(Date.now() / 60_000) * 60_000 + 1_000);
  const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
  const auth = { Authorization: `Bearer ${token}` };
  const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: auth });
  const [firstCredential, secondCredential] = await seatTwo(lobby, 'counter', matchID);
  const endpoint = `${url}/games/counter/${matchID}/seats/1/link`;
  const proof = (credential: string, headers?: Record<string, string>) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ credentials: credential }),
  });

  expect((await proof(secondCredential)).status).toBe(401);
  for (let i = 0; i < 10; i++) expect((await proof(firstCredential, auth)).status).toBe(403);
  const limited = await proof(secondCredential, auth);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(limited.headers.get('cache-control')).toBe('no-store');
});

async function seatLinkAttempts(env: Record<string, string | undefined>) {
  const { lobby, url } = await start([counter], env, new FakeMatchesSql());
  jest.spyOn(Date, 'now').mockReturnValue(Math.floor(Date.now() / 60_000) * 60_000 + 1_000);
  const host = { Authorization: `Bearer ${await issueTestHostToken(secretBytes, { sub: 'member-host' })}` };
  const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: host });
  await seatTwo(lobby, 'counter', matchID);
  const endpoint = `${url}/games/counter/${matchID}/seats/1/link`;
  let memberNumber = 0;
  // Each member may try 10 times a minute; a client (IP bucket) 30 times.
  const member = async () => `Bearer ${await issueTestHostToken(secretBytes, { sub: `member-${++memberNumber}` })}`;
  const attempt = (authorization: string, headers: Record<string, string> = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authorization, ...headers },
    body: JSON.stringify({ credentials: 'wrong-credential-fixture' }),
  }).then((res) => res.status);
  const fillBucket = async (headers: Record<string, string>, count: number) => {
    let authorization = '';
    for (let i = 0; i < count; i++) {
      if (i % 10 === 0) authorization = await member();
      expect(await attempt(authorization, headers)).toBe(403);
    }
  };
  return { attempt, fillBucket, probe: await member() };
}

it('on Fly, keys the per-client seat link limit on Fly-Client-IP, ignores X-Forwarded-For and falls back to the socket address', async () => {
  const { attempt, fillBucket, probe } = await seatLinkAttempts({ ...MEMBER_ENV, FLY_APP_NAME: 'osv-test' });

  await fillBucket({ 'Fly-Client-IP': '203.0.113.1' }, 30);
  expect(await attempt(probe, { 'Fly-Client-IP': '203.0.113.1' })).toBe(429);
  expect(await attempt(probe, { 'Fly-Client-IP': '203.0.113.1', 'X-Forwarded-For': '198.51.100.9' })).toBe(429);
  // A distinct Fly client, and the shared proxy address, each have their own bucket.
  expect(await attempt(probe, { 'Fly-Client-IP': '203.0.113.2' })).toBe(403);
  expect(await attempt(probe)).toBe(403);

  // Without Fly-Client-IP the socket address is the key; X-Forwarded-For cannot escape it.
  await fillBucket({}, 29); // the probe above already used one attempt here
  expect(await attempt(probe)).toBe(429);
  expect(await attempt(probe, { 'X-Forwarded-For': '198.51.100.10' })).toBe(429);
  expect(await attempt(probe, { 'Fly-Client-IP': '203.0.113.3' })).toBe(403);
});

it('off Fly, ignores a client-supplied Fly-Client-IP and keys the limit on the socket address', async () => {
  const { attempt, fillBucket, probe } = await seatLinkAttempts(MEMBER_ENV);

  // Rotating the header does not give a client fresh buckets.
  for (let i = 0; i < 3; i++) await fillBucket({ 'Fly-Client-IP': `203.0.113.${i * 10 + 1}` }, 10);
  expect(await attempt(probe)).toBe(429);
  expect(await attempt(probe, { 'Fly-Client-IP': '203.0.113.99' })).toBe(429);
});

describe('member host on create (DB-A1, DB-C1)', () => {
  it('stores only a verified member host and ignores body identity', async () => {
    const sql = new FakeMatchesSql();
    const { lobby } = await start([counter], MEMBER_ENV, sql);
    const valid = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const wrongAud = await issueTestHostToken(secretBytes, { sub: 'member-2', aud: 'elsewhere' });
    const forgedBody = { numPlayers: 2, hostUserId: 'forged', setupData: { hostUserId: 'forged' } };

    const member = await lobby.createMatch('counter', forgedBody, { headers: { Authorization: `Bearer ${valid}` } });
    const invalid = await lobby.createMatch('counter', forgedBody, { headers: { Authorization: `Bearer ${wrongAud}` } });
    const guest = await lobby.createMatch('counter', forgedBody);

    expect(sql.rows.get(member.matchID)?.host_user_id).toBe('member-1');
    // Invalid token: still HTTP 200 (createMatch resolved), but a guest match with no row.
    expect(sql.rows.has(invalid.matchID)).toBe(false);
    expect(sql.rows.has(guest.matchID)).toBe(false);
    expect(Array.from(sql.rows.values()).map((row) => row.host_user_id)).not.toContain('forged');
  });
});

describe('restart restore (DB-A2)', () => {
  it('returns 503 for a saved match until its database lookup can complete', async () => {
    const sql = new FakeMatchesSql();
    const first = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await first.lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [credentials] = await seatTwo(first.lobby, 'counter', matchID);
    await first.running.stop();

    const second = await start([counter], MEMBER_ENV, sql);
    sql.failAll = true;
    await expect(second.lobby.getMatch('counter', matchID)).rejects.toThrow('HTTP status 503');
    sql.failAll = false;
    await expect(second.lobby.getMatch('counter', matchID)).resolves.toMatchObject({ matchID });
    await expect(second.lobby.updatePlayer('counter', matchID, { playerID: '0', credentials, newName: 'Alice' }))
      .resolves.toBeUndefined();
    await expect(second.lobby.getMatch('counter', 'missing')).rejects.toThrow('HTTP status 404');
  });

  it('restores a member-hosted match with the original seat credentials; a guest match is gone', async () => {
    const sql = new FakeMatchesSql();
    const first = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await first.lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const guestMatch = await first.lobby.createMatch('counter', { numPlayers: 2 });
    const [credA, credB] = await seatTwo(first.lobby, 'counter', matchID);
    const alice = connect(first.url, counter, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    alice.moves.bump();
    await until(() => sql.rows.get(matchID)?.state_id === 1);
    clients.splice(0).forEach((client) => client.stop());
    await first.running.stop(1_000);

    const second = await start([counter], MEMBER_ENV, sql);
    const restoredAlice = connect(second.url, counter, matchID, '0', credA);
    await until(() => restoredAlice.getState()?.G.n === 1);
    // Both guests (seat holders) still move with their original credentials.
    restoredAlice.moves.bump();
    await until(() => restoredAlice.getState()!.G.n === 2);
    restoredAlice.events.endTurn!();
    const restoredBob = connect(second.url, counter, matchID, '1', credB);
    await until(() => restoredBob.getState()?.ctx.currentPlayer === '1');
    restoredBob.moves.bump();
    await until(() => restoredBob.getState()!.G.n === 3);
    await until(() => sql.rows.get(matchID)?.state_id === restoredBob.getState()!._stateID);
    // The restored metadata still enforces the original credentials.
    await expect(second.lobby.updatePlayer('counter', matchID, { playerID: '1', credentials: 'not-the-credential', newName: 'Mallory' }))
      .rejects.toThrow();
    await second.lobby.updatePlayer('counter', matchID, { playerID: '1', credentials: credB, newName: 'Bobby' });

    await expect(second.lobby.getMatch('counter', guestMatch.matchID)).rejects.toThrow();
  });
});

it('closes an open lobby event stream before flushing pending writes', async () => {
  const sql = new FakeMatchesSql();
  const { running, url, lobby } = await start([counter], MEMBER_ENV, sql);
  const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
  const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
  const state = (await running.server.db.fetch(matchID, { state: true })).state;
  sql.failNext();
  await running.server.db.setState(matchID, { ...state, _stateID: 1 });
  expect(sql.rows.get(matchID)?.state_id).toBe(0);

  const abort = new AbortController();
  try {
    const stream = await fetch(`${url}/lobby/updates`, { signal: abort.signal });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await expect(running.stop(500)).resolves.toBe(true);
    expect(sql.rows.get(matchID)?.state_id).toBe(1);
  } finally {
    abort.abort();
  }
});

it('stops in time while a browser holds an unused or a busy keep-alive connection', async () => {
  const { running } = await start([counter], {});
  let started = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  running.server.router.get('/slow', async (ctx) => {
    started = true;
    await released;
    ctx.body = 'ok';
  });
  const unused = connectTcp(running.port, 'localhost');
  const busy = connectTcp(running.port, 'localhost');
  let response = '';
  busy.on('data', (data) => { response += data; });
  await Promise.all([once(unused, 'connect'), once(busy, 'connect')]);
  busy.write('GET /slow HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
  await until(() => started);

  const stopped = running.stop(1_000);
  release();
  await expect(stopped).resolves.toBe(true);
  expect(response).toMatch(/^HTTP\/1\.1 200[\s\S]*ok$/);
  await Promise.all([unused, busy].map((socket) => socket.closed || once(socket, 'close')));
});

it('answers every pipelined request on a connection before shutdown drops it', async () => {
  const { running } = await start([counter], {});
  const started: string[] = [];
  const releases: Record<string, () => void> = {};
  for (const name of ['a', 'b']) {
    const gate = new Promise<void>((resolve) => { releases[name] = resolve; });
    running.server.router.get('/pipe-' + name, async (ctx) => {
      started.push(name);
      await gate;
      ctx.body = 'done-' + name;
    });
  }
  const socket = connectTcp(running.port, 'localhost');
  let response = '';
  socket.on('data', (data) => { response += data; });
  await once(socket, 'connect');
  socket.write('GET /pipe-a HTTP/1.1\r\nHost: localhost\r\n\r\nGET /pipe-b HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(() => started.includes('a'));

  const stopped = running.stop(2_000);
  releases.a();
  await until(() => response.includes('done-a'));
  releases.b();
  await expect(stopped).resolves.toBe(true);
  await (socket.closed || once(socket, 'close'));
  expect(response).toContain('done-a');
  expect(response).toContain('done-b');
});

describe('client prediction and reconciliation (DB-C5, DB-C7)', () => {
  it('predicts a public move before the delayed server result, then matches the server', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby, running } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [credA, credB] = await seatTwo(lobby, 'counter', matchID);
    const alice = connect(url, counter, matchID, '0', credA);
    const bob = connect(url, counter, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));

    sql.writeDelayMs = 200;
    alice.moves.bump();
    // Predicted right after the action is sent, before the server result.
    expect(alice.getState()!.G.n).toBe(1);
    expect(bob.getState()!.G.n).toBe(0);
    await until(() => bob.getState()!.G.n === 1);
    const server = await running.persistence.store!.fetch(matchID, { state: true });
    expect(alice.getState()!.G).toEqual(server.state.G);
    expect(alice.getState()!._stateID).toBe(server.state._stateID);

    // Hard reject: PostgreSQL is ahead. The predicting client reconciles to it.
    sql.writeDelayMs = 0;
    const row = sql.rows.get(matchID)!;
    row.state_id = 50;
    Object.assign(row.state as object, { G: { n: 40 }, _stateID: 50 });
    alice.moves.bump();
    expect(alice.getState()!.G.n).toBe(2);
    await until(() => alice.getState()!.G.n === 40);
    expect(alice.getState()!._stateID).toBe(50);
    // The rejected move was never published to the other seat.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(bob.getState()!.G.n).toBe(1);
  });

  it('runs hidden-info OSV moves only on the server and reveals no other hand (DB-C5-H)', async () => {
    const { url, lobby, running } = await start([game], {});
    const { matchID } = await lobby.createMatch(game.name!, { numPlayers: 2 });
    const [credA, credB] = await seatTwo(lobby, game.name!, matchID);
    const alice = connect(url, game, matchID, '0', credA);
    const bob = connect(url, game, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
    const before = alice.getState()!;

    alice.moves.endActionTurn();
    // client: false — nothing runs locally; the state is unchanged until the broadcast.
    expect(alice.getState()!._stateID).toBe(before._stateID);
    expect(alice.getState()!.ctx.currentPlayer).toBe('0');
    await until(() => alice.getState()!.ctx.currentPlayer === '1');

    const server = (await running.server.db.fetch(matchID, { state: true })).state;
    for (const [client, seat] of [[alice, '0'], [bob, '1']] as const) {
      await until(() => client.getState()!._stateID === server._stateID);
      expect(client.getState()!.G).toEqual(playerView({ G: server.G, ctx: server.ctx, playerID: seat }));
      const other = seat === '0' ? '1' : '0';
      expect((client.getState()!.G as { players: Record<string, { hand?: unknown }> }).players[other].hand).toBeUndefined();
      expect((client.getState()!.G as { decks?: unknown }).decks).toBeUndefined();
    }
  });
});

describe('sleeping or hanging database', () => {
  it('publishes moves promptly while every database write hangs, then saves the latest state once it wakes', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby, running } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [credA, credB] = await seatTwo(lobby, 'counter', matchID);
    const alice = connect(url, counter, matchID, '0', credA);
    const bob = connect(url, counter, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));

    // Every write now waits on a database that does not answer (asleep, or a
    // pool whose connect takes far longer than a move should).
    let wake!: () => void;
    sql.writeGate = new Promise((resolve) => { wake = resolve; });
    const started = Date.now();
    for (let n = 1; n <= 3; n++) {
      alice.moves.bump();
      await until(() => bob.getState()!.G.n === n, 2_000, `move ${n} reaches the other seat`);
    }
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(alice.getState()!.G.n).toBe(3);
    expect(sql.rows.get(matchID)!.state_id).toBe(0);
    expect(await health(url)).toBe('degraded');

    wake();
    sql.writeGate = undefined;
    await until(() => sql.rows.get(matchID)?.state_id === 3);
    expect(running.persistence.store!.unsavedMatchIDs()).toEqual([]);
  });

  it('resyncs every client when a move published past the deadline is later rejected as stale', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [credA, credB] = await seatTwo(lobby, 'counter', matchID);
    const alice = connect(url, counter, matchID, '0', credA);
    const bob = connect(url, counter, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
    await until(() => sql.rows.get(matchID) !== undefined);

    let wake!: () => void;
    sql.writeGate = new Promise((resolve) => { wake = resolve; });
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 1, 2_000, 'move reaches the other seat');

    // Meanwhile another writer moved the stored match to state 9.
    const row = sql.rows.get(matchID)!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
    sql.writeGate = undefined;
    wake();

    for (const client of [alice, bob]) {
      await until(() => client.getState()!._stateID === 9 && client.getState()!.G.n === 42, 2_000, 'client resynced');
    }
    // Play continues from the authoritative state.
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 43, 2_000, 'next move after resync');
    await until(() => sql.rows.get(matchID)!.state_id === 10);
  });

  async function lateStaleTable() {
    const sql = new FakeMatchesSql();
    const { url, lobby } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [credA, credB] = await seatTwo(lobby, 'counter', matchID);
    const alice = connect(url, counter, matchID, '0', credA);
    const bob = connect(url, counter, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
    await until(() => sql.rows.get(matchID) !== undefined);
    let wake!: () => void;
    sql.writeGate = new Promise((resolve) => { wake = resolve; });
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 1, 2_000, 'move reaches the other seat');
    // Meanwhile another writer moved the stored match to state 9.
    const row = sql.rows.get(matchID)!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
    const open = () => { sql.writeGate = undefined; wake(); };
    return { sql, lobby, matchID, alice, bob, open, credA, credB };
  }
  const resynced = async (...players: ReturnType<typeof connect>[]) => {
    for (const client of players) {
      await until(() => client.getState()!._stateID === 9 && client.getState()!.G.n === 42, 2_000, 'client resynced');
    }
  };

  it('retries the resync when reloading the rejected match fails once, and keeps live seats connected', async () => {
    const { sql, lobby, matchID, alice, bob, open } = await lateStaleTable();
    sql.failReadsNext(1); // the reload after the stale rejection hits one transient error
    open();
    await resynced(alice, bob);
    // The reloaded seats still have open sockets: the lobby must not see an abandoned table.
    const { players } = await lobby.getMatch('counter', matchID);
    expect(players.map((p) => p.isConnected)).toEqual([true, true]);
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 43, 2_000, 'next move after resync');
    await until(() => sql.rows.get(matchID)!.state_id === 10);
  });

  it('resyncs on the next update once timed resync retries are used up', async () => {
    const tries = RESYNC_RETRY.timedTries;
    RESYNC_RETRY.timedTries = 0;
    try {
      const { sql, alice, bob, open } = await lateStaleTable();
      sql.failReadsNext(1);
      open();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(bob.getState()!._stateID).toBe(1); // still on the rejected state
      alice.moves.bump(); // refused on its state ID, but brings the authoritative state
      await resynced(alice, bob);
      alice.moves.bump();
      await until(() => bob.getState()!.G.n === 43, 2_000, 'next move after resync');
    } finally {
      RESYNC_RETRY.timedTries = tries;
    }
  });

  it('forgets a pending resync once every player has left and the match is wiped', async () => {
    const tries = RESYNC_RETRY.timedTries;
    RESYNC_RETRY.timedTries = 0;
    try {
      const { sql, lobby, matchID, open, credA, credB } = await lateStaleTable();
      sql.failReadsNext(1);
      open();
      await until(() => hasPendingResync(matchID), 2_000, 'resync left pending');
      clients.splice(0).forEach((client) => client.stop());
      await lobby.leaveMatch('counter', matchID, { playerID: '0', credentials: credA });
      await lobby.leaveMatch('counter', matchID, { playerID: '1', credentials: credB });
      expect(hasPendingResync(matchID)).toBe(false);
    } finally {
      RESYNC_RETRY.timedTries = tries;
    }
  });

  it('writes moves and a lobby leave queued behind a failed background write', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [credA, credB] = await seatTwo(lobby, 'counter', matchID);
    const alice = connect(url, counter, matchID, '0', credA);
    const bob = connect(url, counter, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
    await until(() => sql.rows.get(matchID) !== undefined);

    let wake!: () => void;
    sql.writeGate = new Promise((resolve) => { wake = resolve; });
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 1, 2_000, 'move 1');
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 2, 2_000, 'move 2');
    const leave = lobby.leaveMatch('counter', matchID, { playerID: '1', credentials: credB });
    leave.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    sql.failNext(1); // the write in flight (move 1) fails once
    sql.writeGate = undefined;
    wake();
    await expect(leave).resolves.toBeUndefined();
    const stored = sql.rows.get(matchID)!;
    expect(stored.state_id).toBe(2);
    expect((stored.metadata as { players: Record<string, { name?: string }> }).players[1].name).toBeUndefined();
  });

  it('keeps lobby leave waiting for the write, so a stale rejection is not reported as success', async () => {
    const sql = new FakeMatchesSql();
    const { lobby } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const [, credB] = await seatTwo(lobby, 'counter', matchID);
    await until(() => sql.rows.get(matchID) !== undefined);

    let wake!: () => void;
    sql.writeGate = new Promise((resolve) => { wake = resolve; });
    let settled = false;
    const leave = lobby.leaveMatch('counter', matchID, { playerID: '1', credentials: credB }).finally(() => { settled = true; });
    leave.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_000)); // well past the 300 ms move deadline
    expect(settled).toBe(false);

    const row = sql.rows.get(matchID)!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9 } as never;
    sql.writeGate = undefined;
    wake();
    await expect(leave).rejects.toThrow();
    const players = (await lobby.getMatch('counter', matchID)).players;
    expect(players.find((p) => p.id === 1)?.name).toBe('Bob');
  });
});

describe('end-game persistence status (DB-C9)', () => {
  it('reports an unsaved end-game state for a member table until a background retry lands', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby } = await start([counter], MEMBER_ENV, sql);
    const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
    const guest = await lobby.createMatch('counter', { numPlayers: 2 });
    const [cred] = await seatTwo(lobby, 'counter', matchID);
    const [guestCred] = await seatTwo(lobby, 'counter', guest.matchID);
    const alice = connect(url, counter, matchID, '0', cred);
    const guestAlice = connect(url, counter, guest.matchID, '0', guestCred);
    await until(() => Boolean(alice.getState()?.isConnected && guestAlice.getState()?.isConnected));
    const status = async (id: string) =>
      ((await (await fetch(`${url}/games/counter/${id}/persistence`)).json()) as { endGameUnsaved: boolean }).endGameUnsaved;

    // A mid-game failure never shows the warning.
    sql.failNext(1);
    alice.moves.bump();
    await until(() => alice.getState()!._stateID === 1);
    expect(await status(matchID)).toBe(false);

    // End-game write and its retry fail.
    sql.failNext(2);
    alice.events.endGame!({ winners: ['0'] });
    await until(() => Boolean(alice.getState()!.ctx.gameover));
    expect(await status(matchID)).toBe(true);
    await until(async () => !(await status(matchID)));
    expect(sql.rows.get(matchID)?.is_gameover).toBe(true);

    sql.failAll = true;
    guestAlice.events.endGame!({ winners: ['0'] });
    await until(() => Boolean(guestAlice.getState()!.ctx.gameover));
    expect(await status(guest.matchID)).toBe(false);
  });
});

// Every seat may move, so a test can broadcast from a seat that is not the old device.
const openCounter: Game<{ n: number }> = { ...counter, turn: { activePlayers: ActivePlayers.ALL } };

describe('moving a seat drops the old device (#573)', () => {
  async function seated() {
    const sql = new FakeMatchesSql();
    const { running, url, lobby } = await start([openCounter], MEMBER_ENV, sql, new FakeSeatsSql());
    const auth = { headers: { Authorization: `Bearer ${await issueTestHostToken(secretBytes, { sub: 'member-1' })}` } };
    const { matchID } = await lobby.createMatch('counter', { numPlayers: 2 }, auth);
    const alice = await lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice' }, auth);
    const bob = await lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Bob' });
    const move = async () => {
      const response = await fetch(`${url}/games/counter/${matchID}/seats/0/move`, {
        method: 'POST',
        headers: { ...auth.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true, expectedSeatVersion: 0 }),
      });
      return (await response.json()) as { playerCredentials: string };
    };
    return { sql, running, url, lobby, matchID, auth, alice: alice.playerCredentials, bob: bob.playerCredentials, move };
  }
  const liveCount = (running: RunningGameServer, matchID: string) => running.persistence.store!.liveSeats(matchID).length;

  it('disconnects the old socket, refuses its moves and lets the new credential play', async () => {
    const { running, url, matchID, alice, bob, move } = await seated();
    const old = connect(url, openCounter, matchID, '0', alice);
    const other = connect(url, openCounter, matchID, '1', bob);
    await until(() => Boolean(old.getState()?.isConnected && other.getState()?.isConnected));
    const { playerCredentials } = await move();
    await until(() => liveCount(running, matchID) === 1, 4_000, 'old socket dropped');
    old.moves.bump();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(other.getState()!.G.n).toBe(0);
    const fresh = connect(url, openCounter, matchID, '0', playerCredentials);
    await until(() => Boolean(fresh.getState()?.isConnected));
    fresh.moves.bump();
    await until(() => other.getState()!.G.n === 1);
  });

  it('ends up disconnecting a sync that validated before the move landed, and it gets no later broadcast', async () => {
    const { running, url, matchID, alice, bob, move } = await seated();
    const { PersistentMaster } = jest.requireActual('./persistence/persistentMaster') as typeof import('./persistence/persistentMaster');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = PersistentMaster.prototype.onSync;
    let held = false;
    jest.spyOn(PersistentMaster.prototype, 'onSync').mockImplementation(async function (this: InstanceType<typeof PersistentMaster>, ...args) {
      const result = await original.apply(this, args);
      if (args[1] === '0' && args[2] === alice && !held) {
        held = true;
        await gate;
      }
      return result;
    });
    const other = connect(url, openCounter, matchID, '1', bob);
    await until(() => Boolean(other.getState()?.isConnected));
    const old = connect(url, openCounter, matchID, '0', alice);
    await until(() => held);
    const { playerCredentials } = await move();
    // Broadcast while the re-check is still queued behind nothing: the socket is not registered.
    other.moves.bump();
    await until(() => other.getState()!.G.n === 1);
    release();
    await until(() => old.getState()?.isConnected === false || liveCount(running, matchID) === 1, 4_000, 'old sync settled');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(running.persistence.store!.liveSeats(matchID).some((seat) => seat.credentials === alice)).toBe(false);
    other.moves.bump();
    await until(() => other.getState()!.G.n === 2);
    expect(old.getState()?.G?.n ?? 0).toBeLessThan(2);
    const fresh = connect(url, openCounter, matchID, '0', playerCredentials);
    await until(() => fresh.getState()?.G?.n === 2);
  });

  describe('a resync after the seat changed hands in the database', () => {
    /** A raw socket, so every frame the server sends is seen. */
    function raw(url: string) {
      const frames: { type: string; args: unknown[] }[] = [];
      const socket = io(`${url}/counter`, { transports: ['websocket'], reconnection: false });
      clients.push({ stop: () => socket.close() });
      for (const type of ['sync', 'update', 'patch']) socket.on(type, (...args) => frames.push({ type, args }));
      return { socket, frames };
    }
    const bump = (matchID: string, playerID: string, credentials: string, stateID: number) =>
      [{ type: 'MAKE_MOVE', payload: { type: 'bump', args: [], playerID, credentials } }, stateID, matchID, playerID];

    /** One stored move; then another process is ahead and seat 0 has a new credential there. */
    async function takenOver() {
      const match = await seated();
      const { sql, running, url, matchID, alice, bob } = match;
      const old = raw(url);
      const other = raw(url);
      old.socket.emit('sync', matchID, '0', alice, 2);
      other.socket.emit('sync', matchID, '1', bob, 2);
      await until(() => liveCount(running, matchID) === 2, 4_000, 'both seats registered');
      other.socket.emit('update', ...bump(matchID, '1', bob, 0));
      await until(() => sql.rows.get(matchID)?.state_id === 1);
      await until(() => [old, other].every(({ frames }) => frames.some(({ type }) => type === 'update')));
      old.frames.length = 0;
      other.frames.length = 0;
      const takeOver = () => {
        const row = sql.rows.get(matchID)!;
        row.state_id = 9;
        row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
        (row.metadata as { players: Record<string, { credentials?: string }> }).players[0].credentials = storedCredential('moved-elsewhere');
        old.frames.length = 0;
        other.frames.length = 0;
      };
      return { ...match, old, other, takeOver };
    }

    it('disconnects the old device that sent the stale move, without the state or the history', async () => {
      const { running, matchID, alice, old, other, takeOver } = await takenOver();
      takeOver();
      old.socket.emit('update', ...bump(matchID, '0', alice, 1));
      await until(() => !old.socket.connected, 4_000, 'old device dropped');
      expect(old.frames).toEqual([]);
      expect(other.socket.connected).toBe(true);
      expect(liveCount(running, matchID)).toBe(1);
    });

    it('disconnects the old device before a late resync reaches the other players', async () => {
      const { sql, matchID, bob, old, other, takeOver } = await takenOver();
      let release!: () => void;
      sql.writeGate = new Promise((resolve) => { release = resolve; });
      other.socket.emit('update', ...bump(matchID, '1', bob, 1));
      await until(() => [old, other].every(({ frames }) => frames.some(({ type }) => type === 'update')), 4_000, 'move published before its write');
      takeOver();
      sql.writeGate = undefined;
      release();
      await until(() => other.frames.length > 0 && !old.socket.connected, 4_000, 'resynced');
      expect(other.frames).toMatchObject([{ type: 'sync', args: [matchID, { state: { _stateID: 9 }, log: [{ _stateID: 0 }] }] }]);
      expect(old.frames).toEqual([]);
    });

    it('answers nothing to a socket that never synced and sends the old credential', async () => {
      const { url, matchID, alice, takeOver } = await takenOver();
      const stranger = raw(url);
      await until(() => stranger.socket.connected);
      takeOver();
      const rejected = jest.mocked(console.warn);
      rejected.mockClear();
      stranger.socket.emit('update', ...bump(matchID, '0', alice, 1));
      await until(() => rejected.mock.calls.some(([text]) => String(text).startsWith('Stale match state rejected')));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(stranger.frames).toEqual([]);
    });
  });

  it('keeps no match queue after moves in rooms nobody is connected to', async () => {
    const { running, url, auth, move } = await seated();
    expect((await move()).playerCredentials).toBeTruthy();
    const missing = await fetch(`${url}/games/counter/no-such-room/seats/0/move`, {
      method: 'POST',
      headers: { ...auth.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, expectedSeatVersion: 0 }),
    });
    expect(missing.status).toBe(404);
    const { perMatchQueue } = running.server.transport as unknown as { perMatchQueue: Map<string, unknown> };
    await until(() => perMatchQueue.size === 0);
  });

  it('keeps later writes behind a move stalled in SQL, even when the last socket leaves or re-syncs', async () => {
    const { sql, running, url, lobby, matchID, alice, move } = await seated();
    const old = connect(url, openCounter, matchID, '0', alice);
    await until(() => Boolean(old.getState()?.isConnected));
    let release!: () => void;
    sql.writeGate = new Promise<void>((resolve) => { release = resolve; });
    const moving = move();
    await new Promise((resolve) => setTimeout(resolve, 50));
    old.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = connect(url, openCounter, matchID, '0', alice);
    await new Promise((resolve) => setTimeout(resolve, 50));
    sql.writeGate = undefined;
    release();
    const { playerCredentials } = await moving;
    await until(() => liveCount(running, matchID) === 0, 4_000, 'stale sockets gone');
    void again;
    const stored = (await lobby.getMatch('counter', matchID)).players[0] as { isConnected?: boolean };
    expect(stored.isConnected).toBe(false);
    const row = sql.rows.get(matchID)!;
    expect(JSON.stringify(row.metadata)).toContain(storedCredential(playerCredentials));
    expect(JSON.stringify(row.metadata)).not.toContain(alice);
    const fresh = connect(url, openCounter, matchID, '0', playerCredentials);
    await until(() => Boolean(fresh.getState()?.isConnected));
    await until(() => ((sql.rows.get(matchID)!.metadata as { players: Record<string, { isConnected?: boolean }> }).players[0].isConnected) === true);
  });
});
