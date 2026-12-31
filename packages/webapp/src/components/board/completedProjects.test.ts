import { EventEmitter } from 'node:events';
import type { Game } from 'boardgame.io';
import { Client } from 'boardgame.io/client';
import { INVALID_MOVE } from 'boardgame.io/core';
import { InitializeGame } from 'boardgame.io/internal';
import { SocketIO } from 'boardgame.io/multiplayer';
import type { ProjectSlotState } from '@/game';
import { observeSnapshot, PublicSnapshot } from './completedProjects';
import { createCompletedProjectsClient } from './completedProjectsClient';

const card = (id: string) => ({ id, name: `P${id}`, difficulty: 1, description: '', requirements: { 工程師: 1 } });
const slot = (id: string, cardId: string | null, owner = '0'): ProjectSlotState =>
  ({ id, card: cardId ? card(cardId) : undefined, owner, ownerToken: 0, contributions: [], lastContributor: '' });
const snap = (turn: number, board: ProjectSlotState[], over: Partial<PublicSnapshot> = {}): PublicSnapshot =>
  ({ matchID: 'm', revision: turn * 2, turn, gameover: false, board, ...over });
const ids = (s: ReturnType<typeof observeSnapshot>) => s?.entries.map((e) => e.card.id);

it('mount is a baseline, never a completion', () => {
  const s = observeSnapshot(null, snap(3, [slot('a', 'c1')]));
  expect(s?.entries).toEqual([]);
});

it('records an unfinished→absent card at turn advance (final-AP contribution, no fulfilled render)', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1', '1')]));
  const s1 = observeSnapshot(s0, snap(2, [slot('a', null)]));
  expect(ids(s1)).toEqual(['c1']);
  expect(s1?.entries[0].owner).toBe('1');
  expect(s1?.entries[0].card).toEqual(card('c1'));
});

it('records a card seen fulfilled before the boundary too', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  const mid = observeSnapshot(s0, snap(1, [{ ...slot('a', 'c1'), contributions: [{ jobName: '工程師', value: 1, worker: '0' }] }], { revision: 3 }));
  expect(ids(observeSnapshot(mid, snap(2, [])))).toEqual(['c1']);
});

it('records several completions from one update, each once, in board order', () => {
  const s0 = observeSnapshot(null, snap(4, [slot('a', 'c1'), slot('b', 'c2', '1'), slot('c', 'c3')]));
  const s1 = observeSnapshot(s0, snap(5, [slot('a', null), slot('b', null), slot('c', 'c3')]));
  expect(ids(s1)).toEqual(['c1', 'c2']);
});

it('ignores removals outside the turn boundary and keeps the new baseline', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  const s1 = observeSnapshot(s0, snap(1, [], { revision: 3 }));
  expect(s1?.entries).toEqual([]);
  expect(ids(observeSnapshot(s1, snap(2, [])))).toEqual([]);
});

it('a changed board with an unchanged turn never records, even if the player changed', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  expect(observeSnapshot(s0, snap(1, [slot('a', null)], { revision: 3 }))?.entries).toEqual([]);
});

it('dedupes repeated and ignores stale updates', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  const board2 = [slot('a', null)];
  const s1 = observeSnapshot(s0, snap(2, board2));
  expect(observeSnapshot(s1, snap(2, board2))).toBe(s1);
  expect(observeSnapshot(s1, snap(2, [...board2]))?.entries).toHaveLength(1);
  const stale = observeSnapshot(s1, snap(1, [slot('a', 'c1')]));
  expect(stale).toBe(s1);
  expect(ids(observeSnapshot(stale, snap(3, [])))).toEqual(['c1']);
});

it('reused slot ids do not collide: a new card in the same slot completes separately', () => {
  let s = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  s = observeSnapshot(s, snap(2, [slot('a', 'c2')]));
  s = observeSnapshot(s, snap(3, [slot('a', null)]));
  expect(ids(s)).toEqual(['c1', 'c2']);
  expect(new Set(s?.entries.map((e) => e.key)).size).toBe(2);
});

it('ignores a stale same-turn revision that would replace the live baseline', () => {
  const current = observeSnapshot(null, snap(4, [slot('a', 'current')], { revision: 10 }));
  const stale = observeSnapshot(current, snap(4, [slot('a', 'stale')], { revision: 9 }));
  expect(stale).toBe(current);
  expect(ids(observeSnapshot(stale, snap(5, [], { revision: 11 })))).toEqual(['current']);
});

it('a new match resets the archive', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  const s1 = observeSnapshot(s0, snap(2, []));
  const other = observeSnapshot(s1, snap(3, [slot('a', 'c9')], { matchID: 'n' }));
  expect(other?.entries).toEqual([]);
  expect(other?.matchID).toBe('n');
});

it('counts round/phase rollover (turn keeps counting) and terminal settlement', () => {
  const s0 = observeSnapshot(null, snap(8, [slot('a', 'c1'), slot('b', 'c2')]));
  const s1 = observeSnapshot(s0, snap(9, [slot('a', null), slot('b', 'c2')]));
  expect(ids(s1)).toEqual(['c1']);
  const end = observeSnapshot(s1, snap(9, [slot('a', null), slot('b', null)], { gameover: true, revision: 19 }));
  expect(ids(end)).toEqual(['c1', 'c2']);
  expect(end?.entries[1].transition).toBe('9->9:end');
});

describe('accepted snapshots from the SocketIO client', () => {
  type FixtureState = { table: { projectBoard: ProjectSlotState[]; scoreBoard: Record<string, number> } };
  const fixture: Game<FixtureState> = {
    setup: () => ({ table: { projectBoard: ['A', 'B', 'C'].map((id) => slot(id, id)), scoreBoard: { 0: 0, 1: 0 } } }),
    moves: {
      clearBoard: ({ G }) => { G.table.projectBoard = []; },
      score: ({ G }) => { G.table.scoreBoard[0] += 2; },
      reject: () => INVALID_MOVE,
    },
  };
  const initialState = InitializeGame({ game: fixture, numPlayers: 2 });
  let received: EventEmitter;
  let sent: jest.Mock;
  let client: ReturnType<typeof Client<FixtureState>>;
  let archive: ReturnType<typeof createCompletedProjectsClient>;

  function publicState(revision: number, turn: number, cards: string[], score = 0) {
    return {
      ...initialState,
      _stateID: revision,
      ctx: { ...initialState.ctx, turn },
      G: { table: { projectBoard: cards.map((id) => slot(id, id)), scoreBoard: { 0: score, 1: 0 } } },
    };
  }
  const sync = (revision: number, turn: number, cards: string[], score?: number) => {
    received.emit('sync', 'm', { state: publicState(revision, turn, cards, score), initialState });
  };
  const update = (revision: number, turn: number, cards: string[], score?: number) => {
    received.emit('update', 'm', publicState(revision, turn, cards, score), []);
  };
  const archived = () => archive.entriesFor('m').map((entry) => entry.card.id);

  beforeEach(() => {
    received = new EventEmitter();
    sent = jest.fn();
    const socket = {
      on: received.on.bind(received),
      emit: sent,
      close: () => received.emit('disconnect'),
    };
    archive = createCompletedProjectsClient((options) => SocketIO()({ ...options, socket }));
    client = Client({ ...archive, game: fixture, matchID: 'm', playerID: '0', debug: false });
    client.start();
    received.emit('connect');
    sync(0, 1, ['A', 'B', 'C']);
    update(1, 2, ['B', 'C']);
    expect(archived()).toEqual(['A']);
  });

  afterEach(() => client.stop());

  it('keeps A during disconnect and ignores the outage completion B in the reconnect sync', () => {
    received.emit('disconnect');
    expect(client.getState()?.isConnected).toBe(false);
    expect(archived()).toEqual(['A']);
    received.emit('connect');
    expect(client.getState()?.isConnected).toBe(true);
    expect(client.getState()?._stateID).toBe(1);
    expect(sent).toHaveBeenLastCalledWith('sync', 'm', '0', undefined, 2);
    expect(archived()).toEqual(['A']);
    sync(2, 3, ['C']);
    expect(archived()).toEqual(['A']);
    update(3, 4, []);
    expect(archived()).toEqual(['A', 'C']);
  });

  it('takes a fresh baseline from a resync while already connected', () => {
    expect(client.getState()?.isConnected).toBe(true);
    client.updateCredentials('new-credentials');
    expect(sent).toHaveBeenLastCalledWith('sync', 'm', '0', 'new-credentials', 2);
    update(2, 3, ['C']);
    expect(archived()).toEqual(['A']);
    sync(2, 3, ['C']);
    expect(archived()).toEqual(['A']);
    // The next accepted patch completes C from that baseline.
    received.emit('patch', 'm', 2, 3, [
      { op: 'replace', path: '/_stateID', value: 3 },
      { op: 'replace', path: '/ctx/turn', value: 4 },
      { op: 'replace', path: '/G/table/projectBoard', value: [] },
    ], []);
    expect(archived()).toEqual(['A', 'C']);
  });

  it('clears the session on reset and uses the next authoritative snapshot as baseline', () => {
    client.reset();
    expect(archived()).toEqual([]);
    update(2, 3, ['C']);
    expect(archived()).toEqual([]);
    update(3, 4, []);
    expect(archived()).toEqual(['C']);
  });

  it('ignores optimistic removals and accepts the server update at the optimistic revision', () => {
    client.moves.clearBoard();
    expect(client.getState()?.G.table.projectBoard).toEqual([]);
    expect(client.getState()?._stateID).toBe(2);
    expect(archived()).toEqual(['A']);
    update(2, 3, ['C']);
    expect(archived()).toEqual(['A', 'B']);
  });

  it('keeps the last accepted baseline when a move is rejected', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      client.moves.reject();
      expect(client.getState()?._stateID).toBe(1);
      expect(archived()).toEqual(['A']);
      update(2, 3, ['C']);
      expect(archived()).toEqual(['A', 'B']);
    } finally {
      error.mockRestore();
    }
  });

  describe('score feed (#520)', () => {
    const gains = () => archive.scoreFeedFor('m').updates;

    it('keeps every accepted update, including two before one render', () => {
      update(2, 2, ['B', 'C'], 1);
      update(3, 2, ['B', 'C'], 3);
      expect(gains()).toEqual([{ 0: 1 }, { 0: 2 }]);
    });

    it('takes points earned during a disconnect as a silent baseline', () => {
      const { epoch } = archive.scoreFeedFor('m');
      received.emit('disconnect');
      received.emit('connect');
      // Online again, but the client still holds the old score until the sync arrives.
      expect(client.getState()?.isConnected).toBe(true);
      expect(gains()).toEqual([]);
      sync(4, 3, ['C'], 5);
      expect(gains()).toEqual([]);
      expect(archive.scoreFeedFor('m').epoch).not.toBe(epoch);
      update(5, 3, ['C'], 6);
      expect(gains()).toEqual([{ 0: 1 }]);
    });

    it('ignores decreases and uses the lower total as the next baseline', () => {
      update(2, 2, ['B', 'C'], 5);
      update(3, 2, ['B', 'C'], 3);
      update(4, 2, ['B', 'C'], 4);
      expect(gains()).toEqual([{ 0: 5 }, { 0: 1 }]);
    });

    it('counts an optimistic gain only when the server accepts it', () => {
      client.moves.score();
      expect(client.getState()?.G.table.scoreBoard[0]).toBe(2);
      expect(gains()).toEqual([]);
      update(2, 2, ['B', 'C'], 2);
      expect(gains()).toEqual([{ 0: 2 }]);
    });

    it('is empty for another match', () => {
      update(2, 2, ['B', 'C'], 1);
      expect(archive.scoreFeedFor('n').updates).toEqual([]);
    });
  });
});
