/** The job market stays full after the job deck runs out: discards are recycled. */
import GameStore, { GameState } from '@/game/store/store';
import { JobCard } from '@/game/card';
import { PlayersMutator } from '@/game/store/slice/players';
import { RuleSelector } from '@/game/store/slice/rule';
import { eventCardHandlers } from '@/game/core/handler/eventCardHandlers';
import { removeAndRefillJobs } from '@/game/core/stage/action/move/removeAndRefillJobs';

const random = { Shuffle: <T,>(cards: T[]) => [...cards] };
const cards = (n: number, prefix: string): JobCard[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, name: '工程師' }));

/** A full market with one card left to draw and ten discards. */
const makeG = (): GameState => {
  const G = GameStore.initialState();
  PlayersMutator.initialize(G.players, ['0']);
  PlayersMutator.resetActionTokens(G.players, '0', 4);
  G.table.jobSlots = cards(RuleSelector.getTableMaxJobSlots(G.rules), 'market');
  G.decks.jobs = { drawPile: cards(1, 'draw'), discardPile: cards(10, 'discard') };
  return G;
};

const jobCardIds = (G: GameState): string[] =>
  [...G.table.jobSlots, ...G.decks.jobs.drawPile, ...G.decks.jobs.discardPile].map((card) => card.id);

const expectNoCardLostOrDuplicated = (G: GameState) =>
  expect(jobCardIds(G).sort()).toEqual(jobCardIds(makeG()).sort());

it('人力探索 refills the whole market from recycled discards', () => {
  const G = makeG();
  const marketIds = G.table.jobSlots.map((card) => card.id);
  removeAndRefillJobs({ G, playerID: '0', random } as never, marketIds);
  expect(G.table.jobSlots).toHaveLength(marketIds.length);
  expectNoCardLostOrDuplicated(G);
});

it('人力釋出 refills the whole market from recycled discards', () => {
  const G = makeG();
  const marketSize = G.table.jobSlots.length;
  eventCardHandlers.discard_and_refill_all_worker_slots.start({ G, random } as never);
  expect(G.table.jobSlots).toHaveLength(marketSize);
  expectNoCardLostOrDuplicated(G);
});

it('四大自由 always adds two cards, so its two-card discard can be completed', () => {
  const G = makeG();
  const marketSize = G.table.jobSlots.length;
  eventCardHandlers.add_two_worker_slots.start({ G, random } as never);
  expect(G.table.jobSlots).toHaveLength(marketSize + 2);
  expect(G.table.fourFreedomsPendingDiscards).toHaveLength(2);
  expectNoCardLostOrDuplicated(G);
});
