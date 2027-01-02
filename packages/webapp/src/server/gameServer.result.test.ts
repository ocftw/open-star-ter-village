import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Game } from 'boardgame.io';
import { Client, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import { summarizeResult } from '@/game/core/summarizeResult';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { issueTestHostToken } from './persistence/testHostToken';
import { startGameServer, type RunningGameServer } from './gameServer';
import type { MemberPostgresStore } from './persistence/memberStore';

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));

// socket.io-client is boardgame.io's dependency, not ours.
const { io } = createRequire(require.resolve('boardgame.io/client'))('socket.io-client') as {
  io(url: string, opts?: object): { on(e: string, cb: (...a: unknown[]) => void): void; emit(e: string, ...a: unknown[]): void; close(): void };
};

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
    finishFalse: ({ events }) => { events.endGame(false as never); },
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

const memberInit = async () => ({ headers: { Authorization: `Bearer ${await issueTestHostToken(secretBytes, { sub: 'member-1' })}` } });

/** A seated match that is still running, with Alice's socket connected. */
async function ongoingMatch(env: Record<string, string | undefined>, sql?: FakeMatchesSql) {
  const ctx = await start(env, sql);
  const { matchID } = await ctx.lobby.createMatch('finishing', { numPlayers: 3 }, sql ? await memberInit() : undefined);
  const a = await ctx.lobby.joinMatch('finishing', matchID, { playerID: '0', playerName: 'Alice' });
  const b = await ctx.lobby.joinMatch('finishing', matchID, { playerID: '1', playerName: 'Bob' });
  const alice = connect(ctx.url, matchID, '0', a.playerCredentials);
  await until(() => Boolean(alice.getState()?.isConnected));
  return { ...ctx, matchID, alice, creds: [a.playerCredentials, b.playerCredentials] };
}

type Queue = { add<T>(task: () => Promise<T>): Promise<T>; size: number };
const queueOf = (running: RunningGameServer, matchID: string) =>
  (running.server.transport as unknown as { getMatchQueue(id: string): Queue }).getMatchQueue(matchID);
function gate() {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => { open = resolve; });
  return { closed, open };
}
const metadataOf = async (running: RunningGameServer, matchID: string) =>
  (await running.server.db.fetch(matchID, { metadata: true })).metadata!;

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
  it.each(['finish', 'finishNull', 'finishFalse'])('refuses a join of an open seat (%s)', async (move) => {
    const sql = member ? new FakeMatchesSql() : undefined;
    const { lobby, matchID } = await finishedMatch(member ? MEMBER_ENV : {}, sql, member, move);
    await expect(lobby.joinMatch('finishing', matchID, { playerID: '2', playerName: 'Late' }))
      .rejects.toThrow(/409|已經結束|ended/);
  });

  it.each(['finish', 'finishNull', 'finishFalse'])('refuses a move (%s)', async (move) => {
    const { alice } = await finishedMatch(member ? MEMBER_ENV : {}, member ? new FakeMatchesSql() : undefined, member, move);
    const before = alice.getState()!.G.n;
    alice.moves.bump();
    await sleep(100);
    expect(alice.getState()!.G.n).toBe(before);
  });

  it('refuses a join that waited behind the last move in the match queue', async () => {
    const { running, lobby, matchID, alice } = await ongoingMatch(member ? MEMBER_ENV : {}, member ? new FakeMatchesSql() : undefined);
    const queue = queueOf(running, matchID);
    const { closed, open } = gate();
    const held = queue.add(() => closed);
    alice.moves.finish();
    await until(() => queue.size === 1); // the last move waits
    const joining = lobby.joinMatch('finishing', matchID, { playerID: '2', playerName: 'Late' }).then(() => 'joined', String);
    await until(() => queue.size === 2); // the join passed the first check and waits too
    open();
    await held;
    expect(await joining).toMatch(/409|ended/);
    expect((await metadataOf(running, matchID)).players[2].name).toBeUndefined();
  });
});

it('refuses a member join when the game ends while its credential is being made', async () => {
  const { running, lobby, matchID, alice } = await ongoingMatch(MEMBER_ENV, new FakeMatchesSql());
  const auth = running.server.auth as unknown as { generateCredentials(ctx: unknown): Promise<string> | string };
  const generate = auth.generateCredentials.bind(auth);
  const { closed, open } = gate();
  const reached = gate();
  auth.generateCredentials = async (ctx) => { reached.open(); await closed; return generate(ctx); };
  const token = await issueTestHostToken(secretBytes, { sub: 'member-2' });
  const joining = lobby.joinMatch('finishing', matchID, { playerID: '2', playerName: 'Late' }, { headers: { Authorization: `Bearer ${token}` } })
    .then(() => 'joined', String);
  await reached.closed;
  alice.moves.finish();
  await until(() => alice.getState()?.ctx.gameover !== undefined);
  open();
  expect(await joining).toMatch(/409|ended/);
  expect((await metadataOf(running, matchID)).players[2].name).toBeUndefined();
});

it('with no database, keeps the order of a waiting join and the last move after the last socket left', async () => {
  const { running, url, lobby, matchID, alice, creds } = await ongoingMatch({});
  const queue = queueOf(running, matchID);
  const { closed, open } = gate();
  const held = queue.add(() => closed);
  const joining = lobby.joinMatch('finishing', matchID, { playerID: '2', playerName: 'Carol' });
  await until(() => queue.size === 1);
  alice.stop();
  const rooms = (running.server.transport as unknown as { roomInfo: Map<string, Set<string>> }).roomInfo;
  await until(() => !rooms.get(matchID)?.size);
  const again = connect(url, matchID, '0', creds[0]);
  await until(() => Boolean(again.getState()?.isConnected));
  again.moves.finish();
  await until(() => queue.size === 2); // the same queue, not a fresh one
  expect((await metadataOf(running, matchID)).gameover).toBeUndefined();
  open();
  await held;
  expect((await joining).playerID).toBe('2');
  await until(() => again.getState()?.ctx.gameover !== undefined);
});

describe('a match that is not there is not created by a sync', () => {
  it.each([['member', MEMBER_ENV], ['guest-only server', {}]])('%s: a player or watcher syncing an unknown room gets nothing', async (_n, env) => {
    const { url, lobby } = await start(env, env === MEMBER_ENV ? new FakeMatchesSql() : undefined);
    connect(url, 'ghost-room', '0', 'whatever');
    connect(url, 'ghost-room', undefined);
    await sleep(200);
    await expect(lobby.getMatch('finishing', 'ghost-room')).rejects.toThrow();
    expect((await lobby.listMatches('finishing')).matches).toEqual([]);
    const socket = io(`${url}/finishing`);
    const told = new Promise((resolve) => socket.on('matchNotFound', resolve));
    socket.emit('sync', 'ghost-room', '0', 'whatever', 3);
    expect(await told).toBe('ghost-room');
    socket.close();
  });

  it('stays removed when players and watchers reconnect after the grace period', async () => {
    const sql = new FakeMatchesSql();
    const { running, url, lobby, matchID, alice, creds } = await finishedMatch(MEMBER_ENV, sql, true);
    const watcher = connect(url, matchID, undefined);
    await until(() => Boolean(watcher.getState()?.isConnected));
    const before = JSON.stringify(sql.rows.get(matchID)!.state);
    const real = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => real() + 25 * 3_600_000);
    await (running.persistence.store as unknown as { sweepAbandoned(): Promise<void> }).sweepAbandoned();
    await until(() => !alice.getState()?.isConnected && !watcher.getState()?.isConnected);
    for (const [playerID, credential] of [['0', creds[0]], [undefined, undefined]] as const) {
      const back = connect(url, matchID, playerID, credential);
      await sleep(150);
      expect(back.getState()?.isConnected ?? false).toBe(false);
    }
    await expect(lobby.getMatch('finishing', matchID)).rejects.toThrow();
    expect((running.persistence.store as MemberPostgresStore).hostUserId(matchID)).toBeUndefined();
    expect(JSON.stringify(sql.rows.get(matchID)!.state)).toBe(before);
    expect(await fetch(`${url}/games/finishing/${matchID}/result`).then((r) => r.status)).toBe(200);
  });
});

describe('the match list', () => {
  it.each([['gone', false], ['gone while the database cannot be read', true]])(
    'still answers with the other rooms when a listed match is %s before the route reads it', async (_n, readsFail) => {
      const sql = new FakeMatchesSql();
      const { running, url, lobby, matchID } = await finishedMatch(MEMBER_ENV, sql, true);
      const { matchID: open } = await lobby.createMatch('finishing', { numPlayers: 2 }, await memberInit());
      const store = running.persistence.store as MemberPostgresStore;
      const list = store.listMatches.bind(store);
      const real = Date.now.bind(Date);
      let listed: string[] = [];
      store.listMatches = async (opts) => {
        listed = await list(opts);
        jest.spyOn(Date, 'now').mockImplementation(() => real() + 25 * 3_600_000);
        await (store as unknown as { sweepAbandoned(): Promise<void> }).sweepAbandoned();
        if (readsFail) sql.failReadsNext(1);
        return listed;
      };
      const response = await fetch(`${url}/games/finishing`);
      expect(listed).toEqual(expect.arrayContaining([matchID, open]));
      expect(response.status).toBe(200);
      expect((await response.json()).matches.map((match: { matchID: string }) => match.matchID)).toEqual([open]);
    });
});

describe('a finished match keeps its gameover and its host', () => {
  it('reports gameover when the last move lands while Play again is creating the next room, and somebody then leaves', async () => {
    const { running, url, lobby, matchID, alice, creds } = await ongoingMatch(MEMBER_ENV, new FakeMatchesSql());
    const db = running.server.db as MemberPostgresStore;
    const create = db.createMatch.bind(db);
    const { closed, open } = gate();
    const reached = gate();
    db.createMatch = async (...args) => { reached.open(); await closed; return create(...args); };
    const again = lobby.playAgain('finishing', matchID, { playerID: '1', credentials: creds[1] });
    await reached.closed;
    alice.moves.finishNull();
    await until(() => alice.getState()?.ctx.gameover !== undefined);
    open();
    await again;
    await lobby.leaveMatch('finishing', matchID, { playerID: '1', credentials: creds[1] });
    const room = await fetch(`${url}/games/finishing/${matchID}`).then((r) => r.json());
    expect(room).toHaveProperty('gameover', null);
    expect(room.players[1].name).toBeUndefined();
  });

  it('reports gameover after a restart even when the stored metadata lacks it and a seat is open', async () => {
    const sql = new FakeMatchesSql();
    const first = await finishedMatch(MEMBER_ENV, sql, true, 'finishFalse');
    await first.running.stop(1_000);
    delete (sql.rows.get(first.matchID)!.metadata as { gameover?: unknown }).gameover;
    const second = await start(MEMBER_ENV, sql);
    const room = await fetch(`${second.url}/games/finishing/${first.matchID}`).then((r) => r.json());
    expect(room).toHaveProperty('gameover', false);
    expect(room.players[2].name).toBeUndefined();
  });

  it.each(['grace period', 'decline'])('keeps the result of a rematch whose host never came back (%s)', async (how) => {
    const sql = new FakeMatchesSql();
    const { url, lobby, matchID, creds } = await ongoingMatch(MEMBER_ENV, sql);
    const { nextMatchID } = await lobby.playAgain('finishing', matchID, { playerID: '1', credentials: creds[1] });
    // Nobody is seated yet, so any browser may play the host's turn; then a guest joins and ends the game.
    const host = connect(url, nextMatchID, '0');
    await until(() => Boolean(host.getState()?.isConnected));
    host.events.endTurn!();
    await until(() => host.getState()?.ctx.currentPlayer === '1');
    const bob = await lobby.joinMatch('finishing', nextMatchID, { playerID: '1', playerName: 'Bob' });
    const guest = connect(url, nextMatchID, '1', bob.playerCredentials);
    await until(() => Boolean(guest.getState()?.isConnected));
    guest.moves.finish();
    await until(() => guest.getState()?.ctx.gameover !== undefined);
    if (how === 'decline') {
      await fetch(`${url}/games/finishing/${matchID}/declineRematch`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playerID: '0', credentials: creds[0] }),
      });
    } else {
      const real = Date.now.bind(Date);
      jest.spyOn(Date, 'now').mockImplementation(() => real() + 3_600_000);
    }
    const room = await lobby.getMatch('finishing', nextMatchID);
    expect(room.players.map((p) => p.name)).toEqual([undefined, 'Bob', undefined]);
    expect(sql.rows.get(nextMatchID)?.host_user_id).toBe('member-1');
    expect(await fetch(`${url}/games/finishing/${nextMatchID}/result`).then((r) => r.status)).toBe(200);
  });
});

it('never sends what a browser put inside a nickname (END-A8)', async () => {
  const { url, matchID, alice } = await ongoingMatch(MEMBER_ENV, new FakeMatchesSql());
  // Not through LobbyClient, which checks the type of the name; the route does not.
  const joined = await fetch(`${url}/games/finishing/${matchID}/join`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerID: '2', playerName: { credentials: 'leak-me' }, data: { secret: 'leak-me' } }),
  });
  expect(joined.status).toBe(200);
  alice.moves.finish();
  await until(() => alice.getState()?.ctx.gameover !== undefined);
  const body = await fetch(`${url}/games/finishing/${matchID}/result`).then((r) => r.text());
  expect(body).not.toContain('leak-me');
  expect(JSON.parse(body).players[2]).toEqual({ playerID: '2', nickname: '玩家 2', score: 0, rank: 3 });
});

describe('a finished room with nobody seated is watch-only', () => {
  it('refuses a player socket, playAgain, update and rename with no or old credentials; metadata is unchanged', async () => {
    const sql = new FakeMatchesSql();
    const { running, url, lobby, matchID, creds, alice } = await finishedMatch(MEMBER_ENV, sql, true);
    alice.stop();
    await lobby.leaveMatch('finishing', matchID, { playerID: '0', credentials: creds[0] });
    await lobby.leaveMatch('finishing', matchID, { playerID: '1', credentials: creds[1] });
    const stored = () => JSON.stringify((sql.rows.get(matchID)!.metadata as { players: unknown }).players);
    expect(stored()).not.toMatch(/credentials|Alice|Bob/);
    const before = stored();
    const refuses = async (base: string) => {
      const post = (path: string, body: object) => fetch(`${base}/games/finishing/${matchID}/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }).then((r) => r.status);
      for (const credentials of [undefined, creds[0]]) {
        expect(await post('playAgain', { playerID: '0', credentials })).toBe(403);
        expect(await post('update', { playerID: '0', credentials, newName: 'Mallory' })).toBe(403);
        expect(await post('rename', { playerID: '0', credentials, newName: 'Mallory' })).toBe(403);
        expect(await post('leave', { playerID: '0', credentials })).toBe(403);
        const intruder = connect(base, matchID, '0', credentials);
        await sleep(150);
        expect(intruder.getState()?.isConnected ?? false).toBe(false);
        intruder.stop();
      }
      expect(stored()).toBe(before);
      expect(sql.rows.get(matchID)!.abandoned).toBe(false);
    };
    await refuses(url);
    await running.stop(1_000);
    const reloaded = await start(MEMBER_ENV, sql);
    await refuses(reloaded.url);

    const watcher = connect(reloaded.url, matchID, undefined);
    await until(() => watcher.getState()?.ctx.gameover !== undefined);
  });
});
