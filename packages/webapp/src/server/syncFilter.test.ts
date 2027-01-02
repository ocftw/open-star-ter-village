import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import type { LogEntry, State } from 'boardgame.io';
import { LobbyClient } from 'boardgame.io/client';
import { createMatch, getFilterPlayerView, InitializeGame, ProcessGameConfig } from 'boardgame.io/internal';
import { Server, type SocketIO } from 'boardgame.io/server';
import game, { type GameState } from '@/game';
import { isSlashWildJobCard, SLASH_EVENT_FUNCTION_NAME } from '@/game/core/slashWildJob';
import { FakeMatchesSql } from './persistence/fakeMatchesSql';
import { FakeSeatsSql } from './persistence/fakeSeatsSql';
import { PersistentSocketIO } from './persistence/persistentMaster';
import { issueTestHostToken } from './persistence/testHostToken';
import { startGameServer, type RunningGameServer } from './gameServer';
import { SafeSocketIO } from './safeSocketIO';
import { applyStockPlayerView as applyPlayerView, getSafeFilterPlayerView } from './syncFilter';

jest.setTimeout(90_000);
jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn(), flush: jest.fn() }));

// socket.io-client is boardgame.io's dependency, not ours.
const bgioRequire = createRequire(require.resolve('boardgame.io/client'));
const { io } = bgioRequire('socket.io-client') as {
  io(url: string, opts?: object): { on(e: string, cb: (...a: unknown[]) => void): void; emit(e: string, ...a: unknown[]): void; close(): void };
};

const SECRET = randomBytes(32).toString('base64url');
const MEMBER_ENV = { MATCH_PERSISTENCE: 'member', DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused', GAME_SERVER_AUTH_SECRET: SECRET };

type Filter = ReturnType<typeof getSafeFilterPlayerView>;
type Frame = Extract<ReturnType<Filter>, { type: 'sync' | 'update' | 'patch' }>;

function frameLog(frame: Frame): LogEntry[] {
  switch (frame.type) {
    case 'sync': return frame.args[1].log;
    case 'update': return frame.args[2];
    case 'patch': return frame.args[4];
  }
}

function move(type: string, args: unknown[] | null): LogEntry {
  return { action: { type: 'MAKE_MOVE', payload: { type, playerID: '0', args } }, _stateID: 0, turn: 1, phase: 'round' };
}

describe('getSafeFilterPlayerView (SYNC-A1, SYNC-A5)', () => {
  const initialState: State<GameState> = InitializeGame({ game: ProcessGameConfig(game), numPlayers: 2 });
  const sync = (log: LogEntry[] = []): Parameters<Filter>[1] => ({
    type: 'sync' as const,
    args: ['m1', { state: initialState, initialState, log, filteredMetadata: [] }],
  });

  it.each(['0', '1', null])('gives initialState the player view of %s', (playerID) => {
    const out = getSafeFilterPlayerView(game)(playerID, sync());
    if (out.type !== 'sync') throw new Error('Expected sync');
    expect(out.args[1].initialState).toEqual(applyPlayerView(game, playerID, initialState));
    const text = JSON.stringify(out);
    expect(text).not.toContain('"decks"');
    expect(text).not.toContain(initialState.plugins.random.data.seed);
    for (const [seat, player] of Object.entries(initialState.G.players)) {
      if (seat === playerID) continue;
      for (const card of player.hand.projects) expect(text).not.toContain(card.id);
    }
  });

  it('keeps a missing initialState as is', () => {
    const payload = { type: 'sync', args: ['m1', { state: initialState, log: [], filteredMetadata: [] }] } as unknown as Parameters<Filter>[1];
    expect(getSafeFilterPlayerView(game)('0', payload)).toEqual(getFilterPlayerView(game)('0', payload));
  });

  const frames = (log: LogEntry[]): Parameters<Filter>[1][] => {
    const state = { ...initialState, deltalog: log, _stateID: 1 };
    return [sync(log), { type: 'update', args: ['m1', state] }, { type: 'patch', args: ['m1', 0, initialState, state] }];
  };

  it('leaves ordinary logs and update/patch frames byte-identical to stock', () => {
    const log = [move('recruit', ['abc123', 'project-slot-0']), move('removeAndRefillJobs', [['abc123']]), move('endActionTurn', [])];
    for (const playerID of ['0', '1', null]) {
      for (const payload of frames(log)) {
        const actual = getSafeFilterPlayerView(game)(playerID, payload) as Frame;
        const stock = getFilterPlayerView(game)(playerID, payload) as Frame;
        expect(JSON.stringify(frameLog(actual))).toBe(JSON.stringify(frameLog(stock)));
        if (payload.type !== 'sync') expect(JSON.stringify(actual)).toBe(JSON.stringify(stock));
      }
    }
  });

  it.each([
    move('createProject', ['project-1', 'slash-0-1', '工程師']),
    move('recruit', ['slash-0-1', 'project-slot-0', '工程師']),
    move('removeAndRefillJobs', [['abc123', 'slash-0-1']]),
    move('contributeOwnedProjects', [{ 'slash-0-1': 1 }]),
    move('contributeJoinedProjects', [[{ projectSlotId: 'project-slot-0', extra: { id: 'slash-0-1' } }]]),
  ])('redacts only the sensitive args of $action.payload.type in sync, update and patch', (entry) => {
    const ordinary = move('recruit', ['abc123', 'project-slot-0']);
    const log = [entry, ordinary];
    const original = JSON.stringify(log);
    for (const payload of frames(log)) {
      for (const viewer of ['1', null, '0']) {
        const out = getSafeFilterPlayerView(game)(viewer, payload) as Frame;
        if (viewer === '0') {
          expect(JSON.stringify(frameLog(out))).toBe(original);
        } else {
          expect(frameLog(out)).toEqual([move(entry.action.payload.type, null), ordinary]);
          expect(JSON.stringify(out)).not.toContain('slash-0-1');
        }
      }
    }
  });
});

it.each([SafeSocketIO, PersistentSocketIO])('%p only broadcasts to the current match after overlapping syncs', async (Transport) => {
  const fixedGame = { ...game, seed: 'sync-filter-538' };
  const { app, db } = Server({ games: [fixedGame], transport: new Transport(), origins: [] });
  for (const id of ['A', 'B']) {
    const match = createMatch({ game: fixedGame, numPlayers: 2, unlisted: false, setupData: undefined });
    if ('setupDataError' in match) throw new Error('Match setup failed');
    match.metadata.players[0].credentials = id;
    await db.createMatch(id, match);
  }

  // Invoke the real connection handlers in-process so both syncs start in the same tick.
  const { _io } = app as Parameters<SocketIO['init']>[0];
  const [connect] = _io!.of(game.name!).listeners('connection');
  function client(id: string) {
    const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
    const frames: [string, string][] = [];
    const emit = (type: string, matchID: string) => frames.push([type, matchID]);
    const socket = { id, on: handlers.set.bind(handlers), join: jest.fn(), emit };
    connect(socket as unknown as Parameters<typeof connect>[0]);
    return {
      sync: handlers.get('sync')!,
      play: (matchID: string) => handlers.get('update')!({
        type: 'MAKE_MOVE', payload: { type: 'endActionTurn', args: [], playerID: '0', credentials: matchID },
      }, 0, matchID, '0'),
      matchesFor: (event: string) => frames.filter(([type]) => type === event).map(([, matchID]) => matchID),
    };
  }
  const owner = client('owner');
  const switching = client('switching');
  await owner.sync('A', '0', 'A');
  await Promise.all([switching.sync('A', null), switching.sync('B', '0', 'B')]);
  expect(switching.matchesFor('sync')).toEqual(['A', 'B']);
  await owner.play('A');
  await switching.play('B');
  expect(owner.matchesFor('update')).toEqual(['A']);
  expect(switching.matchesFor('update')).toEqual(['B']);
});

describe.each([['member'], ['off']])('raw frames with MATCH_PERSISTENCE=%s (SYNC-A1, SYNC-A2, SYNC-A3, SYNC-A6)', (mode) => {
  const servers: RunningGameServer[] = [];
  const sockets: { close(): void }[] = [];
  afterEach(async () => {
    sockets.splice(0).forEach((s) => s.close());
    await Promise.all(servers.splice(0).map((s) => s.stop(1_000)));
  });

  async function boot(sql: FakeMatchesSql, deltaState = false) {
    const running = await startGameServer({
      games: [{ ...game, seed: 'sync-filter-538', deltaState }], port: 0, origins: [],
      env: mode === 'member' ? MEMBER_ENV : { ...MEMBER_ENV, MATCH_PERSISTENCE: 'off' },
      storeOverrides: mode === 'member' ? { sql, seats: new FakeSeatsSql(), endGameRetryDelaysMs: [1], backgroundRetryMs: 30, backgroundRetryMaxMs: 60 } : {},
    });
    servers.push(running);
    return { running, url: `http://localhost:${running.port}` };
  }

  async function setup(deltaState = false) {
    const sql = new FakeMatchesSql();
    const { running, url } = await boot(sql, deltaState);
    const lobby = new LobbyClient({ server: url });
    const headers = mode === 'member' ? { Authorization: `Bearer ${await issueTestHostToken(new TextEncoder().encode(SECRET), { sub: 'member-1' })}` } : undefined;
    const { matchID } = await lobby.createMatch(game.name!, {
      numPlayers: 2, setupData: { forcedFirstEvent: SLASH_EVENT_FUNCTION_NAME },
    }, headers ? { headers } : undefined);
    const a = await lobby.joinMatch(game.name!, matchID, { playerID: '0', playerName: 'A' });
    const b = await lobby.joinMatch(game.name!, matchID, { playerID: '1', playerName: 'B' });
    return { running, url, matchID, sql, creds: [a.playerCredentials, b.playerCredentials] };
  }

  function listen(url: string, matchID: string, playerID: string | null, credentials?: string) {
    const frames: Frame[] = [];
    const socket = io(`${url}/${game.name}`, { transports: ['websocket'] });
    sockets.push(socket);
    for (const type of ['sync', 'update', 'patch']) socket.on(type, (...args) => frames.push({ type, args } as Frame));
    const sync = () => socket.emit('sync', matchID, playerID, credentials, 2);
    sync();
    return { frames, socket, playerID, sync };
  }
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 25_000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${check}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  function checkFrame(frame: Frame, viewer: string | null, state: State<GameState>, initial: State<GameState>) {
    const text = JSON.stringify(frame);
    expect(text).not.toContain('"decks"');
    expect(text).not.toContain(initial.plugins.random.data.seed);
    // Played projects and drawn jobs become public. Check what was still hidden at this state ID.
    const hidden = Object.values(state.G.decks).flatMap((deck) => deck.drawPile.map((card) => card.id));
    for (const [seat, player] of Object.entries(state.G.players)) {
      if (seat !== viewer) hidden.push(...player.hand.projects.map((card) => card.id));
    }
    expect(hidden.filter((id) => text.includes(`"${id}"`))).toEqual([]);
    const wildIds = text.match(/slash-\d+-\d+/g) ?? [];
    expect(wildIds.filter((id) => id.split('-')[1] !== viewer)).toEqual([]);
    if (frame.type === 'sync') {
      const info = frame.args[1];
      expect(info.initialState).toEqual(JSON.parse(JSON.stringify(applyPlayerView(game, viewer, initial))));
      expect(info.state).toEqual(JSON.parse(JSON.stringify(applyPlayerView(game, viewer, state))));
    }
  }

  it.each([
    ['recruit', 'update'], ['recruit', 'patch'],
    ['createProject', 'update'], ['createProject', 'patch'],
  ])('protects a live 斜槓青年 played via %s in every %s and reconnect frame', async (wildMove, delivery) => {
    const { running, url, matchID, creds } = await setup(delivery === 'patch');
    const fetchState = async (): Promise<State<GameState>> => (await running.server.db.fetch(matchID, { state: true })).state!;
    const initial = (await running.server.db.fetch(matchID, { initialState: true })).initialState as State<GameState>;
    let state = initial;
    const owner = listen(url, matchID, '0', creds[0]);
    const other = listen(url, matchID, '1', creds[1]);
    const observer = listen(url, matchID, null);
    const clients = [owner, other, observer];
    await waitFor(() => clients.every((c) => c.frames[0]?.type === 'sync'));

    // Check sync views before the next move can change boardgame.io's shared ctx counters.
    for (const client of clients) checkFrame(client.frames[0], client.playerID, state, initial);

    const play = async (type: string, args: unknown[], valid = true) => {
      const playerID = state.ctx.currentPlayer;
      const index = Number(playerID);
      const counts = clients.map((c) => c.frames.length);
      clients[index].socket.emit('update', {
        type: 'MAKE_MOVE', payload: { type, args, playerID, credentials: creds[index] },
      }, state._stateID, matchID, playerID);
      await waitFor(() => clients.every((c, i) => c.frames[counts[i]]?.type === delivery));
      const next = await fetchState();
      expect(next._stateID).toBe(state._stateID + (valid ? 1 : 0));
      clients.forEach((client, i) => {
        for (const frame of client.frames.slice(counts[i])) checkFrame(frame, client.playerID, next, initial);
      });
      state = next;
    };

    const wild = initial.G.table.jobSlots.find(isSlashWildJobCard)!;
    expect(wild.id).toBe('slash-0-1');
    expect(JSON.stringify(owner.frames[0])).toContain(wild.id);
    // Invalid moves can still trigger a broadcast at the same state ID.
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await play('removeAndRefillJobs', [[wild.id]], false);
    } finally {
      errors.mockRestore();
    }
    for (const client of clients) expect(frameLog(client.frames[1])).toEqual([]);

    // The fixed deal gives the first project two different professions and a matching ordinary job.
    const project = initial.G.players['0'].hand.projects[0];
    const jobs = Object.keys(project.requirements);
    const ordinary = initial.G.table.jobSlots.find((card) => jobs.includes(card.name))!;
    const assigned = jobs.find((name) => name !== ordinary.name)!;
    if (wildMove === 'recruit') {
      await play('createProject', [project.id, ordinary.id]);
      expect(state.G.table.jobSlots).toContainEqual(wild);
    }
    const wildArgs = wildMove === 'recruit'
      ? [wild.id, state.G.table.projectBoard[0].id, assigned]
      : [project.id, wild.id, assigned];
    await play(wildMove, wildArgs);
    expect(state.G.table.jobSlots).not.toContainEqual(wild);
    const liveFrames = clients.map((client) => client.frames.at(-1)!);

    other.socket.close();
    clients[1] = listen(url, matchID, '1', creds[1]);
    owner.sync();
    observer.sync();
    await waitFor(() => clients.every((c) => c.frames.at(-1)?.type === 'sync'));
    clients.forEach((client, i) => {
      checkFrame(client.frames.at(-1)!, client.playerID, state, initial);
      const expected = client === owner ? wildArgs : null;
      for (const frame of [liveFrames[i], client.frames.at(-1)!]) {
        const entry = frameLog(frame).find((e) => e.action.payload.type === wildMove);
        expect(entry?.action.payload.args).toEqual(expected);
      }
    });

    // Finish the game, including hand refills and the next player's own wild card.
    while (state.ctx.gameover === undefined) {
      const pending = state.G.table.fourFreedomsPendingDiscards;
      if (state.ctx.playOrderPos === 1 && pending.length) await play('discardExcessJobCards', [pending]);
      else await play('endActionTurn', []);
    }
  });

  if (mode !== 'member') return;

  /** Seat 0 creates a project with its 斜槓青年, and the move is stored. */
  async function playWild() {
    const match = await setup();
    const { running, url, matchID, sql, creds } = match;
    const initial = structuredClone((await running.server.db.fetch(matchID, { initialState: true })).initialState!) as State<GameState>;
    const clients = [listen(url, matchID, '0', creds[0]), listen(url, matchID, '1', creds[1]), listen(url, matchID, null)];
    await waitFor(() => clients.every((c) => c.frames[0]?.type === 'sync'));
    const project = initial.G.players['0'].hand.projects[0];
    const wild = initial.G.table.jobSlots.find(isSlashWildJobCard)!;
    const args = [project.id, wild.id, Object.keys(project.requirements)[0]];
    const play = async (playerID: '0' | '1', type: string, moveArgs: unknown[] = []) => {
      const { _stateID } = (await running.server.db.fetch(matchID, { state: true })).state!;
      clients[Number(playerID)].socket.emit('update', {
        type: 'MAKE_MOVE', payload: { type, args: moveArgs, playerID, credentials: creds[Number(playerID)] },
      }, _stateID, matchID, playerID);
      return _stateID + 1;
    };
    const stored = await play('0', 'createProject', args);
    await waitFor(() => sql.rows.get(matchID)?.state_id === stored);
    expect(JSON.stringify(sql.rows.get(matchID)!.log)).toContain(wild.id);
    return { ...match, initial, clients, args, wild, play };
  }

  /** The history holds the wild move, and only the seat that played it sees the card. */
  function checkWildHistory(frame: Frame, viewer: string | null, args: unknown[], wildID: string) {
    expect(frame.type).toBe('sync');
    const entry = frameLog(frame).find((e) => e.action.payload.type === 'createProject');
    expect(entry).toBeDefined();
    expect(entry!.action.payload.args).toEqual(viewer === '0' ? args : null);
    if (viewer !== '0') expect(JSON.stringify(frameLog(frame))).not.toContain(wildID);
  }

  it('hides a 斜槓青年 in the history restored after a restart (LOG-A1, SYNC-A3)', async () => {
    const { running, matchID, sql, creds, args, wild } = await playWild();
    sockets.splice(0).forEach((s) => s.close());
    await running.stop(1_000);

    const second = await boot(sql);
    const { state, initialState } = await second.running.server.db.fetch(matchID, { state: true, initialState: true });
    const clients = [
      listen(second.url, matchID, '0', creds[0]), listen(second.url, matchID, '1', creds[1]), listen(second.url, matchID, null),
    ];
    await waitFor(() => clients.every((c) => c.frames[0]?.type === 'sync'));
    for (const client of clients) {
      checkWildHistory(client.frames[0], client.playerID, args, wild.id);
      checkFrame(client.frames[0], client.playerID, state as State<GameState>, initialState as State<GameState>);
    }
  });

  // An immediate resync answers only the mover, so both seats take that role.
  it.each([
    ['immediate', '0'], ['immediate', '1'], ['late', '1'],
  ] as const)('filters the history of the %s stale-write resync caused by seat %s (SYNC-A3)', async (timing, mover) => {
    const { matchID, sql, initial, clients, args, wild, play } = await playWild();
    if (mover === '1') {
      const stored = await play('0', 'endActionTurn');
      await waitFor(() => sql.rows.get(matchID)?.state_id === stored);
    }
    await waitFor(() => clients.every((c) => c.frames.filter((f) => f.type === 'update').length === (mover === '1' ? 2 : 1)));
    const seen = clients.map((c) => c.frames.length);
    const row = sql.rows.get(matchID)!;
    row.state_id = 50;
    Object.assign(row.state as object, { _stateID: 50 });
    let release!: () => void;
    if (timing === 'late') sql.writeGate = new Promise((resolve) => { release = resolve; });
    await play(mover, 'endActionTurn');
    if (timing === 'late') {
      try {
        await waitFor(() => clients.every((c, i) => c.frames[seen[i]]?.type === 'update'));
      } finally {
        release();
      }
    }
    const recipients = timing === 'late' ? clients : [clients[Number(mover)]];
    await waitFor(() => recipients.every((c) => c.frames.slice(1).some((f) => f.type === 'sync')));
    for (const client of recipients) {
      const frame = client.frames.at(-1)!;
      expect(frame).toMatchObject({ type: 'sync', args: [matchID, { state: { _stateID: 50 } }] });
      checkWildHistory(frame, client.playerID, args, wild.id);
      checkFrame(frame, client.playerID, row.state as State<GameState>, initial);
    }
  });
});
