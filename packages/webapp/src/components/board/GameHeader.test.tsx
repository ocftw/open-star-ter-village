/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import GameHeader from './GameHeader';
import GameStore from '@/game/store/store';
import { RuleMutator } from '@/game/store/slice/rule';
import type { GameContext } from '@/components/GameContextHelpers';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const ctx = { G: { table: { round: 2, eventSlot: null } }, matchID: 'm1' } as unknown as GameContext;

describe('GameHeader round progress (#553)', () => {
  const withRules = (round: number) => {
    const G = GameStore.initialState();
    RuleMutator.setNumNonEndGameEventCards(G.rules, 3);
    G.table.round = round;
    return { G, matchID: 'm1' } as unknown as GameContext;
  };

  it('compact header shows the non-interactive chip and desktop keeps no round pill', () => {
    const compact = render(<GameHeader gameContext={withRules(2)} compact />);
    const chip = compact.getByTestId('round-progress');
    expect(chip.getAttribute('aria-label')).toBe('第 2 輪，共 6 輪 · Round 2 of 6');
    expect(chip.querySelector('button, a')).toBeNull();
    compact.unmount();
    const desktop = render(<GameHeader gameContext={withRules(2)} />);
    expect(desktop.queryByTestId('header-round')).toBeNull();
    expect(desktop.queryByTestId('round-progress')).toBeNull();
  });

  it('compact header has no chip before round 1', () => {
    const { queryByTestId } = render(<GameHeader gameContext={withRules(0)} compact />);
    expect(queryByTestId('round-progress')).toBeNull();
  });
});

describe('GameHeader rules entry (#519)', () => {
  it('desktop 規則 invokes onOpenRules without dispatching anything', () => {
    const onOpenRules = jest.fn();
    const { getByTestId } = render(<GameHeader gameContext={ctx} onOpenRules={onOpenRules} />);
    fireEvent.click(getByTestId('header-rules'));
    expect(onOpenRules).toHaveBeenCalledTimes(1);
  });

  it('desktop without a callback keeps the /rules link', () => {
    const { getByRole } = render(<GameHeader gameContext={ctx} />);
    expect(getByRole('link', { name: /規則/ }).getAttribute('href')).toBe('/rules');
  });

  it('compact header has no rules control', () => {
    const { queryByText } = render(<GameHeader gameContext={ctx} compact />);
    expect(queryByText(/RULES/)).toBeNull();
  });
});
