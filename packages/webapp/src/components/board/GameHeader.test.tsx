/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import GameHeader from './GameHeader';
import type { GameContext } from '@/components/GameContextHelpers';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const ctx = { G: { table: { round: 2, eventSlot: null } }, matchID: 'm1' } as unknown as GameContext;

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
