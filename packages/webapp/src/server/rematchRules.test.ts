import { Readable } from 'node:stream';
import type { Server } from 'boardgame.io';
import { InitializeGame } from 'boardgame.io/internal';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { hostIdentity } from './persistence/hostToken';
import { MemberPostgresStore } from './persistence/memberStore';
import { acceptHashedCredentials } from './persistence/seatCredential';
import { REMATCH, createRematchRules } from './rematch';

type Router = Parameters<ReturnType<typeof createRematchRules>['register']>[0];
type Handler = Parameters<Router['post']>[1];

const game = { name: 'counter', setup: () => ({}) };
const original = 'original';
const nextMatch = 'next-match';
const originalHostCredential = 'original-host-fixture';
const originalGuestCredential = 'original-guest-fixture';
const newMatch = (players: Server.MatchData['players']) => ({
  initialState: InitializeGame({ game, numPlayers: 3 }),
  metadata: { gameName: game.name, players, createdAt: Date.now(), updatedAt: Date.now() },
});

async function boot(sql: FakeMatchesSql) {
  const db = new MemberPostgresStore({
    databaseUrl: 'postgres://unused@127.0.0.1:1/unused',
    resumeWindowHours: 24,
    sql,
  });
  await db.connect();

  const posts = new Map<string, Handler>();
  createRematchRules(db).register({
    post: (path, handler) => posts.set(path, handler),
    get: () => undefined,
  });

  let credentialNumber = 0;
  const auth = {
    authenticateCredentials: ({ playerID, credentials, metadata }: { playerID: string; credentials?: string; metadata: { players: Record<string, { credentials?: string } | undefined> } }) =>
      metadata.players[Number(playerID)]?.credentials === credentials,
    generateCredentials: () => `new-fixture-${++credentialNumber}`,
  };
  acceptHashedCredentials(auth);
  async function post<T = unknown>(action: string, id: string, body: object, next?: () => Promise<T>) {
    const ctx: Parameters<Handler>[0] = {
      params: { id, name: 'counter' },
      status: 200,
      ip: '127.0.0.1',
      get: () => '',
      set: jest.fn(),
      body: undefined,
      req: Readable.from([JSON.stringify(body)]),
      throw: (status) => { throw Object.assign(new Error('HTTP request rejected'), { status }); },
      app: {
        context: {
          auth,
        },
      },
    };
    await posts.get(`/games/:name/:id/${action}`)!(ctx, next ?? (async () => undefined));
    return ctx.body;
  }

  return {
    db,
    post,
    createOriginal: () => hostIdentity.run({ userId: 'original-member' }, () => db.createMatch(original, newMatch({
      0: { id: 0, name: 'Alice', credentials: originalHostCredential },
      1: { id: 1, name: 'Bob', credentials: originalGuestCredential },
      2: { id: 2 },
    }))),
    // Model the stock playAgain route's create and nextMatchID write.
    playAgain: () => post('playAgain', original, {}, async () => {
      await db.createMatch(nextMatch, newMatch({ 0: { id: 0 }, 1: { id: 1 }, 2: { id: 2 } }));
      const { metadata } = await db.fetch(original, { metadata: true });
      await db.setMetadata(original, { ...metadata, nextMatchID: nextMatch });
    }),
    join: (playerID: string, playerName: string, rematchCredentials?: string) =>
      post('join', nextMatch, { playerID, playerName, rematchCredentials }) as Promise<{ playerID: string; playerCredentials: string }>,
    decline: () => post('declineRematch', original, { playerID: '0', credentials: originalHostCredential }),
  };
}

it('requires the original host credential to claim the reserved rematch seat', async () => {
  const sql = new FakeMatchesSql();
  const server = await boot(sql);
  await server.createOriginal();
  await server.playAgain();
  await expect(server.join('0', 'Alice')).rejects.toMatchObject({ status: 403 });
  await expect(server.join('0', 'Alice', originalGuestCredential)).rejects.toMatchObject({ status: 403 });
  await expect(server.join('0', 'Alice', originalHostCredential)).resolves.toMatchObject({ playerID: '0' });
  expect(sql.rows.get(nextMatch)?.host_user_id).toBe('original-member');
  await server.db.flushAndClose();
});

it('restores the rematch reservation and member join order across restarts', async () => {
  const sql = new FakeMatchesSql();
  const first = await boot(sql);
  await first.createOriginal();
  await first.db.flushAndClose();

  const second = await boot(sql);
  await second.playAgain();
  expect(sql.rows.get(nextMatch)?.host_user_id).toBe('original-member');
  await hostIdentity.run({ userId: 'successor-member' }, () => second.join('2', 'Carol'));
  await second.db.flushAndClose();

  const third = await boot(sql);
  await expect(third.join('0', 'Alice')).rejects.toMatchObject({ status: 403 });
  await third.join('1', 'Bob');
  const { metadata } = await third.db.fetch(nextMatch, { metadata: true });
  const lobbyJSON = JSON.stringify({ ...metadata, players: [] });
  expect(lobbyJSON).not.toContain('successor-member');
  expect(lobbyJSON).not.toContain('original');
  await third.decline();
  expect(sql.rows.get(nextMatch)?.host_user_id).toBe('successor-member');
  expect((await third.db.fetch(nextMatch, { metadata: true })).metadata.players[0].name).toBe('Carol');
  await third.db.flushAndClose();
});

it('recovers only the promoted host credential after the old seat is refilled', async () => {
  const server = await boot(new FakeMatchesSql());
  await server.createOriginal();
  await server.playAgain();
  const promoted = await server.join('1', 'Bob');
  await server.decline();
  const refill = await server.join('1', 'Bob');
  await expect(server.post('rematchSeat', nextMatch, { playerID: '1', credentials: refill.playerCredentials }))
    .rejects.toMatchObject({ status: 403 });
  await expect(server.post('rematchSeat', nextMatch, { playerID: '1', credentials: promoted.playerCredentials }))
    .resolves.toEqual({ playerID: '0' });
  await server.db.flushAndClose();
});

describe('member join replay', () => {
  const memberMatch = 'member-match';
  let boots = 0;

  /** Pass the previous boot's `sql` and `seats` to model a restart on the same database. */
  async function bootMember({ sql = new FakeMatchesSql(), seats = new FakeSeatsSql(), create = true } = {}) {
    const db = new MemberPostgresStore({
      databaseUrl: 'postgres://unused@127.0.0.1:1/unused',
      resumeWindowHours: 24,
      sql,
      seats,
    });
    await db.connect();
    const posts = new Map<string, Handler>();
    const onSeatsChanged = jest.fn();
    createRematchRules(db, { store: db, onSeatsChanged }).register({
      post: (path, handler) => posts.set(path, handler),
      get: () => undefined,
    });
    let credentialNumber = 0;
    const bootNumber = ++boots;
    const join = async ({ recovery, ...body }: { recovery?: boolean } & Record<string, unknown>) => {
      const ctx = {
        params: { id: memberMatch, name: 'counter' },
        status: 200,
        ip: '127.0.0.1',
        get: () => '',
        set: jest.fn(),
        body: undefined as unknown,
        req: Readable.from([JSON.stringify(body)]),
        throw: (status: number) => { throw Object.assign(new Error('HTTP request rejected'), { status }); },
        app: {
          context: {
            auth: {
              authenticateCredentials: () => false,
              generateCredentials: () => `issued-fixture-${bootNumber}-${++credentialNumber}`,
            },
          },
        },
      };
      if (!recovery) {
        await posts.get('/games/:name/:id/join')!(ctx as Parameters<Handler>[0], async () => undefined);
        return ctx.body as { playerID: string; playerCredentials: string };
      }
      // Seat recovery has its own route; its refusals are JSON bodies with a code.
      await posts.get('/games/:name/:id/recoverSeat')!(ctx as Parameters<Handler>[0], async () => undefined);
      if (ctx.status !== 200) {
        throw Object.assign(new Error('HTTP request rejected'), { status: ctx.status, code: (ctx.body as { code: string }).code });
      }
      return ctx.body as { playerID: string; playerCredentials: string };
    };
    if (create) {
      await hostIdentity.run({ userId: 'host-member' }, () =>
        db.createMatch(memberMatch, newMatch({ 0: { id: 0 }, 1: { id: 1 }, 2: { id: 2 } })));
    }
    return {
      db, sql, seats, join, onSeatsChanged,
      asMember: <T>(run: () => Promise<T>, userId = 'lagging-member') => hostIdentity.run({ userId }, run),
    };
  }

  it('publishes a lobby update only after a member seat transaction commits', async () => {
    const { db, seats, join, asMember, onSeatsChanged } = await bootMember();
    jest.spyOn(seats, 'link').mockRejectedValueOnce(new Error('Connection terminated'));
    await expect(asMember(() => join({ playerID: '1', playerName: 'Bob' }))).rejects.toMatchObject({ status: 503 });
    expect(onSeatsChanged).not.toHaveBeenCalled();

    await asMember(() => join({ playerID: '1', playerName: 'Bob' }));
    expect(onSeatsChanged).toHaveBeenCalledTimes(1);

    // Refused: this member already holds a seat.
    await expect(asMember(() => join({ playerID: '2', playerName: 'Bob' }))).rejects.toMatchObject({ status: 409 });
    expect(onSeatsChanged).toHaveBeenCalledTimes(1);
    await db.flushAndClose();
  });

  it('replays the seat credential issued to the same member join', async () => {
    const { db, join, asMember } = await bootMember();
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000001' };
    const first = await asMember(() => join(body));
    await expect(asMember(() => join(body))).resolves.toEqual(first);
    await db.flushAndClose();
  });

  it('never returns another occupant credential when the seat link committed after the join failed', async () => {
    const { db, seats, join, asMember } = await bootMember();
    // Postgres lag: the link INSERT commits, but the client-side query timeout
    // fires first, so the join fails and the seat stays open in memory.
    const link = seats.link.bind(seats);
    jest.spyOn(seats, 'link').mockImplementationOnce(async (...args) => {
      await link(...args);
      throw new Error('Query read timeout');
    });
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000002' };
    await expect(asMember(() => join(body))).rejects.toMatchObject({ status: 503 });
    expect(await seats.find(memberMatch, 'lagging-member')).toHaveLength(1);

    // A guest takes the open seat through the stock join route, with the same name.
    const { metadata } = await db.fetch(memberMatch, { metadata: true });
    metadata.players[1] = { ...metadata.players[1], name: 'Bob', credentials: 'guest-secret-fixture' };
    await db.setMetadata(memberMatch, metadata);

    const replay = asMember(() => join(body));
    await expect(replay).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(await replay.catch((error: unknown) => error))).not.toContain('guest-secret-fixture');
    await db.flushAndClose();
  });

  it('replays after a restart reloads the seat from PostgreSQL, where an in-memory claim would be lost', async () => {
    const first = await bootMember();
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000003' };
    const seat = await first.asMember(() => first.join(body));
    // The link stores only a hash of the credential, never the credential.
    expect(JSON.stringify(await first.seats.find(memberMatch, 'lagging-member'))).not.toContain(seat.playerCredentials);
    await first.db.flushAndClose();

    const second = await bootMember({ sql: first.sql, seats: first.seats, create: false });
    // Only the hash survived the restart: the member gets a new credential,
    // and the same join request still proves the seat if that response is lost.
    const reissued = await second.asMember(() => second.join(body));
    expect(reissued).toMatchObject({ playerID: '1' });
    expect(reissued.playerCredentials).not.toBe(seat.playerCredentials);
    expect(await second.seats.find(memberMatch, 'lagging-member')).toMatchObject([{ join_request_hash: expect.any(String) }]);
    await second.db.flushAndClose();
    const third = await bootMember({ sql: first.sql, seats: first.seats, create: false });
    const retried = await third.asMember(() => third.join(body));
    expect(retried).toMatchObject({ playerID: '1' });
    expect(retried.playerCredentials).not.toBe(reissued.playerCredentials);
    await third.db.flushAndClose();
    const fourth = await bootMember({ sql: first.sql, seats: first.seats, create: false });
    // Same member, but a different join request: refused.
    await expect(fourth.asMember(() => fourth.join({ ...body, joinRequestID: '00000000-0000-4000-8000-000000000004' })))
      .rejects.toMatchObject({ status: 409 });
    // Another member sending the same request ID has no link: an ordinary join, refused for the taken seat.
    const other = fourth.asMember(() => fourth.join(body), 'other-member');
    await expect(other).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(await other.catch((error: unknown) => error))).not.toContain(seat.playerCredentials);
    await fourth.db.flushAndClose();
  });

  it('refuses a replay after reload once the seat holds a different credential', async () => {
    const first = await bootMember();
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000005' };
    await first.asMember(() => first.join(body));
    // The member's seat was later refilled (a leave and a guest join, same
    // name) while the link row survived, e.g. because the trigger that drops
    // it never ran on this database copy.
    const { metadata } = await first.db.fetch(memberMatch, { metadata: true });
    metadata.players[1] = { ...metadata.players[1], name: 'Bob', credentials: 'guest-secret-fixture' };
    await first.db.setMetadata(memberMatch, metadata);
    await first.db.flushAndClose();

    const second = await bootMember({ sql: first.sql, seats: first.seats, create: false });
    const replay = second.asMember(() => second.join(body));
    await expect(replay).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(await replay.catch((error: unknown) => error))).not.toContain('guest-secret-fixture');
    await second.db.flushAndClose();
  });

  describe('seat recovery (recoverSeat route) never creates a join', () => {
    const seatOf = async (db: MemberPostgresStore, seat: number) =>
      (await db.fetch(memberMatch, { metadata: true })).metadata.players[seat];

    it('returns the seat a committed join proved', async () => {
      const { db, join, asMember } = await bootMember();
      const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000011' };
      const seat = await asMember(() => join(body));
      await expect(asMember(() => join({ ...body, recovery: true }))).resolves.toEqual(seat);
      await db.flushAndClose();
    });

    it('returns the seat a rematch assigned instead of the one the request asked for', async () => {
      const { db, join, asMember } = await bootMember();
      // An early host decline: the next joiner takes the host seat whatever seat it asked for.
      const { metadata } = await db.fetch(memberMatch, { metadata: true });
      await db.setMetadata(memberMatch, {
        ...metadata,
        [REMATCH]: { fromMatchID: 'previous', createdAt: Date.now(), hostDeclined: true, hostResolved: false, joins: [] },
      });
      const body = { playerID: '2', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000017' };
      const seat = await asMember(() => join(body));
      expect(seat.playerID).toBe('0');

      // The browser replays its original request, preferred seat 2 included.
      await expect(asMember(() => join({ ...body, recovery: true }))).resolves.toEqual(seat);
      // The proof still has to match: another request from the same member is refused.
      await expect(asMember(() => join({ ...body, joinRequestID: '00000000-0000-4000-8000-000000000018', recovery: true })))
        .rejects.toMatchObject({ status: 409, code: 'MEMBER_SEATED' });
      await db.flushAndClose();
    });

    it('refuses a request whose join never committed (503) and allocates nothing', async () => {
      const { db, seats, join, asMember, onSeatsChanged } = await bootMember();
      jest.spyOn(seats, 'link').mockRejectedValueOnce(new Error('Connection terminated'));
      const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000012' };
      await expect(asMember(() => join(body))).rejects.toMatchObject({ status: 503 });

      await expect(asMember(() => join({ ...body, recovery: true }))).rejects.toMatchObject({ status: 404, code: 'NO_JOIN_TO_RECOVER' });
      expect(await seatOf(db, 1)).toEqual({ id: 1 });
      expect(await seats.find(memberMatch, 'lagging-member')).toHaveLength(0);
      expect(onSeatsChanged).not.toHaveBeenCalled();
      await db.flushAndClose();
    });

    it('refuses with no link after the host left while another player remains, and allocates no seat', async () => {
      const { db, seats, join, asMember, onSeatsChanged } = await bootMember();
      const { metadata } = await db.fetch(memberMatch, { metadata: true });
      // The host left; a guest still sits in seat 2.
      metadata.players[0] = { id: 0 };
      metadata.players[2] = { id: 2, name: 'Cat', credentials: 'remaining-guest-fixture' };
      await db.setMetadata(memberMatch, metadata);
      const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000013' };

      const recovery = asMember(() => join({ ...body, recovery: true }));
      await expect(recovery).rejects.toMatchObject({ status: 404, code: 'NO_JOIN_TO_RECOVER' });
      expect(JSON.stringify(await recovery.catch((error: unknown) => error))).not.toContain('fixture');
      expect(await seatOf(db, 1)).toEqual({ id: 1 });
      expect(await seats.find(memberMatch, 'lagging-member')).toHaveLength(0);
      expect(onSeatsChanged).not.toHaveBeenCalled();
      await db.flushAndClose();
    });

    it('refuses a request without a verified member (401, retryable) and allocates nothing', async () => {
      const { db, join } = await bootMember();
      await expect(join({ playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000014', recovery: true }))
        .rejects.toMatchObject({ status: 401 });
      expect(await seatOf(db, 1)).toEqual({ id: 1 });
      await db.flushAndClose();
    });

    it('still refuses another member who sends the same request ID (409), never leaking the credential', async () => {
      const { db, join, asMember } = await bootMember();
      const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000015' };
      const seat = await asMember(() => join(body));
      const other = asMember(() => join({ ...body, recovery: true }), 'other-member');
      await expect(other).rejects.toMatchObject({ status: 404, code: 'NO_JOIN_TO_RECOVER' });
      expect(JSON.stringify(await other.catch((error: unknown) => error))).not.toContain(seat.playerCredentials);
      // Same member, different request: the link exists but does not match.
      await expect(asMember(() => join({ ...body, joinRequestID: '00000000-0000-4000-8000-000000000016', recovery: true })))
        .rejects.toMatchObject({ status: 409, code: 'MEMBER_SEATED' });
      await db.flushAndClose();
    });
  });

  it('keeps refusing links made before credential hashes existed (recovery is the seat-link route)', async () => {
    const { db, seats, join, asMember } = await bootMember();
    const body = { playerID: '1', playerName: 'Bob', joinRequestID: '00000000-0000-4000-8000-000000000006' };
    await asMember(() => join(body));
    seats.rows.get(memberMatch)!.forEach((row) => { row.credential_hash = null; });
    await expect(asMember(() => join(body))).rejects.toMatchObject({ status: 409 });
    await db.flushAndClose();
  });
});
