/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import GameHeader from './GameHeader';
import GameStore from '@/game/store/store';
import { RuleMutator } from '@/game/store/slice/rule';
import { GameMemberProvider } from '@/components/members/GameMemberContext';
import type { GameContext } from '@/components/GameContextHelpers';

const ctx = { G: { table: { round: 2, eventSlot: null } }, matchID: 'm1' } as unknown as GameContext;

describe('GameHeader round progress (#553)', () => {
  const withRules = (round: number) => {
    const G = GameStore.initialState();
    RuleMutator.setNumNonEndGameEventCards(G.rules, 3);
    G.table.round = round;
    return { G, matchID: 'm1' } as unknown as GameContext;
  };

  it('compact header shows the non-interactive chip and desktop keeps no round pill', () => {
    const compact = render(<GameHeader gameContext={withRules(2)} compact onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    const chip = compact.getByTestId('round-progress');
    expect(chip.getAttribute('aria-label')).toBe('第 2 輪，共 6 輪 · Round 2 of 6');
    expect(chip.querySelector('button, a')).toBeNull();
    compact.unmount();
    const desktop = render(<GameHeader gameContext={withRules(2)} onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(desktop.queryByTestId('header-round')).toBeNull();
    expect(desktop.queryByTestId('round-progress')).toBeNull();
  });

  it('compact header has no chip before round 1', () => {
    const { queryByTestId } = render(<GameHeader gameContext={withRules(0)} compact onOpenRules={jest.fn()} onLeave={jest.fn()} />);
    expect(queryByTestId('round-progress')).toBeNull();
  });
});

describe('GameHeader controls (#547)', () => {
  const signedIn = { available: true, nickname: 'Dana', sessionUnavailable: false };

  it.each([false, true])('rules and leave are the only controls, also for a signed-in member (compact=%s)', (compact) => {
    const { getByTestId } = render(
      <GameMemberProvider value={signedIn}><GameHeader gameContext={ctx} compact={compact} onOpenRules={jest.fn()} onLeave={jest.fn()} /></GameMemberProvider>,
    );
    const header = getByTestId('app-header');
    expect(Array.from(header.querySelectorAll('a, button, summary, input, [tabindex]'))).toEqual([getByTestId('header-rules'), getByTestId('header-leave')]);
    expect(header.textContent).toContain('開源星手村');
    expect(header.textContent).not.toMatch(/Dana|登入/);
  });

  it.each([false, true])('each control calls only its own callback (compact=%s)', (compact) => {
    const onOpenRules = jest.fn();
    const onLeave = jest.fn();
    const { getByRole } = render(<GameHeader gameContext={ctx} compact={compact} onOpenRules={onOpenRules} onLeave={onLeave} />);
    fireEvent.click(getByRole('button', { name: '規則 RULES' }));
    expect(onOpenRules).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
    fireEvent.click(getByRole('button', { name: '離開 LEAVE' }));
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(onOpenRules).toHaveBeenCalledTimes(1);
  });
});
