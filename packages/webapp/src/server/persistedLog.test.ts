import { randomBytes } from 'node:crypto';
import type { Game } from 'boardgame.io';
import { Client, LobbyClient } from 'boardgame.io/client';
import { Master } from 'boardgame.io/master';
import { SocketIO } from 'boardgame.io/multiplayer';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { hashCredential, storedCredential } from './persistence/seatCredential';
import { issueTestHostToken } from './persistence/testHostToken';
import { startGameServer, type RunningGameServer } from './gameServer';

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));

const SECRET = randomBytes(32).toString('base64url');
const secretBytes = new TextEncoder().encode(SECRET);
const ENV = { MATCH_PERSISTENCE: 'member', DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', GAME_SERVER_AUTH_SECRET: SECRET };

const counter: Game<{ n: number }> = {
  name: 'counter',
  minPlayers: 2,
  maxPlayers: 4,
  setup: () => ({ n: 0 }),
  moves: { bump: ({ G }) => { G.n += 1; } },
};

const servers: RunningGameServer[] = [];
const clients: { stop(): void }[] = [];

async function start(sql: FakeMatchesSql, seats: FakeSeatsSql) {
  const running = await startGameServer({
    games: [counter], port: 0, origins: [], env: ENV,
    storeOverrides: { sql, seats, endGameRetryDelaysMs: [1], backgroundRetryMs: 30, backgroundRetryMaxMs: 60 },
  });
  servers.push(running);
  const url = `http://localhost:${running.port}`;
  return { running, url, lobby: new LobbyClient({ server: url }) };
}

function connect(url: string, matchID: string, playerID: string | undefined, credentials?: string) {
  const client = Client({ game: counter, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
  client.start();
  clients.push(client);
  return client;
}

async function until(check: () => boolean, timeoutMs = 3_000, label = check.toString()) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`condition not met in time: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function table() {
  const sql = new FakeMatchesSql();
  const seats = new FakeSeatsSql();
  const first = await start(sql, seats);
  const token = await issueTestHostToken(secretBytes, { sub: 'member-1' });
  const { matchID } = await first.lobby.createMatch('counter', { numPlayers: 2 }, { headers: { Authorization: `Bearer ${token}` } });
  const a = await first.lobby.joinMatch('counter', matchID, { playerID: '0', playerName: 'Alice' });
  const b = await first.lobby.joinMatch('counter', matchID, { playerID: '1', playerName: 'Bob' });
  return { sql, seats, first, matchID, credA: a.playerCredentials, credB: b.playerCredentials };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  clients.splice(0).forEach((client) => { try { client.stop(); } catch { /* already stopped */ } });
  await Promise.all(servers.splice(0).map((running) => running.stop(1_000)));
  jest.restoreAllMocks();
});

describe('game history and hashed credentials survive a restart', () => {
  it('restores the history for players and spectators, and keeps the old credentials working', async () => {
    const { sql, first, matchID, credA, credB } = await table();
    const alice = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    alice.moves.bump();
    await until(() => alice.getState()!.G.n === 1);
    alice.moves.bump();
    await until(() => sql.rows.get(matchID)?.state_id === 2);
    // What a page refresh shows before the restart.
    const refreshed = connect(first.url, matchID, '0', credA);
    await until(() => refreshed.getState()?.G.n === 2);
    const before = refreshed.log!.length;
    expect(before).toBe(2);

    // No plaintext credential anywhere in the stored row.
    const stored = JSON.stringify(sql.rows.get(matchID));
    expect(stored).not.toContain(credA);
    expect(stored).not.toContain(credB);
    expect(stored).toContain(storedCredential(credA));

    clients.splice(0).forEach((client) => client.stop());
    await first.running.stop(1_000);
    const second = await start(sql, new FakeSeatsSql());

    const restoredAlice = connect(second.url, matchID, '0', credA);
    const spectator = connect(second.url, matchID, undefined);
    await until(() => restoredAlice.getState()?.G.n === 2 && spectator.getState()?.G.n === 2);
    await pause(100);
    expect([restoredAlice.log!.length, spectator.log!.length]).toEqual([before, before]);
    restoredAlice.moves.bump();
    await until(() => restoredAlice.getState()!.G.n === 3);

    // The stored hash is not a credential.
    const stolen = connect(second.url, matchID, '0', storedCredential(credA));
    const stolenRaw = connect(second.url, matchID, '0', hashCredential(credA));
    await pause(300);
    expect(stolen.getState()?.isConnected).toBeFalsy();
    expect(stolenRaw.getState()?.isConnected).toBeFalsy();
    const attempt = await second.lobby
      .leaveMatch('counter', matchID, { playerID: '1', credentials: storedCredential(credB) })
      .catch((error: Error) => error);
    expect(attempt).toBeInstanceOf(Error);
    expect(String((attempt as Error).message)).not.toContain(storedCredential(credB));
    // Leaving with the real credential works.
    await second.lobby.leaveMatch('counter', matchID, { playerID: '1', credentials: credB });
  });

  it('answers a wrong credential with a fixed message that holds no credential', async () => {
    const { first, matchID } = await table();
    const response = await fetch(`${first.url}/games/counter/${matchID}/leave`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerID: '1', credentials: 'sentinel-wrong-credential' }),
    });
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).toContain('Invalid seat credential');
    expect(text).not.toContain('sentinel-wrong-credential');
    const logged = JSON.stringify([...(console.warn as jest.Mock).mock.calls, ...(console.error as jest.Mock).mock.calls, ...(console.info as jest.Mock).mock.calls]);
    expect(logged).not.toContain('sentinel-wrong-credential');
  });

  it('rejects an action with NUL or an unpaired surrogate before it reaches state or log', async () => {
    const { sql, first, matchID, credA } = await table();
    // The sender predicts its own moves, so it is discarded afterwards.
    const sender = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(sender.getState()?.isConnected));
    (sender.moves.bump as (...args: unknown[]) => void)('bad\u0000text');
    (sender.moves.bump as (...args: unknown[]) => void)({ extra: '\ud800' });
    await pause(200);
    sender.stop();
    const alice = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    const server = first.running.server.db;
    expect((await server.fetch(matchID, { state: true })).state._stateID).toBe(0);
    alice.moves.bump();
    await until(() => sql.rows.get(matchID)?.state_id === 1);
    expect(JSON.stringify(sql.rows.get(matchID)?.log)).not.toMatch(/\\u0000|ud800/i);
  });

  it('keeps the history when a stale write is rejected and the match is resynced', async () => {
    const { sql, first, matchID, credA, credB } = await table();
    const alice = connect(first.url, matchID, '0', credA);
    const bob = connect(first.url, matchID, '1', credB);
    await until(() => Boolean(alice.getState()?.isConnected && bob.getState()?.isConnected));
    alice.moves.bump();
    await until(() => sql.rows.get(matchID)?.state_id === 1);
    const settled = alice.log!.length;
    expect(settled).toBeGreaterThan(0);

    let wake!: () => void;
    sql.writeGate = new Promise((resolve) => { wake = resolve; });
    alice.moves.bump();
    await until(() => bob.getState()!.G.n === 2, 2_000, 'move reaches bob');
    const row = sql.rows.get(matchID)!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
    sql.writeGate = undefined;
    wake();
    await until(() => alice.getState()!._stateID === 9 && bob.getState()!._stateID === 9, 2_000, 'resynced');
    expect(alice.log!.length).toBeGreaterThanOrEqual(settled);
    expect(bob.log!.length).toBeGreaterThanOrEqual(settled);
  });
});

describe('a move made while another player is joining', () => {
  it.each(['1', undefined])('reaches the joining client (player %s)', async (playerID) => {
    const { first, matchID, credA, credB } = await table();
    const alice = connect(first.url, matchID, '0', credA);
    await until(() => Boolean(alice.getState()?.isConnected));
    // Hold the joiner between reading the state and registering for updates.
    const onSync = Master.prototype.onSync;
    let held = false;
    jest.spyOn(Master.prototype, 'onSync').mockImplementation(async function (this: Master, ...args) {
      const response = await onSync.apply(this, args);
      if (!held) {
        held = true;
        alice.moves.bump();
        alice.events.endTurn!();
        await until(() => alice.getState()!.ctx.currentPlayer === '1');
        await pause(100);
      }
      return response;
    });
    const joiner = connect(first.url, matchID, playerID, playerID === undefined ? undefined : credB);
    await until(() => joiner.getState()?.ctx.currentPlayer === '1', 2_000, 'joiner sees the move');
    expect(joiner.getState()!.G.n).toBe(1);
  });
});
