import type { Server, State } from 'boardgame.io';
import { summarizeResult } from '@/game/core/summarizeResult';
import { FakeMatchesSql } from './fakeMatchesSql';
import { hostIdentity } from './hostToken';
import { MatchUnavailableError, MemberPostgresStore } from './memberStore';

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
function makeStore(sql = new FakeMatchesSql()) {
  const store = new MemberPostgresStore({
    databaseUrl: 'postgres://unused@127.0.0.1:1/unused',
    resumeWindowHours: 24,
    endGameRetryDelaysMs: [1],
    backgroundRetryMs: 5,
    backgroundRetryMaxMs: 20,
    reconnectMs: 5,
    sql,
    summarizeResult,
  });
  return { store, sql };
}
const asMember = <T>(fn: () => Promise<T>) => hostIdentity.run({ userId: 'member-1' }, fn);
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
  });
});

describe('grace period (END-A3, END-A4)', () => {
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
