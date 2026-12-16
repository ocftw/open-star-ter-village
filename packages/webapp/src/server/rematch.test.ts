import { randomBytes } from 'node:crypto';
import type { Game } from 'boardgame.io';
import { LobbyClient } from 'boardgame.io/client';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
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
