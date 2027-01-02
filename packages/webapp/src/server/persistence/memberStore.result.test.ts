import type { Server, State } from 'boardgame.io';
import { summarizeResult } from '@/game/core/summarizeResult';
import { REMATCH_HOST_CHANGE, type RematchMetadata } from '../rematch';
import { FakeMatchesSql } from './fakeMatchesSql';
import { FakeSeatsSql } from './fakeSeatsSql';
import { hostIdentity } from './hostToken';
import { MatchUnavailableError, MemberPostgresStore } from './memberStore';
import { credentialKey } from './seatCredential';

const HOUR = 3_600_000;

const makeState = (stateID: number, gameover?: unknown, scores = { '0': 7, '1': 7 }): State =>
  ({
    G: { table: { scoreBoard: scores } },
    ctx: { turn: stateID, currentPlayer: '0', numPlayers: 2, playOrder: ['0', '1'], phase: 'round', gameover },
    plugins: {}, _undo: [], _redo: [], _stateID: stateID,
  }) as unknown as State;

const makeMetadata = (): Server.MatchData => ({
  gameName: 'OpenStarTerVillage',
  players: {
    0: { id: 0, name: 'Alice', credentials: 'secret-0', isConnected: true },
    1: { id: 1, name: 'Bob', credentials: 'secret-1', isConnected: true },
  },
  createdAt: 1,
  updatedAt: 1,
});

let now: number;
function makeStore(sql = new FakeMatchesSql(), seats = new FakeSeatsSql()) {
  const store = new MemberPostgresStore({
    databaseUrl: 'postgres://unused@127.0.0.1:1/unused',
    resumeWindowHours: 24,
    endGameRetryDelaysMs: [1],
    backgroundRetryMs: 5,
    backgroundRetryMaxMs: 20,
    reconnectMs: 5,
    sql,
    seats,
    summarizeResult,
  });
  return { store, sql };
}
const asMember = <T>(fn: () => Promise<T>) => hostIdentity.run({ userId: 'member-1' }, fn);
const sweep = (store: MemberPostgresStore) => (store as unknown as { sweepAbandoned(): Promise<void> }).sweepAbandoned();
/** What the stock leave route does to a seat before it calls setMetadata or wipe. */
async function clearSeats(store: MemberPostgresStore, ids = [0, 1], id = 'm1') {
  const metadata = (await store.fetch(id, { metadata: true })).metadata!;
  for (const seat of ids) {
    delete metadata.players[seat].name;
    delete metadata.players[seat].credentials;
  }
  return metadata;
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function finished(store: MemberPostgresStore, id = 'm1') {
  await asMember(() => store.createMatch(id, { initialState: makeState(0), metadata: makeMetadata() }));
  await store.setState(id, makeState(1, { winners: ['0'] }));
  const { metadata } = await store.fetch(id, { metadata: true });
  metadata!.gameover = { winners: ['0'] };
  await store.setMetadata(id, metadata!);
}

beforeEach(() => {
  now = 1_000_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  for (const level of ['warn', 'info', 'log', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('result summary (END-A1, END-A2)', () => {
  it('is written with the final state, once, and never changed by later writes', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const first = sql.rows.get('m1')!.result as { endedAt: number; players: { nickname: string; rank: number }[] };
    expect(first).toMatchObject({ version: 1, endedAt: now, winners: ['0', '1'] });
    expect(first.players.map((p) => [p.nickname, p.rank])).toEqual([['Alice', 1], ['Bob', 1]]);

    now += 5 * HOUR;
    await store.setState('m1', makeState(1, { winners: ['1'] }, { '0': 0, '1': 99 })); // same id: ignored
    await store.setState('m1', makeState(2, { winners: ['1'] }, { '0': 0, '1': 99 })); // later write
    const { metadata } = await store.fetch('m1', { metadata: true });
    metadata!.players[0].name = 'Renamed';
    delete metadata!.players[1].credentials;
    await store.setMetadata('m1', metadata!);
    expect(sql.rows.get('m1')!.result).toEqual(first);
    expect((await store.readResult('m1'))).toEqual(first);
    // The later final state changed nothing: not the scoreboard either, so a restart still trusts the summary.
    const row = sql.rows.get('m1')!;
    expect(row.state_id).toBe(1);
    expect((row.state as State).G.table.scoreBoard).toEqual({ '0': 7, '1': 7 });
    now += HOUR;
    const { store: next } = makeStore(sql);
    await next.connect();
    await next.fetch('m1', { state: true });
    expect(await next.readResult('m1')).toEqual(first);
  });

  it('keeps the host and the row when a guest would take over a finished match', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const metadata = (await store.fetch('m1', { metadata: true })).metadata as RematchMetadata;
    metadata[REMATCH_HOST_CHANGE] = { userId: undefined };
    await store.setMetadata('m1', metadata);
    expect(store.hostUserId('m1')).toBe('member-1');
    expect(sql.rows.get('m1')!.host_user_id).toBe('member-1');
    expect(await store.readResult('m1')).toBeDefined();
  });

  it('keeps metadata.gameover equal to the state when a stale metadata write arrives', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    const stale = makeMetadata(); // read before the game ended, written back after
    await store.setState('m1', makeState(1, null));
    await store.setMetadata('m1', stale);
    expect((await store.fetch('m1', { metadata: true })).metadata!.gameover).toBeNull();
    expect((sql.rows.get('m1')!.metadata as { gameover: unknown }).gameover).toBeNull();
  });

  it('restores a missing metadata.gameover from the row state on load', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    delete (sql.rows.get('m1')!.metadata as { gameover?: unknown }).gameover;
    const { store: next } = makeStore(sql);
    await next.connect();
    expect((await next.fetch('m1', { metadata: true })).metadata!.gameover).toEqual({ winners: ['0'] });
    expect(await next.listMatches({ where: { isGameover: true } })).toEqual(['m1']);
    expect(await next.listMatches({ where: { isGameover: false } })).toEqual([]);
  });

  it.each([[null], [false]])('filters a match that ended with %p as finished, in memory and after a restart', async (gameover) => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('over', { initialState: makeState(0), metadata: makeMetadata() }));
    await asMember(() => store.createMatch('live', { initialState: makeState(0), metadata: makeMetadata() }));
    await store.setState('over', makeState(1, gameover));
    const { store: next } = makeStore(sql);
    await next.connect();
    for (const each of [store, next]) {
      expect(await each.listMatches({ where: { isGameover: true } })).toEqual(['over']);
      expect(await each.listMatches({ where: { isGameover: false } })).toEqual(['live']);
    }
  });

  it('has no result for an unfinished, unknown or guest-hosted match', async () => {
    const { store } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('open', { initialState: makeState(0), metadata: makeMetadata() }));
    await store.createMatch('guest', { initialState: makeState(0), metadata: makeMetadata() });
    await store.setState('guest', makeState(1, { winners: ['0'] }));
    expect(await store.readResult('open')).toBeUndefined();
    expect(await store.readResult('guest')).toBeUndefined();
    expect(await store.readResult('nope')).toBeUndefined();
  });
});

describe('leaving a finished match (END-A3, END-A6)', () => {
  describe('seat links kept for the match history (HIST-A3)', () => {
    const key = (n: number | string) => credentialKey(`secret-${n}`);
    const link = (seat: number, user: string, hash: string | null = key(seat)) =>
      ({ player_id: String(seat), user_id: user, join_request_hash: null, credential_hash: hash });
    async function linked() {
      const seats = new FakeSeatsSql();
      const { store, sql } = makeStore(undefined, seats);
      await store.connect();
      await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
      seats.rows.set('m1', [link(0, 'member-1'), link(1, 'member-2')]);
      const users = () => (seats.rows.get('m1') ?? []).map((row) => row.user_id);
      const leave = async (seat: number) => store.setMetadata('m1', await clearSeats(store, [seat]));
      return { store, sql, seats, users, leave };
    }
    const end = (store: MemberPostgresStore) => store.setState('m1', makeState(1, { winners: ['0'] }));

    it('drops the link of a seat left before the end when that leave was not saved and the next write is final', async () => {
      const { store, sql, users, leave } = await linked();
      sql.failNext(1);
      await leave(1);
      await end(store);
      expect(users()).toEqual(['member-1']);
    });

    it('also drops it when the member joined after the metadata was last read', async () => {
      const { store, sql, seats, users, leave } = await linked();
      await leave(1);
      seats.rows.set('m1', [link(0, 'member-1')]);
      await store.fetch('m1', { metadata: true });
      const staged = structuredClone((await store.fetch('m1', { metadata: true })).metadata!);
      staged.players[1] = { id: 1, name: 'Cara', credentials: 'secret-c' };
      await store.saveMemberSeat('m1', '1', 'member-3', { metadata: staged });
      expect(users()).toEqual(['member-1', 'member-3']);
      sql.failNext(1);
      await leave(1);
      await end(store);
      expect(users()).toEqual(['member-1']);
    });

    it('keeps the link of a member who took over a left seat and leaves after the end', async () => {
      const { store, sql, seats, users, leave } = await linked();
      sql.failNext(1);
      await leave(1);
      const staged = structuredClone((await store.fetch('m1', { metadata: true })).metadata!);
      staged.players[1] = { id: 1, name: 'Cara', credentials: 'secret-c' };
      seats.rows.set('m1', [link(0, 'member-1')]); // the trigger drops the old link when the new occupant is written
      await store.saveMemberSeat('m1', '1', 'member-3', { metadata: staged });
      await end(store);
      await leave(1);
      expect(users()).toEqual(['member-1', 'member-3']);
    });

    it('drops the old link when a guest took the seat before the unsaved leave reached the database', async () => {
      const { store, sql, users, leave } = await linked();
      sql.failNext(2);
      await leave(1);
      const metadata = (await store.fetch('m1', { metadata: true })).metadata!;
      metadata.players[1] = { id: 1, name: 'Guest', credentials: 'secret-g' };
      await store.setMetadata('m1', metadata);
      await end(store);
      expect(users()).toEqual(['member-1']);
    });

    it('keeps every link when the players leave while the final state is still unsaved', async () => {
      const { store, sql, users, leave } = await linked();
      sql.failAll = true;
      await end(store);
      await leave(1).catch(() => undefined);
      sql.failAll = false;
      await wait(50);
      await store.wipe('m1');
      expect(users()).toEqual(['member-1', 'member-2']);
    });

    it('drops it too when a seat move after the end is the first write to save the final state', async () => {
      const { store, sql, users, leave } = await linked();
      sql.failAll = true;
      await leave(1);
      await end(store).catch(() => undefined);
      sql.failAll = false;
      const staged = structuredClone((await store.fetch('m1', { metadata: true })).metadata!);
      staged.players[0] = { ...staged.players[0], credentials: 'secret-moved' };
      let afterSeatWrite: string[] = [];
      const commit = sql.transaction.bind(sql);
      jest.spyOn(sql, 'transaction').mockImplementationOnce(async (run) => {
        await commit(run);
        afterSeatWrite = users();
        sql.failAll = true; // only the seat transaction lands
      });
      await store.saveMemberSeat('m1', '0', 'member-1', { metadata: staged });
      sql.failAll = false;
      await store.flushAndClose();
      expect(afterSeatWrite).toEqual(['member-1']);
      expect(users()).toEqual(['member-1']);
    });

    it('keeps the link without a credential hash of a player who is still seated', async () => {
      const { store, seats, users } = await linked();
      seats.rows.set('m1', [link(0, 'member-1'), link(1, 'member-2', null)]);
      await end(store);
      expect(users()).toEqual(['member-1', 'member-2']);
    });
  });

  it('keeps the row when everyone leaves, writes the cleared seats, and restores without credentials', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const { metadata } = await store.fetch('m1', { metadata: true });
    for (const player of Object.values(metadata!.players)) {
      delete player.name;
      delete player.credentials;
    }
    await store.wipe('m1');
    expect(sql.rows.get('m1')!.abandoned).toBe(false);
    expect(JSON.stringify(sql.rows.get('m1')!.metadata)).not.toContain('secret');

    const { store: next } = makeStore(sql);
    await next.connect();
    const restored = (await next.fetch('m1', { metadata: true })).metadata!;
    expect(Object.values(restored.players).some((p) => p.credentials || p.name)).toBe(false);
    expect((await next.fetch('m1', { state: true })).state!.ctx.gameover).toEqual({ winners: ['0'] });
  });

  it('does not lose an unsaved final state when everyone leaves, and removes it once saved', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    sql.failAll = true;
    await store.setState('m1', makeState(1, { winners: ['0'] }));
    expect(store.endGameUnsaved('m1')).toBe(true);
    const { metadata } = await store.fetch('m1', { metadata: true });
    for (const player of Object.values(metadata!.players)) {
      delete player.name;
      delete player.credentials;
    }
    await expect(store.wipe('m1')).rejects.toBeInstanceOf(MatchUnavailableError);
    // Still in memory: the result is readable.
    expect((await store.readResult('m1'))?.winners).toEqual(['0', '1']);
    expect(sql.rows.get('m1')!.is_gameover).toBe(false);

    sql.failAll = false;
    await wait(80);
    expect(sql.rows.get('m1')!.is_gameover).toBe(true);
    expect(sql.rows.get('m1')!.abandoned).toBe(false);
    expect(store.endGameUnsaved('m1')).toBe(false);
    // Saved, so it left memory: reading it again goes through the row.
    const reads = jest.spyOn(sql, 'findResult');
    expect((await store.readResult('m1'))?.winners).toEqual(['0', '1']);
    expect(reads).toHaveBeenCalled();
  });

  it('fails a leave with 503 while the database is down and keeps retrying, so old credentials cannot return', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    sql.failAll = true;
    const { metadata } = await store.fetch('m1', { metadata: true });
    delete metadata!.players[0].name;
    delete metadata!.players[0].credentials;
    await expect(store.setMetadata('m1', metadata!)).rejects.toMatchObject({ status: 503 });
    sql.failAll = false;
    await wait(80);
    const written = sql.rows.get('m1')!.metadata as { players: Record<number, { credentials?: string }> };
    expect(written.players[0].credentials).toBeUndefined();
    const { store: next } = makeStore(sql);
    await next.connect();
    const restored = (await next.fetch('m1', { metadata: true })).metadata!;
    expect(restored.players[0]).not.toHaveProperty('credentials');
    expect(restored.players[1].name).toBe('Bob');
  });

  it('survives the last leave while the final write is still running and then fails', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    let release!: () => void;
    sql.writeGate = new Promise<void>((resolve) => { release = resolve; });
    const ending = store.setState('m1', makeState(1, { winners: ['0'] }));
    await clearSeats(store);
    const leaving = store.wipe('m1');
    sql.failAll = true;
    release();
    await ending;
    await expect(leaving).rejects.toBeInstanceOf(MatchUnavailableError);
    expect((await store.readResult('m1'))?.winners).toEqual(['0', '1']);
    sql.writeGate = undefined;
    sql.failAll = false;
    await wait(80);
    const row = sql.rows.get('m1')!;
    expect(row.is_gameover).toBe(true);
    expect(JSON.stringify(row.metadata)).not.toMatch(/credentials|Alice|Bob/);
    expect(store.unsavedMatchIDs()).toEqual([]);
    expect(store.hostUserId('m1')).toBeUndefined(); // left memory
  });

  it('lets the last player leave after an earlier seat transaction failed', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    sql.failNext();
    await expect(store.saveMemberSeat('m1', '0', 'member-1')).rejects.toThrow();
    await store.setState('m1', makeState(1, { winners: ['0'] }));
    await clearSeats(store);
    await store.wipe('m1');
    expect(store.hostUserId('m1')).toBeUndefined();
    expect(store.status()).toBe('on');
  });

  it('never loads an unfinished match back while everyone left and its row is not marked yet', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    let release!: () => void;
    sql.writeGate = new Promise<void>((resolve) => { release = resolve; });
    const moving = store.setState('m1', makeState(1));
    await clearSeats(store);
    const leaving = store.wipe('m1');
    expect((await store.fetch('m1', { metadata: true })).metadata).toBeUndefined();
    sql.writeGate = undefined;
    release();
    await Promise.all([moving, leaving]);
    expect(sql.rows.get('m1')!.abandoned).toBe(true);
    expect((await store.fetch('m1', { metadata: true })).metadata).toBeUndefined();
  });
});

describe('an unfinished match everyone left while the database fails', () => {
  const left = async () => {
    const made = makeStore();
    await made.store.connect();
    await asMember(() => made.store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    made.sql.failAbandon = true;
    await clearSeats(made.store);
    await made.store.wipe('m1');
    return made;
  };

  it('never comes back with its old credentials, and is marked once the database recovers', async () => {
    const { store, sql } = await left();
    expect(store.status()).toBe('degraded');
    await wait(15); // a retry failed too
    expect(await store.fetch('m1', { metadata: true })).toEqual({});
    expect(await store.listMatches()).toEqual([]);
    sql.failAbandon = false;
    await wait(15);
    expect(sql.rows.get('m1')!.abandoned).toBe(true);
    expect(store.status()).toBe('on');
    expect(await store.fetch('m1', { metadata: true })).toEqual({});
  });

  it('is marked when the database is back before the store has reconnected', async () => {
    const { store, sql } = makeStore();
    (store as unknown as { opts: { reconnectMs: number } }).opts.reconnectMs = 60_000;
    sql.migrateFails = true;
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    expect(sql.rows.has('m1')).toBe(true);
    await store.wipe('m1');
    expect(sql.rows.get('m1')!.abandoned).toBe(true);
    await store.flushAndClose();
  });

  it('is marked on shutdown, and shutdown reports it when that fails', async () => {
    const saved = await left();
    saved.sql.failAbandon = false;
    expect(await saved.store.flushAndClose()).toBe(true);
    expect(saved.sql.rows.get('m1')!.abandoned).toBe(true);
    const lost = await left();
    expect(await lost.store.flushAndClose()).toBe(false);
  });
});

describe('grace period (END-A3, END-A4)', () => {
  it('does not list a finished match as unfinished while its final write is failing', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    sql.failNext(1_000); // writes only: the list can still read the unfinished row
    await store.setState('m1', makeState(1, { winners: ['0'] }));
    expect(sql.rows.get('m1')!.is_gameover).toBe(false);
    expect(await store.listMatches({ where: { isGameover: false } })).toEqual([]);
    expect(await store.listMatches({ where: { isGameover: true } })).toEqual(['m1']);
    await store.flushAndClose();
  });

  it('answers a time filter the same way before and after the match is loaded', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    const { store: next } = makeStore(sql);
    await next.connect();
    const where = { updatedAfter: 5 }; // the row was written now, the match itself last changed at 1
    expect(await next.listMatches({ where })).toEqual([]);
    expect(await next.listMatches({ where })).toEqual([]);
    expect(await next.listMatches()).toEqual(['m1']);
  });

  it('leaves out a match that ends while an unfinished list waits for the rows', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    let release!: (ids: string[]) => void;
    jest.spyOn(sql, 'listRestorable').mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const listing = store.listMatches({ where: { isGameover: false } });
    await store.setState('m1', makeState(1, { winners: ['0'] }));
    release(['m1']);
    expect(await listing).toEqual([]);
  });

  it('forgets an expired row once the database stops listing it', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    now += 25 * HOUR;
    sql.rows.get('m1')!.updatedAt = now;
    const { store: next } = makeStore(sql);
    await next.connect();
    await next.listMatches();
    const { expiredRows } = next as unknown as { expiredRows: Map<string, number> };
    await sweep(next);
    expect(expiredRows.size).toBe(1);
    now += 24 * HOUR;
    await sweep(next);
    expect(expiredRows.size).toBe(0);
    expect(await next.listMatches()).toEqual([]);
  });

  it('counts from the end of the game: later writes and restarts do not extend it', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    now += 20 * HOUR;
    const { metadata } = await store.fetch('m1', { metadata: true });
    metadata!.players[0].isConnected = false;
    await store.setMetadata('m1', metadata!); // updated_at is now 4 hours from the limit's end
    const { store: restarted } = makeStore(sql);
    await restarted.connect();
    expect((await restarted.fetch('m1', { state: true })).state).toBeDefined();
    now += 5 * HOUR; // 25 h after the end, 5 h after the last write
    const { store: later } = makeStore(sql);
    await later.connect();
    expect((await later.fetch('m1', { state: true })).state).toBeUndefined();
    expect(await later.listMatches()).toEqual([]);
    expect((await later.readResult('m1'))?.winners).toEqual(['0', '1']);
  });

  it('lists another ongoing match while an expired one is skipped, and survives a row that vanishes after listing', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store, 'done');
    now += 30 * HOUR;
    const { store: next } = makeStore(sql);
    await next.connect();
    await asMember(() => next.createMatch('live', { initialState: makeState(0), metadata: makeMetadata() }));
    expect(await next.listMatches()).toEqual(['live']);

    const listed = jest.spyOn(sql, 'listRestorable').mockResolvedValue(['live', 'ghost']);
    expect(await next.listMatches()).toEqual(['live']);
    listed.mockRestore();
  });

  it('leaves out a match that is swept while the list waits for the rows', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store, 'done');
    await asMember(() => store.createMatch('live', { initialState: makeState(0), metadata: makeMetadata() }));
    now += 25 * HOUR;
    let release!: (ids: string[]) => void;
    jest.spyOn(sql, 'listRestorable').mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const listing = store.listMatches();
    await sweep(store);
    release([]);
    expect(await listing).toEqual(['live']);
  });

  it('does not list or load an ended match whose row was updated just now, and reads that row once', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    now += 25 * HOUR;
    sql.rows.get('m1')!.updatedAt = now;
    const { store: next } = makeStore(sql);
    await next.connect();
    const reads = jest.spyOn(sql, 'findRestorable');
    expect(await next.listMatches()).toEqual([]);
    expect(await next.listMatches()).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('disconnects watchers who stayed after everyone left, once the grace period ends', async () => {
    const { store } = makeStore();
    const expired = jest.fn();
    store.matchExpired = expired;
    await store.connect();
    await finished(store);
    await clearSeats(store);
    await store.wipe('m1');
    await sweep(store);
    expect(expired).not.toHaveBeenCalled();
    now += 25 * HOUR;
    await sweep(store);
    await sweep(store);
    expect(expired.mock.calls).toEqual([['m1']]);
  });

  it('removes an expired, saved match from memory on the sweep even with sockets connected, and disconnects them', async () => {
    const { store } = makeStore();
    const expired = jest.fn();
    store.matchExpired = expired;
    await store.connect();
    await finished(store);
    await store.fetch('m1', { metadata: true });
    now += 25 * HOUR;
    await (store as unknown as { sweepAbandoned(): Promise<void> }).sweepAbandoned();
    expect(expired).toHaveBeenCalledWith('m1');
    expect((await store.fetch('m1', { state: true })).state).toBeUndefined();
  });

  it('never sweeps a finished match whose final state is not saved', async () => {
    const { store, sql } = makeStore();
    const expired = jest.fn();
    store.matchExpired = expired;
    await store.connect();
    await asMember(() => store.createMatch('m1', { initialState: makeState(0), metadata: makeMetadata() }));
    sql.failAll = true;
    await store.setState('m1', makeState(1, { winners: ['0'] }));
    now += 25 * HOUR;
    await (store as unknown as { sweepAbandoned(): Promise<void> }).sweepAbandoned();
    expect(expired).not.toHaveBeenCalled();
    store.flushAndClose().catch(() => undefined);
  });
});

describe('old and forged rows (END-A2)', () => {
  it('treats a row whose result is the raw gameover as old: computed from the row, end time from updated_at, kept on the next write', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const row = sql.rows.get('m1')!;
    const forged = { version: 1, endedAt: now + 99 * HOUR, winners: ['0'], players: [{ playerID: '0', nickname: 'fake', score: 7, rank: 1 }] };
    (row.state as State).ctx.gameover = forged;
    row.result = forged;
    row.updatedAt = now - 2 * HOUR;

    const { store: next } = makeStore(sql);
    await next.connect();
    const result = await next.readResult('m1'); // from the row, not written back
    expect(result?.endedAt).toBe(now - 2 * HOUR);
    expect(result?.players.map((p) => p.nickname)).toEqual(['Alice', 'Bob']);
    expect(row.result).toEqual(forged);

    await next.fetch('m1', { state: true });
    const { metadata } = await next.fetch('m1', { metadata: true });
    await next.setMetadata('m1', metadata!);
    expect((sql.rows.get('m1')!.result as { endedAt: number }).endedAt).toBe(now - 2 * HOUR);
    now += 1 * HOUR;
    const { store: again } = makeStore(sql);
    await again.connect();
    expect((await again.readResult('m1'))?.endedAt).toBe(now - 3 * HOUR);
  });

  it('does not trust a raw gameover that is right about scores and winners but not about names and time', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const row = sql.rows.get('m1')!;
    const forged = JSON.parse(JSON.stringify(row.result)) as { endedAt: number; players: { nickname: string }[] };
    forged.endedAt = now + 99 * HOUR;
    forged.players.forEach((player) => { player.nickname = 'Mallory'; });
    row.result = forged;
    (row.state as State).ctx.gameover = forged;
    const { store: next } = makeStore(sql);
    await next.connect();
    for (const load of [false, true]) {
      if (load) await next.fetch('m1', { state: true });
      const result = await next.readResult('m1');
      expect(result?.endedAt).toBe(now);
      expect(result?.players.map((p) => p.nickname)).toEqual(['Alice', 'Bob']);
    }
  });

  it('gives a row with an unusable result the grace period of an old row', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    sql.rows.get('m1')!.result = { version: 2, endedAt: 1 };
    const { store: next } = makeStore(sql);
    await next.connect();
    expect(await next.listMatches()).toEqual(['m1']);
    expect((await next.readResult('m1'))?.endedAt).toBe(now);
  });

  it('refuses a stored summary that disagrees with the scoreboard', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const row = sql.rows.get('m1')!;
    (row.result as { winners: string[] }).winners = ['1', 'x'];
    (row.result as { players: { nickname: string }[] }).players[0].nickname = 'Mallory';
    const result = await makeStore(sql).store.readResult('m1').catch(() => undefined);
    expect(result).toBeUndefined(); // not connected yet: unavailable
    const { store: next } = makeStore(sql);
    await next.connect();
    expect((await next.readResult('m1'))?.players.map((p) => p.nickname)).toEqual(['Alice', 'Bob']);
  });

  it('gives 404 (undefined) for a row of another game version and 503 when the database cannot be read', async () => {
    const { store, sql } = makeStore();
    await store.connect();
    await finished(store);
    const { store: next } = makeStore(sql);
    await next.connect();
    sql.rows.get('m1')!.game_version = 'other';
    expect(await next.readResult('m1')).toBeUndefined();
    sql.rows.get('m1')!.game_version = (await import('@/game/gameVersion')).GAME_VERSION;
    sql.failAll = true;
    await expect(next.readResult('m1')).rejects.toBeInstanceOf(MatchUnavailableError);
  });
});
