import { randomBytes } from 'node:crypto';
import type { Game } from 'boardgame.io';
import { Client, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import { summarizeResult } from '@/game/core/summarizeResult';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { issueTestHostToken } from './persistence/testHostToken';
import { startGameServer, type RunningGameServer } from './gameServer';

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));

const SECRET = randomBytes(32).toString('base64url');
const secretBytes = new TextEncoder().encode(SECRET);
const MEMBER_ENV = { MATCH_PERSISTENCE: 'member', DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', GAME_SERVER_AUTH_SECRET: SECRET };

type G = { n: number; table: { scoreBoard: Record<string, number> } };
const finishing: Game<G> = {
  name: 'finishing',
  minPlayers: 2,
  maxPlayers: 4,
  setup: () => ({ n: 0, table: { scoreBoard: { '0': 5, '1': 9, '2': 0 } } }),
  moves: {
    bump: ({ G }) => { G.n += 1; },
    finish: ({ events }) => { events.endGame({ winners: ['0'], note: 'anything' }); },
    finishNull: ({ events }) => { events.endGame(null as never); },
  },
};

const servers: RunningGameServer[] = [];
const clients: { stop(): void }[] = [];

async function start(env: Record<string, string | undefined>, sql?: FakeMatchesSql) {
  const running = await startGameServer({
    games: [finishing],
    port: 0,
    origins: [],
    env,
    summarizeResult,
    storeOverrides: sql ? { sql, seats: new FakeSeatsSql(), endGameRetryDelaysMs: [1], backgroundRetryMs: 30, backgroundRetryMaxMs: 60 } : {},
  });
  servers.push(running);
  const url = `http://localhost:${running.port}`;
  return { running, url, lobby: new LobbyClient({ server: url }) };
}

const connect = (url: string, matchID: string, playerID: string | undefined, credentials?: string) => {
  const client = Client({ game: finishing, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
  client.start();
  clients.push(client);
  return client;
};

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function finishedMatch(env: Record<string, string | undefined>, sql: FakeMatchesSql | undefined, member: boolean, move = 'finish') {
  const ctx = await start(env, sql);
  const init = member ? { headers: { Authorization: `Bearer ${await issueTestHostToken(secretBytes, { sub: 'member-1' })}` } } : undefined;
  const { matchID } = await ctx.lobby.createMatch('finishing', { numPlayers: 3 }, init);
  const a = await ctx.lobby.joinMatch('finishing', matchID, { playerID: '0', playerName: 'Alice' });
  const b = await ctx.lobby.joinMatch('finishing', matchID, { playerID: '1', playerName: 'Bob' });
  const alice = connect(ctx.url, matchID, '0', a.playerCredentials);
  await until(() => Boolean(alice.getState()?.isConnected));
  (alice.moves as Record<string, () => void>)[move]();
  await until(() => alice.getState()?.ctx.gameover !== undefined);
  return { ...ctx, matchID, alice, init, creds: [a.playerCredentials, b.playerCredentials] };
}

beforeEach(() => {
  for (const level of ['warn', 'info', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  clients.splice(0).forEach((client) => { try { client.stop(); } catch { /* stopped by the test */ } });
  await Promise.all(servers.splice(0).map((running) => running.stop(1_000)));
  jest.restoreAllMocks();
});

describe('GET /games/:name/:id/result (END-A7, END-A8)', () => {
  it('returns only names, scores, ranks and winners of a finished member match', async () => {
    const { url, matchID } = await finishedMatch(MEMBER_ENV, new FakeMatchesSql(), true);
    const response = await fetch(`${url}/games/finishing/${matchID}/result`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(['endedAt', 'players', 'winners']);
    // The winners come from the scoreboard (Bob), not from what the browser sent.
    expect(body.winners).toEqual(['1']);
    expect(body.players).toEqual([
      { playerID: '1', nickname: 'Bob', score: 9, rank: 1 },
      { playerID: '0', nickname: 'Alice', score: 5, rank: 2 },
      { playerID: '2', nickname: '玩家 2', score: 0, rank: 3 },
    ]);
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/credential|member-1|sha256|anything/i);
  });

  it('is 404 for an unknown, unfinished, guest-hosted or persistence-off match, and 503 when unreadable', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby, matchID } = await finishedMatch(MEMBER_ENV, sql, true);
    const init = { headers: { Authorization: `Bearer ${await issueTestHostToken(secretBytes, { sub: 'member-1' })}` } };
    const open = (await lobby.createMatch('finishing', { numPlayers: 2 }, init)).matchID;
    const get = (id: string) => fetch(`${url}/games/finishing/${id}/result`).then((r) => r.status);
    expect(await get('nope')).toBe(404);
    expect(await get(open)).toBe(404);
    expect(await get(matchID)).toBe(200);

    const guest = await finishedMatch(MEMBER_ENV, new FakeMatchesSql(), false);
    expect(await fetch(`${guest.url}/games/finishing/${guest.matchID}/result`).then((r) => r.status)).toBe(404);
    const off = await finishedMatch({}, undefined, false);
    expect(await fetch(`${off.url}/games/finishing/${off.matchID}/result`).then((r) => r.status)).toBe(404);
  });

  it('reads from the database after the match left memory and 503s while it cannot be read', async () => {
    const sql = new FakeMatchesSql();
    const first = await finishedMatch(MEMBER_ENV, sql, true);
    await first.running.stop(1_000);
    const second = await start(MEMBER_ENV, sql);
    expect(await fetch(`${second.url}/games/finishing/${first.matchID}/result`).then((r) => r.status)).toBe(200);
    sql.failAll = true;
    const third = await start(MEMBER_ENV, sql);
    expect(await fetch(`${third.url}/games/finishing/${first.matchID}/result`).then((r) => r.status)).toBe(503);
  });
});

describe.each([['member', true], ['guest', false]])('after the game ends in a %s room (END-A5)', (_name, member) => {
  it.each(['finish', 'finishNull'])('refuses a join of an open seat (%s)', async (move) => {
    const sql = member ? new FakeMatchesSql() : undefined;
    const { lobby, matchID } = await finishedMatch(member ? MEMBER_ENV : {}, sql, member, move);
    await expect(lobby.joinMatch('finishing', matchID, { playerID: '2', playerName: 'Late' }))
      .rejects.toThrow(/409|已經結束|ended/);
  });

  it('refuses a move', async () => {
    const { alice } = await finishedMatch(member ? MEMBER_ENV : {}, member ? new FakeMatchesSql() : undefined, member);
    const before = alice.getState()!.G.n;
    alice.moves.bump();
    await sleep(100);
    expect(alice.getState()!.G.n).toBe(before);
  });
});

describe('a match that is not there is not created by a sync', () => {
  it.each([['member', MEMBER_ENV], ['guest-only server', {}]])('%s: a player or watcher syncing an unknown room gets nothing', async (_n, env) => {
    const { url, lobby } = await start(env, env === MEMBER_ENV ? new FakeMatchesSql() : undefined);
    connect(url, 'ghost-room', '0', 'whatever');
    connect(url, 'ghost-room', undefined);
    await sleep(200);
    await expect(lobby.getMatch('finishing', 'ghost-room')).rejects.toThrow();
    expect((await lobby.listMatches('finishing')).matches).toEqual([]);
  });
});

describe('a finished room with nobody seated is watch-only', () => {
  it('refuses a player socket, playAgain, update and rename with no or old credentials; metadata is unchanged', async () => {
    const sql = new FakeMatchesSql();
    const { url, lobby, matchID, creds, alice } = await finishedMatch(MEMBER_ENV, sql, true);
    alice.stop();
    await lobby.leaveMatch('finishing', matchID, { playerID: '0', credentials: creds[0] });
    await lobby.leaveMatch('finishing', matchID, { playerID: '1', credentials: creds[1] });
    const stored = () => JSON.stringify((sql.rows.get(matchID)!.metadata as { players: unknown }).players);
    expect(stored()).not.toMatch(/credentials|Alice|Bob/);
    const before = stored();
    const post = (path: string, body: object) => fetch(`${url}/games/finishing/${matchID}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.status);
    for (const credentials of [undefined, creds[0]]) {
      expect(await post('playAgain', { playerID: '0', credentials })).toBeGreaterThanOrEqual(400);
      expect(await post('update', { playerID: '0', credentials, newName: 'Mallory' })).toBeGreaterThanOrEqual(400);
      expect(await post('rename', { playerID: '0', credentials, newName: 'Mallory' })).toBeGreaterThanOrEqual(400);
      expect(await post('leave', { playerID: '0', credentials })).toBeGreaterThanOrEqual(400);
    }
    expect(stored()).toBe(before);
    expect(sql.rows.get(matchID)!.abandoned).toBe(false);

    const intruder = connect(url, matchID, '0');
    await sleep(200);
    expect(intruder.getState()?.isConnected ?? false).toBe(false);
    const watcher = connect(url, matchID, undefined);
    await until(() => watcher.getState()?.ctx.gameover !== undefined);
  });
});
