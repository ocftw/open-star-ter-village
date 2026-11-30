/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { GameContext } from '@/components/GameContextHelpers';
import CompletedProjects from './CompletedProjects';

const card = (id: string) => ({ id, name: `專案${id}`, type: 't', difficulty: 2, description: '', requirements: { 工程師: 2 } });
const slot = (id: string, cardId?: string, owner = '1') =>
  ({ id, card: cardId ? card(cardId) : undefined, owner, ownerToken: 0, contributions: [], lastContributor: '' });

type Opts = { turn: number; board: ReturnType<typeof slot>[]; playerID?: string | null; isConnected?: boolean; matchID?: string };
const ctxOf = ({ turn, board, playerID = '0', isConnected = true, matchID = 'm' }: Opts) => ({
  G: { table: { projectBoard: board }, players: { 0: { hand: [card('SECRET')] } } },
  ctx: { turn }, matchID, playerID, isConnected, matchData: [{ id: 0, name: 'Ann' }, { id: 1, name: 'Bo' }],
}) as unknown as GameContext;

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});

const open = () => fireEvent.click(screen.getByTestId('completed-projects-button'));

it('labels the entry and shows only title and close when empty', () => {
  render(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a', 'c1')] })} />);
  expect(screen.getByRole('button', { name: '完成專案 / Project completed' })).toBeTruthy();
  open();
  const dialog = screen.getByTestId('completed-projects-dialog');
  expect(within(dialog).getByRole('heading', { name: '完成專案' })).toBeTruthy();
  expect(within(dialog).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByTestId('completed-projects-list')).toBeNull();
});

it('lists settled public cards with owner once, never a hand card (observer too)', () => {
  const view = render(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a', 'c1'), slot('b', 'c2', '0')], playerID: null })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 2, board: [slot('a'), slot('b')], playerID: null })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 2, board: [slot('a'), slot('b')], playerID: null })} />);
  open();
  const items = screen.getAllByTestId('completed-project');
  expect(items.map((i) => i.getAttribute('data-card-id'))).toEqual(['c1', 'c2']);
  expect(items[0].textContent).toContain('Bo');
  expect(document.body.textContent).not.toContain('SECRET');
});

it('does not record on removal within the same turn, nor after reconnect', () => {
  const view = render(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a', 'c1')] })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a')] })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a', 'c3')], isConnected: false })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 2, board: [slot('a')] })} />);
  open();
  expect(screen.queryAllByTestId('completed-project')).toHaveLength(0);
});

it('clears on match change', () => {
  const view = render(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a', 'c1')] })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 2, board: [slot('a')] })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 3, board: [slot('a', 'c9')], matchID: 'n' })} />);
  open();
  expect(screen.queryAllByTestId('completed-project')).toHaveLength(0);
});

it('renders many entries in one scrollable list and closes with the close button', () => {
  const before = Array.from({ length: 12 }, (_, i) => slot(`s${i}`, `c${i}`));
  const view = render(<CompletedProjects gameContext={ctxOf({ turn: 1, board: before })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 2, board: before.map((s) => slot(s.id)) })} />);
  open();
  expect(screen.getAllByTestId('completed-project')).toHaveLength(12);
  expect(screen.getAllByTestId('completed-projects-list')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  expect(screen.queryByTestId('completed-projects-dialog')).toBeNull();
});

it('updates immediately under prefers-reduced-motion (no motion is used at all)', () => {
  window.matchMedia = jest.fn(() => ({ matches: true })) as unknown as typeof window.matchMedia;
  const view = render(<CompletedProjects gameContext={ctxOf({ turn: 1, board: [slot('a', 'c1')] })} />);
  view.rerender(<CompletedProjects gameContext={ctxOf({ turn: 2, board: [slot('a')] })} />);
  open();
  expect(screen.getAllByTestId('completed-project')).toHaveLength(1);
});
