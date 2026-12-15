import fs from 'node:fs';
import path from 'node:path';
import type { Game } from 'boardgame.io';
import * as Sentry from '@sentry/node';
import { createMatch } from 'boardgame.io/internal';
import { FakeMatchesSql } from './fakeMatchesSql';
import { hostIdentity } from './hostToken';
import { MemberPostgresStore } from './memberStore';
import { hasPendingResync, PersistentMaster, PersistentSocketIO, queueUpdate, RESYNC_RETRY } from './persistentMaster';

jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));

const SEAT_SECRET = 'seat-credential-sentinel-c7';

const counter: Game<{ n: number }> = {
  name: 'counter',
  setup: () => ({ n: 0 }),
  moves: { bump: ({ G }) => { G.n += 1; } },
};

async function setup({ moveWriteWaitMs }: { moveWriteWaitMs?: number } = {}) {
  const sql = new FakeMatchesSql();
  const store = new MemberPostgresStore({
    databaseUrl: 'postgres://unused@127.0.0.1:1/unused',
    resumeWindowHours: 24,
    endGameRetryDelaysMs: [],
    moveWriteWaitMs,
    sql,
  });
  await store.connect();
  const match = createMatch({ game: counter, numPlayers: 2, unlisted: false, setupData: undefined });
  if ('setupDataError' in match) throw new Error('setup');
  match.metadata.players[0].credentials = `${SEAT_SECRET}-0`;
  match.metadata.players[0].name = 'Alice';
  await hostIdentity.run({ userId: 'member-1' }, () => store.createMatch('m1', match));

  const order: string[] = [];
  const update = sql.update.bind(sql);
  sql.update = async (tx, row) => {
    order.push(`write:${row.state_id}`);
    return update(tx, row);
  };
  const sent: { playerID: string | null; type: string; args: unknown[] }[] = [];
  const transport = {
    send: jest.fn((data: { playerID: string | null; type: string; args: unknown[] }) => { sent.push(data); }),
    sendAll: jest.fn((payload: { type: string; args: unknown[] }) => { order.push(`broadcast:${payload.type}`); }),
  };
  const master = new PersistentMaster(counter, store, transport as never, undefined);
  const bumpArgs = (stateID: number) =>
    [{ type: 'MAKE_MOVE', payload: { type: 'bump', args: [], playerID: '0', credentials: `${SEAT_SECRET}-0` } } as never, stateID, 'm1', '0'] as const;
  const bump = (stateID: number) => master.onUpdate(...bumpArgs(stateID));
  /** A move as the socket transport runs it: a fresh master, queued on the match's real queue. */
  const queueBump = (queue: ReturnType<PersistentSocketIO['getMatchQueue']>, stateID: number) =>
    queueUpdate(queue, new PersistentMaster(counter, store, transport as never, undefined), [...bumpArgs(stateID)]);
  return { sql, store, transport, order, sent, bump, queueBump };
}

let logs: string[];
beforeEach(() => {
  logs = [];
  jest.mocked(Sentry.captureException).mockClear();
  for (const level of ['warn', 'error', 'info', 'log'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(JSON.stringify(args)); });
  }
});
afterEach(() => jest.restoreAllMocks());

describe('PersistentMaster (DB-C7, DB-P9)', () => {
  it('attempts the write before broadcasting the move', async () => {
    const { bump, order, store } = await setup();
    await bump(0);
    expect(order).toEqual(['write:1', 'broadcast:update']);
    expect((await store.fetch('m1', { state: true })).state.G).toEqual({ n: 1 });
  });

  it('publishes a move whose write failed transiently, and writes the latest state next time (DB-C8)', async () => {
    const { bump, order, sql, transport } = await setup();
    sql.failNext(1);
    await expect(bump(0)).resolves.toBeUndefined();
    expect(transport.sendAll).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['broadcast:update']);
    await bump(1);
    expect(order).toEqual(['broadcast:update', 'write:2', 'broadcast:update']);
    expect(sql.rows.get('m1')!.state_id).toBe(2);
  });

  it('never publishes a hard _stateID reject; it sends the mover an authoritative sync and reports it', async () => {
    const { bump, sql, transport, sent } = await setup();
    await bump(0);
    transport.sendAll.mockClear();
    // Another writer is ahead in PostgreSQL.
    const row = sql.rows.get('m1')!;
    row.state_id = 9;
    (row.state as { G: { n: number }; _stateID: number }).G = { n: 42 };
    (row.state as { _stateID: number })._stateID = 9;

    await expect(bump(1)).resolves.toEqual({ error: 'stale state rejected' });
    expect(transport.sendAll).not.toHaveBeenCalled();
    const sync = sent.find((message) => message.type === 'sync')!;
    expect(sync.playerID).toBe('0');
    const [matchID, syncInfo] = sync.args as [string, { state: { G: unknown; _stateID: number }; filteredMetadata: object[] }];
    expect(matchID).toBe('m1');
    expect(syncInfo.state).toMatchObject({ G: { n: 42 }, _stateID: 9 });
    expect(JSON.stringify(syncInfo.filteredMetadata)).not.toContain(SEAT_SECRET);

    const operations = jest.mocked(Sentry.captureException).mock.calls.map(([, hint]) =>
      (hint as { tags: { operation: string } }).tags.operation);
    expect(operations).toContain('stale-state-rejected');
    expect(JSON.stringify(jest.mocked(Sentry.captureException).mock.calls)).not.toContain(SEAT_SECRET);
    expect(logs.join('\n')).not.toContain(SEAT_SECRET);
  });
});

describe('a pending resync while the database wakes', () => {
  const until = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 2_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  it('refuses a move at once instead of queueing it behind a hanging reload, then resyncs when it lands', async () => {
    const { bump, sql, transport } = await setup({ moveWriteWaitMs: 20 });
    await bump(0);
    // A move published past the write deadline...
    let releaseWrite!: () => void;
    sql.writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    await expect(bump(1)).resolves.toBeUndefined();
    // ...is rejected as stale once the write lands: another writer reached state 9.
    const row = sql.rows.get('m1')!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
    // The reload that follows meets a database that is still waking.
    let wake!: () => void;
    sql.readGate = new Promise((resolve) => { wake = resolve; });
    sql.writeGate = undefined;
    releaseWrite();
    await until(() => hasPendingResync('m1'), 'stale rejection recorded');
    transport.sendAll.mockClear();

    const started = Date.now();
    await expect(bump(2)).resolves.toEqual({ error: 'match resync pending' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(transport.sendAll).not.toHaveBeenCalled();

    wake();
    await until(() => !hasPendingResync('m1'), 'resync landed');
    expect(transport.sendAll).toHaveBeenCalledWith(expect.objectContaining({ type: 'sync' }));
    // Play continues from the stored state.
    await expect(bump(9)).resolves.toBeUndefined();
    expect(sql.rows.get('m1')!.state_id).toBe(10);
  });

  it('refuses moves queued together during one hanging reload within one wait window, not one window each', async () => {
    const { bump, queueBump, sql } = await setup({ moveWriteWaitMs: 20 });
    await bump(0);
    let releaseWrite!: () => void;
    sql.writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    await bump(1);
    const row = sql.rows.get('m1')!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
    let wake!: () => void;
    sql.readGate = new Promise((resolve) => { wake = resolve; });
    sql.writeGate = undefined;
    releaseWrite();
    await until(() => hasPendingResync('m1'), 'stale rejection recorded');

    // boardgame.io's own per-match queue (concurrency one), as the transport uses it.
    const queue = new PersistentSocketIO().getMatchQueue('m1');
    const started = Date.now();
    const settled: number[] = [];
    const results = await Promise.all([2, 3, 4].map((stateID) =>
      queueBump(queue, stateID).then((result) => { settled.push(Date.now() - started); return result; })));
    expect(results).toEqual(Array(3).fill({ error: 'match resync pending' }));
    // One window for all three (it was ~300/600/900 ms when each waited its own).
    expect(Math.max(...settled)).toBeLessThan(RESYNC_RETRY.moveWaitMs + 150);

    wake();
    await until(() => !hasPendingResync('m1'), 'resync landed');
  });

  it('never holds the match queue on the reload after a stale rejection inside the write bound', async () => {
    // Review round 3 (P1): a move whose write was rejected as stale within
    // the bound awaited the reload that builds the mover's sync inside the
    // match queue. With the database waking, every later move of the match
    // stayed queued past its deadline (650 ms in the reproduction).
    const { bump, queueBump, sql, sent, transport } = await setup();
    await bump(0);
    const queue = new PersistentSocketIO().getMatchQueue('m1');
    let releaseWrite!: () => void;
    sql.writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    const arrivals: number[] = [];
    const settled: number[] = [];
    const queued = (stateID: number) => {
      arrivals.push(Date.now());
      const index = arrivals.length - 1;
      return queueBump(queue, stateID).then((result) => { settled[index] = Date.now(); return result; });
    };
    const first = queued(1);
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Another writer reached state 9, and the reload meets a waking database.
    const row = sql.rows.get('m1')!;
    row.state_id = 9;
    row.state = { ...(row.state as object), _stateID: 9, G: { n: 42 } } as never;
    let wake!: () => void;
    sql.readGate = new Promise((resolve) => { wake = resolve; });
    sql.writeGate = undefined;
    releaseWrite();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = [queued(2), queued(3)];

    await expect(first).resolves.toEqual({ error: 'stale state rejected' });
    await expect(Promise.all(later)).resolves.toEqual(Array(2).fill({ error: 'match resync pending' }));
    settled.forEach((at, index) => expect(at - arrivals[index]).toBeLessThan(RESYNC_RETRY.moveWaitMs + 150));

    // Once the database wakes every client gets the stored state and play goes on.
    wake();
    await until(() => !hasPendingResync('m1'), 'resync landed');
    expect([...transport.sendAll.mock.calls.map(([payload]) => payload), ...sent])
      .toContainEqual(expect.objectContaining({ type: 'sync' }));
    await expect(queued(9)).resolves.toBeUndefined();
    expect(sql.rows.get('m1')!.state_id).toBe(10);
  });
});

describe('no boardgame.io library patch (DB-C7)', () => {
  const root = path.resolve(__dirname, '../../../../..');

  it('has no boardgame.io patch in patches/ or the lockfile', () => {
    const patchesDir = path.join(root, 'patches');
    const patches = fs.existsSync(patchesDir) ? fs.readdirSync(patchesDir) : [];
    expect(patches.filter((name) => name.includes('boardgame.io'))).toEqual([]);
    const lockfile = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
    const patchedSection = lockfile.split('\npatchedDependencies:')[1]?.split('\n\n')[0] ?? '';
    expect(patchedSection).not.toContain('boardgame.io');
    const workspace = fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
    expect(workspace).not.toMatch(/boardgame\.io[^\n]*\.patch/);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      pnpm?: { patchedDependencies?: Record<string, string> };
    };
    expect(Object.keys(manifest.pnpm?.patchedDependencies ?? {}).filter((name) => name.startsWith('boardgame.io'))).toEqual([]);
  });
});
