import type { ProjectSlotState } from '@/game';
import { baseline, observeSnapshot, PublicSnapshot } from './completedProjects';

const card = (id: string) => ({ id, name: `P${id}`, type: 't', difficulty: 1, description: '', requirements: { 工程師: 1 } });
const slot = (id: string, cardId: string | null, owner = '0'): ProjectSlotState =>
  ({ id, card: cardId ? card(cardId) : undefined, owner, ownerToken: 0, contributions: [], lastContributor: '' });
const snap = (turn: number, board: ProjectSlotState[], over: Partial<PublicSnapshot> = {}): PublicSnapshot =>
  ({ matchID: 'm', turn, gameover: false, board, connected: true, ...over });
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
  const mid = observeSnapshot(s0, snap(1, [{ ...slot('a', 'c1'), contributions: [{ jobName: '工程師', value: 1, worker: '0' }] }]));
  expect(ids(observeSnapshot(mid, snap(2, [])))).toEqual(['c1']);
});

it('records several completions from one update, each once, in board order', () => {
  const s0 = observeSnapshot(null, snap(4, [slot('a', 'c1'), slot('b', 'c2', '1'), slot('c', 'c3')]));
  const s1 = observeSnapshot(s0, snap(5, [slot('a', null), slot('b', null), slot('c', 'c3')]));
  expect(ids(s1)).toEqual(['c1', 'c2']);
});

it('ignores removals outside the turn boundary and keeps the new baseline', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  const s1 = observeSnapshot(s0, snap(1, []));
  expect(s1?.entries).toEqual([]);
  expect(ids(observeSnapshot(s1, snap(2, [])))).toEqual([]);
});

it('a changed board with an unchanged turn never records, even if the player changed', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  expect(observeSnapshot(s0, snap(1, [slot('a', null)]))?.entries).toEqual([]);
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

it('disconnect then reconnect re-baselines instead of settling', () => {
  const s0 = observeSnapshot(null, snap(1, [slot('a', 'c1')]));
  const down = observeSnapshot(s0, snap(1, [slot('a', 'c1')], { connected: false }));
  expect(down).toBeNull();
  expect(observeSnapshot(down, snap(5, []))?.entries).toEqual([]);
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
  const end = observeSnapshot(s1, snap(9, [slot('a', null), slot('b', null)], { gameover: true }));
  expect(ids(end)).toEqual(['c1', 'c2']);
  expect(end?.entries[1].transition).toBe('9->9:end');
});

it('baseline helper starts empty', () => {
  expect(baseline(snap(1, [])).entries).toEqual([]);
});
