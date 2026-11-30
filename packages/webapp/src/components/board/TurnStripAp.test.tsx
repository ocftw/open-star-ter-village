/** @jest-environment jsdom */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { GameContext } from '@/components/GameContextHelpers';
import { RuleSelector } from '@/game/store/slice/rule';
import TurnStrip from './TurnStrip';

// Unit fixture (labelled): partial G with distinct balances for viewer '0' and active player '1'.
function context(tokens: Record<string, number>, currentPlayer: string, playerID: string | null): GameContext {
  const players = Object.fromEntries(Object.entries(tokens).map(([id, actions]) => [id, { token: { actions, workers: 0 } }]));
  return {
    G: { playOrder: ['0', '1'], players, rules: {}, table: { eventSlot: null } },
    ctx: { playOrderPos: Number(currentPlayer), currentPlayer, turn: 1 },
    playerID,
    matchData: [{ id: 0, name: 'Alice' }, { id: 1, name: 'Bob' }],
  } as unknown as GameContext;
}

const strip = (gc: GameContext) => (
  <main data-game-board><TurnStrip gameContext={gc} projectsRef={{ current: null }} horizontal /></main>
);
const dots = () => Array.from(document.querySelectorAll('.turn-ap__dot'));
const filled = () => dots().filter((dot) => dot.getAttribute('data-remaining') === 'true').length;
const apLabel = (root?: HTMLElement) => (root ?? screen.getByTestId('turn-ap')).querySelector('[role="img"]')?.getAttribute('aria-label');

beforeEach(() => {
  jest.spyOn(RuleSelector, 'getPlayerMaxActionTokens').mockReturnValue(4);
  window.matchMedia = jest.fn(() => ({ matches: false })) as unknown as typeof window.matchMedia;
});
afterEach(() => jest.restoreAllMocks());

it.each([
  ['active viewer', '1'],
  ['seated waiting viewer', '0'],
  ['observer', null],
])('shows the current player balance for the %s, never the viewer balance', (_label, viewer) => {
  render(strip(context({ '0': 2, '1': 4 }, '1', viewer)));
  const meter = screen.getByTestId('turn-ap');
  expect(meter.getAttribute('data-ap-player')).toBe('1');
  expect(apLabel(meter)).toBe('Bob 剩餘 4 AP');
  expect(dots()).toHaveLength(4);
  expect(filled()).toBe(4);
});

it('tracks 4→3→0→reset, with an empty meter at 0 and four dots after reset', () => {
  const { rerender } = render(strip(context({ '0': 1, '1': 4 }, '1', '0')));
  expect(filled()).toBe(4);
  rerender(strip(context({ '0': 1, '1': 3 }, '1', '0')));
  expect(filled()).toBe(3);
  expect(dots()).toHaveLength(4);
  rerender(strip(context({ '0': 1, '1': 0 }, '1', '0')));
  expect(filled()).toBe(0);
  expect(apLabel()).toBe('Bob 剩餘 0 AP');
  rerender(strip(context({ '0': 4, '1': 4 }, '1', '0')));
  expect(filled()).toBe(4);
});

it('青年補助 5 shows five filled dots and 5→4 returns to four, announced once', () => {
  const { rerender } = render(strip(context({ '0': 2, '1': 5 }, '1', null)));
  expect(dots()).toHaveLength(5);
  expect(filled()).toBe(5);
  expect(apLabel()).toBe('Bob 剩餘 5 AP');
  expect(screen.getByTestId('turn-ap-status').textContent).toBe('');
  rerender(strip(context({ '0': 2, '1': 4 }, '1', null)));
  expect(dots()).toHaveLength(4);
  expect(filled()).toBe(4);
  expect(screen.getByTestId('turn-ap-status').textContent).toBe('Bob 剩餘 4 AP');
});

it('turn handoff switches to the new active player balance and announces it', () => {
  const { rerender } = render(strip(context({ '0': 3, '1': 1 }, '1', '0')));
  expect(apLabel()).toBe('Bob 剩餘 1 AP');
  act(() => {
    rerender(strip(context({ '0': 3, '1': 1 }, '0', '0')));
  });
  const meter = screen.getByTestId('turn-ap');
  expect(meter.getAttribute('data-ap-player')).toBe('0');
  expect(apLabel(meter)).toBe('Alice 剩餘 3 AP');
  expect(filled()).toBe(3);
  expect(screen.getByTestId('turn-ap-status').textContent).toBe('Alice 剩餘 3 AP');
  expect(screen.getByTestId('turn-ap-status').parentElement).toBe(meter);
  expect(meter.querySelector('[role="img"]')?.contains(screen.getByTestId('turn-ap-status'))).toBe(false);
});

it('renders no fabricated zero when the active balance is not in the view', () => {
  render(strip(context({ '0': 2 }, '1', null)));
  expect(screen.queryByTestId('turn-ap')).toBeNull();
});

it('puts AP before EVENT on the right and chips on the left', () => {
  const gc = context({ '0': 2, '1': 4 }, '1', '0');
  (gc.G.table as { eventSlot: unknown }).eventSlot = { id: 'e', name: 'E', description: '', type: 'x' };
  render(strip(gc));
  const kids = Array.from(screen.getByTestId('turn-strip').children).map((e) => e.getAttribute('data-testid') ?? e.className);
  expect(kids).toEqual(['turn-queue', 'turn-strip__trailing']);
  const trailing = Array.from(screen.getByTestId('turn-strip').lastElementChild!.children).map((e) => e.getAttribute('data-testid'));
  expect(trailing).toEqual(['turn-ap', 'event-button']);
  expect(document.querySelector('[data-testid="completed-projects-button"]')).toBeNull();
});
