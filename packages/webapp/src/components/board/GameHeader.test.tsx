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

describe('GameHeader member entry (#547)', () => {
  const signOut = jest.fn(async () => {});
  const renderWith = (value: React.ComponentProps<typeof GameMemberProvider>['value'], compact: boolean) =>
    render(<GameMemberProvider value={value}><GameHeader gameContext={ctx} compact={compact} /></GameMemberProvider>);

  it.each([false, true])('signed out shows a sign-in link back to the room (compact=%s)', (compact) => {
    const { getByTestId } = renderWith({ available: true, signInHref: '/sign-in?callbackUrl=%2Fgame%2Fm1' }, compact);
    expect(getByTestId('header-member').getAttribute('href')).toBe('/sign-in?callbackUrl=%2Fgame%2Fm1');
    expect(getByTestId('header-member').textContent).toBe(compact ? '登入' : '登入 · Sign in');
  });

  it.each([false, true])('signed in shows the nickname menu; 帳號 opens a new tab (compact=%s)', (compact) => {
    const { getByTestId, getByRole, getByText } = renderWith({ available: true, nickname: 'Dana', signOut }, compact);
    expect(getByTestId('header-member').textContent).toContain('Dana');
    expect(getByRole('link', { name: /帳號/ }).getAttribute('target')).toBe('_blank');
    expect(getByRole('link', { name: /帳號/ }).getAttribute('href')).toBe('/account');
    expect(getByText('登出 · Sign out')).toBeTruthy();
  });

  it.each([
    [false, 'unavailable', '會員功能暫停使用 · Member features are temporarily unavailable'],
    [true, 'unavailable', '會員暫停'],
    [false, 'coming-soon', '會員登入尚未開放 · Member sign-in is coming soon'],
    [true, 'coming-soon', '會員即將開放'],
  ] as const)('unavailable member features show the notice (compact=%s, %s)', (compact, notice, text) => {
    const { getByText, getByTestId, queryByRole } = renderWith({ available: false, notice }, compact);
    expect(getByText(text)).toBeTruthy();
    expect(getByTestId('header-member').tagName).toBe('SMALL');
    expect(queryByRole('link', { name: /登入|Sign in|帳號/ })).toBeNull();
  });
});
