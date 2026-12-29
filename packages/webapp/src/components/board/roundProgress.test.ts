import GameStore from '@/game/store/store';
import { RuleMutator } from '@/game/store/slice/rule';
import { getRoundProgress, roundProgressLabel } from './roundProgress';

const rulesFor = (numPlayers: number) => {
  const { rules } = GameStore.initialState();
  RuleMutator.setNumNonEndGameEventCards(rules, numPlayers);
  return rules;
};

describe('getRoundProgress', () => {
  it.each([[2, 7], [3, 6], [4, 5]])('%i players have %i total rounds', (players, total) => {
    expect(getRoundProgress(1, rulesFor(players))).toEqual({ current: 1, total });
  });

  it('shows T / T in the last round', () => {
    expect(getRoundProgress(7, rulesFor(2))).toEqual({ current: 7, total: 7 });
  });

  it('shows nothing before round 1 or without rules', () => {
    expect(getRoundProgress(0, rulesFor(2))).toBeNull();
    expect(getRoundProgress(2, undefined)).toBeNull();
  });

  it('names the progress in Chinese and English', () => {
    expect(roundProgressLabel({ current: 2, total: 6 })).toBe('第 2 輪，共 6 輪 · Round 2 of 6');
  });
});
