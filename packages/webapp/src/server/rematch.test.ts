import { randomBytes } from 'node:crypto';
import { Server as HttpServer } from 'node:http';
import type { Game } from 'boardgame.io';
import { Client, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { storedCredential } from './persistence/seatCredential';
import { issueTestHostToken } from './persistence/testHostToken';
import { startGameServer, type RunningGameServer } from './gameServer';

jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

const SECRET = randomBytes(32).toString('base64url');
const secretBytes = new TextEncoder().encode(SECRET);
const ENV = { MATCH_PERSISTENCE: 'member', DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', GAME_SERVER_AUTH_SECRET: SECRET };
const GAME = 'counter';
const counter: Game = { name: GAME, minPlayers: 2, maxPlayers: 4, setup: () => ({}), moves: {} };

let running: RunningGameServer;
let url: string;
let lobby: LobbyClient;
let sql: FakeMatchesSql;
let seatSql: FakeSeatsSql;

async function boot(hostGraceMs = 60_000) {
  sql = new FakeMatchesSql();
  seatSql = new FakeSeatsSql();
  running = await startGameServer({ games: [counter], port: 0, origins: [], env: ENV, storeOverrides: { sql, seats: seatSql }, rematchHostGraceMs: hostGraceMs });
  url = `http://localhost:${running.port}`;
  lobby = new LobbyClient({ server: url });
}

const bearer = async (sub: string) => ({ headers: { Authorization: `Bearer ${await issueTestHostToken(secretBytes, { sub })}` } });

/** A finished 3-seat match hosted by member-1 (Alice, seat 0). */
async function finishedMatch() {
  const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
  const seats: Record<string, string> = {};
  for (const [seat, name] of [['0', 'Alice'], ['1', 'Bob'], ['2', 'Carol']]) {
    seats[seat] = (await lobby.joinMatch(GAME, matchID, { playerID: seat, playerName: name })).playerCredentials;
  }
  return { matchID, seats };
}

const playAgain = (matchID: string, playerID: string, credentials: string) =>
  lobby.playAgain(GAME, matchID, { playerID, credentials });
const rejoin = (nextMatchID: string, playerName: string, previousSeat: string, init?: RequestInit, rematchCredentials?: string) =>
  lobby.joinMatch(GAME, nextMatchID, { playerID: previousSeat, playerName, rematchCredentials }, init);
const decline = (matchID: string, credentials: string, playerID = '0') =>
  fetch(`${url}/games/${GAME}/${matchID}/declineRematch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerID, credentials }),
  });
const seatsOf = async (matchID: string) =>
  Object.fromEntries((await lobby.getMatch(GAME, matchID)).players.filter((p) => p.name).map((p) => [String(p.id), p.name]));

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
});
afterEach(async () => {
  await running.stop(1_000);
  jest.restoreAllMocks();
});

describe('rematch keeps the host and seats (DB-P4)', () => {
  it('keeps every seat and the member host when the original host rematches', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    // A non-host opens the rematch; the host seat waits for the original host.
    const { nextMatchID } = await playAgain(matchID, '2', seats['2']);
    expect((await rejoin(nextMatchID, 'Carol', '2')).playerID).toBe('2');
    // A newcomer with no seat preference cannot take the reserved host seat.
    expect((await lobby.joinMatch(GAME, nextMatchID, { playerName: 'Dave' })).playerID).toBe('1');
    expect((await rejoin(nextMatchID, 'Alice', '0', undefined, seats['0'])).playerID).toBe('0');
    expect(await seatsOf(nextMatchID)).toEqual({ 0: 'Alice', 1: 'Dave', 2: 'Carol' });
    // Persistence follows the inherited member host.
    expect(sql.rows.get(nextMatchID)?.host_user_id).toBe('member-1');
  });

  it('serializes concurrent playAgain calls into one next match', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    const results = await Promise.all(['0', '1', '2'].map((seat) => playAgain(matchID, seat, seats[seat])));
    expect(new Set(results.map((result) => result.nextMatchID)).size).toBe(1);
  });
});

describe('host succession when the original host declines (DB-P4)', () => {
  it('promotes the first joiner to the host seat; a guest successor drops the member row', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    const { nextMatchID } = await playAgain(matchID, '1', seats['1']);
    const bob = await rejoin(nextMatchID, 'Bob', '1');
    await rejoin(nextMatchID, 'Carol', '2');
    expect(sql.rows.get(nextMatchID)?.host_user_id).toBe('member-1');
    expect((await decline(matchID, seats['0'])).status).toBe(200);
    const match = await lobby.getMatch(GAME, nextMatchID);
    expect(await seatsOf(nextMatchID)).toEqual({ 0: 'Bob', 2: 'Carol' });
    expect((match.players[0].data as { promotedFromSeat?: string }).promotedFromSeat).toBe('1');
    // Bob's credentials moved with him to the host seat.
    await expect(lobby.updatePlayer(GAME, nextMatchID, { playerID: '0', credentials: bob.playerCredentials, newName: 'Bob' }))
      .resolves.toBeUndefined();
    // Bob joined without a member token: the table is now guest-hosted, so no row.
    expect(sql.rows.has(nextMatchID)).toBe(false);
  });

  it('a different join order promotes that first joiner', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    const { nextMatchID } = await playAgain(matchID, '2', seats['2']);
    const carol = await rejoin(nextMatchID, 'Carol', '2');
    await rejoin(nextMatchID, 'Bob', '1');
    await decline(matchID, seats['0']);
    expect(await seatsOf(nextMatchID)).toEqual({ 0: 'Carol', 1: 'Bob' });
    // The promoted seat keeps the joiner's credentials.
    await expect(lobby.updatePlayer(GAME, nextMatchID, { playerID: '0', credentials: carol.playerCredentials, newName: 'Carol' }))
      .resolves.toBeUndefined();
  });

  it('after an early decline, exactly one of several concurrent joins becomes host', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    await decline(matchID, seats['0']);
    const { nextMatchID } = await playAgain(matchID, '1', seats['1']);
    const joins = await Promise.all([rejoin(nextMatchID, 'Bob', '1'), rejoin(nextMatchID, 'Carol', '2')]);
    const hosts = joins.filter((joined) => joined.playerID === '0');
    expect(hosts).toHaveLength(1);
    const other = joins.find((joined) => joined.playerID !== '0')!;
    // The other player keeps their own previous seat.
    expect(['1', '2']).toContain(other.playerID);
    expect(Object.keys(await seatsOf(nextMatchID)).sort()).toEqual(['0', other.playerID].sort());
  });

  it('a member successor keeps the table persisted under their own identity', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    await decline(matchID, seats['0']);
    const { nextMatchID } = await playAgain(matchID, '2', seats['2']);
    expect((await rejoin(nextMatchID, 'Carol', '2', await bearer('member-3'))).playerID).toBe('0');
    expect(sql.rows.get(nextMatchID)?.host_user_id).toBe('member-3');
    expect(seatSql.rows.get(nextMatchID)).toEqual([expect.objectContaining({ player_id: '0', user_id: 'member-3' })]);
  });

  it('only the original host can decline', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    const { nextMatchID } = await playAgain(matchID, '1', seats['1']);
    await rejoin(nextMatchID, 'Bob', '1');
    expect((await decline(matchID, seats['1'], '1')).status).toBe(200);
    expect((await decline(matchID, 'wrong', '0')).status).toBe(403);
    expect(await seatsOf(nextMatchID)).toEqual({ 1: 'Bob' });
  });

  it('treats a host who never returns within the grace period as declined', async () => {
    await boot(50);
    const { matchID, seats } = await finishedMatch();
    const { nextMatchID } = await playAgain(matchID, '1', seats['1']);
    await rejoin(nextMatchID, 'Bob', '1');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await seatsOf(nextMatchID)).toEqual({ 0: 'Bob' });
  });
});

describe('lobby updates for member seat joins', () => {
  /** Reads `/lobby/updates` frames; resolves false if none arrives within `ms`. */
  async function lobbyStream() {
    const controller = new AbortController();
    const response = await fetch(`${url}/lobby/updates`, { signal: controller.signal });
    const reader = response.body!.getReader();
    let buffered = '';
    let reading: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
    const next = async (ms = 1_000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (!buffered.includes('\n\n')) {
        reading ??= reader.read();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const part = await Promise.race([
          reading,
          new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now())); }),
        ]);
        clearTimeout(timer);
        if (part === 'timeout') return false;
        reading = undefined;
        if (part.done) return false;
        buffered += new TextDecoder().decode(part.value);
      }
      const index = buffered.indexOf('\n\n');
      const frame = buffered.slice(0, index);
      buffered = buffered.slice(index + 2);
      // Heartbeats are comments; only invalidations count.
      return frame.includes('data: changed') || next(Math.max(0, deadline - Date.now()));
    };
    return { next, close: () => controller.abort() };
  }

  it('publishes a member join to lobby clients once its seat transaction commits', async () => {
    await boot();
    const stream = await lobbyStream();
    try {
      expect(await stream.next()).toBe(true); // initial frame on connect
      const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
      expect(await stream.next()).toBe(true);
      await lobby.joinMatch(GAME, matchID, {
        playerID: '0', playerName: 'Alice', joinRequestID: '00000000-0000-4000-8000-0000000000a1',
      }, await bearer('member-1'));
      expect(seatSql.rows.get(matchID)).toEqual([expect.objectContaining({ player_id: '0', user_id: 'member-1' })]);
      expect(await stream.next()).toBe(true);
      // A refused member join (already seated) publishes nothing.
      await expect(lobby.joinMatch(GAME, matchID, { playerID: '1', playerName: 'Alice' }, await bearer('member-1')))
        .rejects.toThrow(/409/);
      expect(await stream.next(300)).toBe(false);
    } finally {
      stream.close();
    }
  });
});

describe('seat recovery through the running server never takes a new seat', () => {
  /** POST /recoverSeat as the browser sends it; returns the status and JSON (or text) body. */
  const recoverSeat = async (matchID: string, body: Record<string, unknown>, init?: { headers: Record<string, string> }) => {
    const response = await fetch(`${url}/games/${GAME}/${matchID}/recoverSeat`, {
      method: 'POST',
      headers: { ...init?.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* plain text */ }
    return { status: response.status, body: parsed };
  };

  it('refuses a hostless member room with another player still seated, allocating nothing', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    const host = await lobby.joinMatch(GAME, matchID, { playerID: '0', playerName: 'Alice' }, await bearer('member-1'));
    await lobby.joinMatch(GAME, matchID, { playerID: '2', playerName: 'Carol' });
    await lobby.leaveMatch(GAME, matchID, { playerID: '0', credentials: host.playerCredentials });
    expect(await seatsOf(matchID)).toEqual({ 2: 'Carol' });

    // The original join never committed: no link proves it.
    await expect(recoverSeat(matchID, {
      playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-0000000000b1',
    }, await bearer('member-2'))).resolves.toEqual({ status: 404, body: expect.objectContaining({ code: 'NO_JOIN_TO_RECOVER' }) });
    expect(await seatsOf(matchID)).toEqual({ 2: 'Carol' });
    expect((seatSql.rows.get(matchID) ?? []).filter((row) => row.user_id === 'member-2')).toEqual([]);
  });

  it('cannot verify a join in a memory-only room (no seat links), allocating nothing', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 });
    await lobby.joinMatch(GAME, matchID, { playerID: '0', playerName: 'Alice' });
    await expect(recoverSeat(matchID, {
      playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-0000000000b3',
    }, await bearer('member-2'))).resolves.toEqual({ status: 409, body: expect.objectContaining({ code: 'CANNOT_VERIFY_JOIN' }) });
    expect(await seatsOf(matchID)).toEqual({ 0: 'Alice' });
  });

  /**
   * Review round 5 (P2): a guest-hosted rematch keeps no seat links, so a
   * member's committed join leaves nothing for recovery to find. Answering
   * the definitive "no join" let Play Again join afresh and seat Carol twice.
   */
  it('a lost member join in a guest-hosted rematch is "cannot verify", never "no join"', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 });
    const seats: Record<string, string> = {};
    for (const [seat, name] of [['0', 'Alice'], ['1', 'Bob'], ['2', 'Carol']]) {
      seats[seat] = (await lobby.joinMatch(GAME, matchID, { playerID: seat, playerName: name })).playerCredentials;
    }
    const { nextMatchID } = await playAgain(matchID, '2', seats['2']);
    const body = { playerID: '2', playerName: 'Carol', joinRequestID: '00000000-0000-4000-8000-0000000000b7' };
    // Carol's member join commits at seat 2, but its response is lost.
    expect((await lobby.joinMatch(GAME, nextMatchID, body, await bearer('member-3'))).playerID).toBe('2');
    expect(seatSql.rows.get(nextMatchID) ?? []).toEqual([]);

    await expect(recoverSeat(nextMatchID, body, await bearer('member-3')))
      .resolves.toEqual({ status: 409, body: expect.objectContaining({ code: 'CANNOT_VERIFY_JOIN' }) });
    expect(await seatsOf(nextMatchID)).toEqual({ 2: 'Carol' });
  });

  it('returns the member seat a committed join proved', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    await lobby.joinMatch(GAME, matchID, { playerID: '0', playerName: 'Alice' }, await bearer('member-1'));
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-0000000000b2' };
    const seat = await lobby.joinMatch(GAME, matchID, body, await bearer('member-2'));
    await expect(recoverSeat(matchID, body, await bearer('member-2'))).resolves.toEqual({ status: 200, body: seat });
  });

  it('keeps the join request proof when a restart re-issues the seat credential, so a lost response can be retried', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    await lobby.joinMatch(GAME, matchID, { playerID: '0', playerName: 'Alice' }, await bearer('member-1'));
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-0000000000c1' };
    const first = await lobby.joinMatch(GAME, matchID, body, await bearer('member-2'));
    await running.stop(1_000);
    running = await startGameServer({ games: [counter], port: 0, origins: [], env: ENV, storeOverrides: { sql, seats: seatSql }, rematchHostGraceMs: 60_000 });
    url = `http://localhost:${running.port}`;
    lobby = new LobbyClient({ server: url });
    // Restored credentials are hashes: the replay re-issues a new one, keeping the proof.
    const second = await lobby.joinMatch(GAME, matchID, body, await bearer('member-2'));
    expect(second.playerCredentials).not.toBe(first.playerCredentials);
    expect((seatSql.rows.get(matchID) ?? []).find((row) => row.user_id === 'member-2')?.join_request_hash).not.toBeNull();
    await expect(lobby.joinMatch(GAME, matchID, body, await bearer('member-2'))).resolves.toMatchObject({ playerID: '1' });
  });

  it('recovers a lost Play Again join at the seat the rematch assigned, not the seat it asked for', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    const { nextMatchID } = await playAgain(matchID, '2', seats['2']);
    // The host declines before anyone rejoins: the next joiner takes the host seat.
    expect((await decline(matchID, seats['0'])).status).toBe(200);
    const body = { playerID: '2', playerName: 'Carol', joinRequestID: '00000000-0000-4000-8000-0000000000b4' };
    // This join commits, but its response is lost.
    const seat = await lobby.joinMatch(GAME, nextMatchID, body, await bearer('member-3'));
    expect(seat.playerID).toBe('0');
    // A plain join replay asks for seat 2 and is refused...
    await expect(lobby.joinMatch(GAME, nextMatchID, body, await bearer('member-3'))).rejects.toThrow(/409/);
    // ...recovery answers with the assigned host seat and allocates nothing.
    await expect(recoverSeat(nextMatchID, body, await bearer('member-3')))
      .resolves.toEqual({ status: 200, body: { playerID: '0', playerCredentials: seat.playerCredentials } });
    expect(await seatsOf(nextMatchID)).toEqual({ 0: 'Carol' });
  });

  it('a legacy client\'s recovery header on /join is recovery only: no link allocates nothing, a proved join replays', async () => {
    await boot();
    const legacyJoin = async (matchID: string, body: Record<string, unknown>, sub: string) => {
      const response = await fetch(`${url}/games/${GAME}/${matchID}/join`, {
        method: 'POST',
        headers: { ...(await bearer(sub)).headers, 'Content-Type': 'application/json', 'X-OSV-Seat-Recovery': '1' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    };
    // Hostless member room with open seats: an ordinary member join would be seated here.
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    const host = await lobby.joinMatch(GAME, matchID, { playerID: '0', playerName: 'Alice' }, await bearer('member-1'));
    await lobby.joinMatch(GAME, matchID, { playerID: '2', playerName: 'Carol' });
    await lobby.leaveMatch(GAME, matchID, { playerID: '0', credentials: host.playerCredentials });
    await expect(legacyJoin(matchID, {
      playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-0000000000b5',
    }, 'member-2')).resolves.toEqual({ status: 404, body: expect.objectContaining({ code: 'NO_JOIN_TO_RECOVER' }) });
    expect(await seatsOf(matchID)).toEqual({ 2: 'Carol' });
    expect((seatSql.rows.get(matchID) ?? []).filter((row) => row.user_id === 'member-2')).toEqual([]);

    // A committed join the link proves still replays for the old tab.
    const { matchID: other } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    await lobby.joinMatch(GAME, other, { playerID: '0', playerName: 'Alice' }, await bearer('member-1'));
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-0000000000b6' };
    const seat = await lobby.joinMatch(GAME, other, body, await bearer('member-2'));
    await expect(legacyJoin(other, body, 'member-2')).resolves.toEqual({ status: 200, body: seat });
    expect(await seatsOf(other)).toEqual({ 0: 'Alice', 1: 'Bob' });
  });

  it('a server without the route answers 404 with no code, which the browser must not read as "no join"', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    const response = await fetch(`${url}/games/${GAME}/${matchID}/noSuchRoute`, { method: 'POST' });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('NO_JOIN_TO_RECOVER');
  });
});

describe('moving a seat to another device (#573)', () => {
  const api = async (method: 'GET' | 'POST', path: string, sub: string | undefined, body?: unknown) => {
    const response = await fetch(`${url}/games/${GAME}/${path}`, {
      method,
      headers: { ...(sub ? (await bearer(sub)).headers : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json().catch(() => undefined) };
  };
  const mine = (matchID: string, sub?: string) => api('GET', `${matchID}/seats/mine`, sub);
  const move = (matchID: string, seat: string, sub: string | undefined, body: unknown) =>
    api('POST', `${matchID}/seats/${seat}/move`, sub, body);
  const check = (matchID: string, seat: string, credentials: unknown) =>
    api('POST', `${matchID}/seats/${seat}/check`, undefined, { credentials });
  const clients: { stop(): void }[] = [];
  const connect = (matchID: string, playerID: string, credentials: string) => {
    const client = Client({ game: counter, matchID, playerID, credentials, multiplayer: SocketIO({ server: url }) });
    client.start();
    clients.push(client);
    return client;
  };
  const until = async (check: () => boolean, label: string) => {
    const end = Date.now() + 4_000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`condition not met in time: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  afterEach(() => { clients.splice(0).forEach((client) => { try { client.stop(); } catch { /* already stopped */ } }); });

  /** member-1 hosts seat 0 (Alice); Bob (seat 1) is a member-2 seat. */
  async function room() {
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    const alice = await lobby.joinMatch(GAME, matchID, { playerID: '0', playerName: 'Alice' }, await bearer('member-1'));
    const bob = await lobby.joinMatch(GAME, matchID, { playerID: '1', playerName: 'Bob' }, await bearer('member-2'));
    return { matchID, alice: alice.playerCredentials, bob: bob.playerCredentials };
  }
  const player = async (matchID: string, seat: number) => (await lobby.getMatch(GAME, matchID)).players[seat] as { seatVersion?: number; isConnected?: boolean; credentials?: string };

  it('looks up the member\'s own seat and moves it with a new credential', async () => {
    await boot();
    const { matchID, alice } = await room();
    const found = await mine(matchID, 'member-1');
    expect(found).toMatchObject({ status: 200, cache: 'no-store', body: { playerID: '0', playerName: 'Alice', connected: false, seatVersion: 0 } });
    const moved = await move(matchID, '0', 'member-1', { confirm: false, expectedSeatVersion: 0 });
    expect(moved).toMatchObject({ status: 200, cache: 'no-store', body: { playerID: '0', playerName: 'Alice', seatVersion: 1 } });
    const fresh = moved.body.playerCredentials as string;
    expect(fresh).not.toBe(alice);
    await expect(check(matchID, '0', alice)).resolves.toMatchObject({ body: { current: false, seatVersion: 1 } });
    await expect(check(matchID, '0', fresh)).resolves.toMatchObject({ body: { current: true, seatVersion: 1 } });
    // Old credential: leave, update, rename are refused; link and the join replay too.
    await expect(lobby.updatePlayer(GAME, matchID, { playerID: '0', credentials: alice, newName: 'X' })).rejects.toThrow(/403/);
    await expect(lobby.leaveMatch(GAME, matchID, { playerID: '0', credentials: alice })).rejects.toThrow(/403/);
    expect((await api('POST', `${matchID}/seats/0/link`, 'member-1', { credentials: alice })).status).toBe(403);
    expect(seatSql.rows.get(matchID)?.find((row) => row.user_id === 'member-1')).toMatchObject({ join_request_hash: null });
    await expect(lobby.updatePlayer(GAME, matchID, { playerID: '0', credentials: fresh, newName: 'Alice' })).resolves.toBeUndefined();
    // Public match data carries a number only, never a credential.
    expect(JSON.stringify(await lobby.getMatch(GAME, matchID))).not.toContain(fresh);
    expect((await player(matchID, 0)).seatVersion).toBe(1);
  });

  it('moves a seat after a restart, when only its hash is stored, and ends the old join request', async () => {
    await boot();
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 3 }, await bearer('member-1'));
    const join = { playerID: '0', playerName: 'Alice', joinRequestID: '00000000-0000-4000-8000-0000000000d1' };
    const { playerCredentials: old } = await lobby.joinMatch(GAME, matchID, join, await bearer('member-1'));
    await running.stop(1_000);
    running = await startGameServer({ games: [counter], port: 0, origins: [], env: ENV, storeOverrides: { sql, seats: seatSql }, rematchHostGraceMs: 60_000 });
    url = `http://localhost:${running.port}`;
    lobby = new LobbyClient({ server: url });
    const restored = (await running.persistence.store!.fetch(matchID, { metadata: true })).metadata.players[0].credentials;
    expect(restored).toBe(storedCredential(old));
    await expect(check(matchID, '0', old)).resolves.toMatchObject({ body: { current: true, seatVersion: 0 } });

    await expect(mine(matchID, 'member-1')).resolves.toMatchObject({ status: 200, body: { playerID: '0', seatVersion: 0 } });
    const moved = await move(matchID, '0', 'member-1', { confirm: false, expectedSeatVersion: 0 });
    expect(moved).toMatchObject({ status: 200, body: { playerID: '0', playerName: 'Alice', seatVersion: 1 } });
    await expect(check(matchID, '0', old)).resolves.toMatchObject({ body: { current: false, seatVersion: 1 } });
    await expect(check(matchID, '0', moved.body.playerCredentials)).resolves.toMatchObject({ body: { current: true, seatVersion: 1 } });

    // The join request proved the old device's seat: it must not win the seat back.
    await expect(lobby.joinMatch(GAME, matchID, join, await bearer('member-1'))).rejects.toThrow(/409/);
    await expect(api('POST', `${matchID}/recoverSeat`, 'member-1', join)).resolves.toMatchObject({ status: 409, body: { code: 'MEMBER_SEATED' } });
    await expect(check(matchID, '0', moved.body.playerCredentials)).resolves.toMatchObject({ body: { current: true, seatVersion: 1 } });
  });

  it('answers 401, 404 and 503 as specified', async () => {
    await boot();
    const { matchID, alice } = await room();
    expect((await mine(matchID)).status).toBe(401);
    expect((await move(matchID, '0', undefined, { confirm: true, expectedSeatVersion: 0 })).status).toBe(401);
    // Guest room, another member's seat, a stranger.
    const guest = await lobby.createMatch(GAME, { numPlayers: 2 });
    await lobby.joinMatch(GAME, guest.matchID, { playerID: '0', playerName: 'G' });
    expect((await mine(guest.matchID, 'member-1')).body).toEqual({ code: 'NO_SEAT' });
    expect((await move(guest.matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 })).status).toBe(404);
    expect((await move(matchID, '1', 'member-1', { confirm: true, expectedSeatVersion: 0 })).status).toBe(404);
    expect((await mine(matchID, 'member-9')).status).toBe(404);
    expect((await mine('missing', 'member-1')).status).toBe(404);
    // A left seat is no seat.
    await lobby.leaveMatch(GAME, matchID, { playerID: '0', credentials: alice });
    expect((await mine(matchID, 'member-1')).status).toBe(404);
    expect((await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 })).status).toBe(404);
    expect((await mine(matchID, 'member-2')).status).toBe(200);
    // Database unreadable.
    sql.failReadsNext(1);
    const other = await room();
    running.persistence.store!.seats.find = async () => { throw new Error('down'); };
    expect((await mine(other.matchID, 'member-1')).status).toBe(503);
  });

  it('refuses a legacy link whose credential hash is null, and a stale hash', async () => {
    await boot();
    const { matchID } = await room();
    const row = seatSql.rows.get(matchID)!.find((link) => link.user_id === 'member-1')!;
    row.credential_hash = null;
    expect((await mine(matchID, 'member-1')).body).toEqual({ code: 'NO_SEAT' });
    expect((await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 })).status).toBe(404);
  });

  it('asks before moving a seat that is connected, even when one of two tabs closed', async () => {
    await boot();
    const { matchID, alice } = await room();
    const one = connect(matchID, '0', alice);
    const two = connect(matchID, '0', alice);
    await until(() => Boolean(one.getState()?.isConnected && two.getState()?.isConnected), 'both tabs connected');
    expect((await mine(matchID, 'member-1')).body.connected).toBe(true);
    const before = seatSql.rows.get(matchID)!.find((row) => row.user_id === 'member-1')!.credential_hash;
    await expect(move(matchID, '0', 'member-1', { confirm: false, expectedSeatVersion: 0 }))
      .resolves.toMatchObject({ status: 409, body: { code: 'SEAT_CONNECTED' } });
    one.stop();
    await until(() => (running.persistence.store!.liveSeats(matchID)).length === 1, 'one tab left');
    expect((await player(matchID, 0)).isConnected).toBe(false);
    expect((await mine(matchID, 'member-1')).body.connected).toBe(true);
    await expect(move(matchID, '0', 'member-1', { confirm: false, expectedSeatVersion: 0 }))
      .resolves.toMatchObject({ status: 409, body: { code: 'SEAT_CONNECTED' } });
    // Nothing changed.
    expect(seatSql.rows.get(matchID)!.find((row) => row.user_id === 'member-1')!.credential_hash).toBe(before);
    await expect(check(matchID, '0', alice)).resolves.toMatchObject({ body: { current: true, seatVersion: 0 } });
    // Confirmed: the old tab is disconnected for good.
    const moved = await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 });
    expect(moved.status).toBe(200);
    await until(() => running.persistence.store!.liveSeats(matchID).length === 0, 'old socket dropped');
    expect((await mine(matchID, 'member-1')).body.connected).toBe(false);
  });

  it('lets only one of two requests with the same expectedSeatVersion win', async () => {
    await boot();
    const { matchID } = await room();
    const results = await Promise.all([1, 2].map(() => move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)!.body).toEqual({ code: 'SEAT_CHANGED' });
    expect((await player(matchID, 0)).seatVersion).toBe(1);
  });

  it.each(['update', 'rename'])('never writes the old credential back when /%s overlaps the move', async (route) => {
    await boot();
    const write = (matchID: string, credentials: string) =>
      api('POST', `${matchID}/${route}`, undefined, { playerID: '0', credentials, newName: 'Alice' });
    const arrived: string[] = [];
    const emit = HttpServer.prototype.emit as (event: string | symbol, ...args: unknown[]) => boolean;
    jest.spyOn(HttpServer.prototype, 'emit').mockImplementation(function (this: HttpServer, event: string | symbol, ...args: unknown[]) {
      if (event === 'request') arrived.push((args[0] as { url: string }).url);
      return emit.call(this, event, ...args);
    });
    const overlap = async (first: 'write' | 'move') => {
      const { matchID, alice } = await room();
      const paths = { write: `${matchID}/${route}`, move: `${matchID}/seats/0/move` };
      const calls = {
        write: () => write(matchID, alice),
        move: () => move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 }),
      };
      const second = first === 'write' ? 'move' : 'write';
      let release!: () => void;
      sql.writeGate = new Promise<void>((resolve) => { release = resolve; });
      const attempts = sql.transactionAttempts;
      const running = { [first]: calls[first]() } as Record<'write' | 'move', ReturnType<typeof api>>;
      await until(() => sql.transactionAttempts > attempts, 'the first request is stalled in SQL');
      running[second] = calls[second]();
      await until(() => arrived.some((path) => path.endsWith(paths[second])), 'the second request arrived');
      await new Promise((resolve) => setTimeout(resolve, 50)); // time to overtake, if nothing held it back
      sql.writeGate = undefined;
      release();
      const [moved, written] = [await running.move, await running.write];
      expect(moved.status).toBe(200);
      expect(written.status).toBe(first === 'write' ? 200 : 403);
      const stored = JSON.stringify(sql.rows.get(matchID)!.metadata);
      expect(stored).toContain(storedCredential(moved.body.playerCredentials));
      expect(stored).not.toContain(alice);
      await expect(check(matchID, '0', alice)).resolves.toMatchObject({ body: { current: false, seatVersion: 1 } });
    };
    await overlap('write');
    await overlap('move');
  });

  it('rejects a malformed move body and rate limits each route', async () => {
    await boot();
    const { matchID } = await room();
    expect((await move(matchID, '0', 'member-1', { expectedSeatVersion: 0 })).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await mine(matchID, 'member-1')).status).toBe(200);
    const limited = await fetch(`${url}/games/${GAME}/${matchID}/seats/mine`, (await bearer('member-1')));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    // Routes count separately.
    expect((await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 5 })).status).toBe(409);
    for (let i = 0; i < 30; i++) await check(matchID, '0', 'x');
    expect((await check(matchID, '0', 'x')).status).toBe(429);
  });

  it('keeps the old credential and memory when the write fails', async () => {
    await boot();
    const { matchID, alice } = await room();
    sql.failAll = true;
    expect((await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 })).status).toBe(503);
    sql.failAll = false;
    await expect(check(matchID, '0', alice)).resolves.toMatchObject({ body: { current: true, seatVersion: 0 } });
    expect(seatSql.rows.get(matchID)!.find((row) => row.user_id === 'member-1')!.credential_hash).toBeTruthy();
    expect((await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 })).status).toBe(200);
  });

  it('still returns the new credential when dropping the old sockets fails', async () => {
    await boot();
    const { matchID, alice } = await room();
    running.persistence.store!.seatMoved = async () => { throw new Error('reload failed'); };
    const moved = await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 });
    expect(moved.status).toBe(200);
    await expect(check(matchID, '0', moved.body.playerCredentials)).resolves.toMatchObject({ body: { current: true } });
    await expect(check(matchID, '0', alice)).resolves.toMatchObject({ body: { current: false } });
  });

  it('check treats empty seats and empty credentials as not current', async () => {
    await boot();
    const { matchID, alice } = await room();
    await expect(check(matchID, '2', '')).resolves.toMatchObject({ body: { current: false } });
    await expect(check(matchID, '2', alice)).resolves.toMatchObject({ body: { current: false } });
    await expect(check(matchID, '0', '')).resolves.toMatchObject({ body: { current: false } });
    await expect(check(matchID, '0', 5)).resolves.toMatchObject({ body: { current: false } });
  });

  it('keeps isConnected absent for a waiting room and does not log credentials or tokens', async () => {
    await boot();
    const logs: unknown[][] = [];
    for (const method of ['info', 'warn', 'error', 'log'] as const) {
      jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args); });
    }
    const { matchID, alice } = await room();
    expect((await player(matchID, 0)).isConnected).toBeUndefined();
    const token = (await bearer('member-1')).headers.Authorization;
    const moved = await move(matchID, '0', 'member-1', { confirm: true, expectedSeatVersion: 0 });
    expect((await player(matchID, 0)).isConnected).toBeUndefined();
    await lobby.updatePlayer(GAME, matchID, { playerID: '0', credentials: alice, newName: 'X' }).catch(() => undefined);
    await lobby.leaveMatch(GAME, matchID, { playerID: '0', credentials: alice }).catch(() => undefined);
    const text = JSON.stringify(logs);
    for (const secret of [alice, moved.body.playerCredentials, token.replace('Bearer ', ''), 'member-1']) {
      expect(text).not.toContain(secret);
    }
  });

  it('keeps a moved player promotable when a rematch host steps aside', async () => {
    await boot();
    const { matchID, seats } = await finishedMatch();
    // Carol is a member in the rematch; she joins, then moves devices.
    const { nextMatchID } = await playAgain(matchID, '2', seats['2']);
    await rejoin(nextMatchID, 'Carol', '2', await bearer('member-3'));
    const moved = await move(nextMatchID, '2', 'member-3', { confirm: true, expectedSeatVersion: 0 });
    expect(moved.status).toBe(200);
    expect((await decline(matchID, seats['0'])).status).toBe(200);
    // The rematch still found her join by its new credential and promoted her.
    expect(await seatsOf(nextMatchID)).toEqual({ 0: 'Carol' });
    await expect(check(nextMatchID, '0', moved.body.playerCredentials)).resolves.toMatchObject({ body: { current: true } });
  });
});
