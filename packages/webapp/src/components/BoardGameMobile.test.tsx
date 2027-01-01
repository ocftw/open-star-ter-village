/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Boardgame from './BoardGame';
import StoreProvider from '@/app/StoreProvider';
import game from '@/game';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/dev',
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/app/lobby/actions', () => ({
  ...jest.requireActual('@/app/lobby/actions'),
  getMatch: jest.fn(),
}));

beforeEach(() => {
  global.ResizeObserver = jest.fn(() => ({ observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn() }));
  const mql = Object.assign(new EventTarget(), {
    matches: true, media: '(max-width: 899px)', onchange: null, addListener() {}, removeListener() {},
  }) as MediaQueryList;
  window.matchMedia = jest.fn(() => mql);
});

// Fixed seed keeps the first event stable; the round-start overlay is dismissed when present.
const seeded = { ...game, seed: 'e2e-2' };
async function mount(playerID: string | undefined) {
  render(
    <StoreProvider>
      <Boardgame isLocal matchID={`m522-${playerID ?? 'obs'}`} playerID={playerID} numPlayers={3} gameConfig={seeded} />
    </StoreProvider>,
  );
  await screen.findByTestId('mobile-dock');
  const close = screen.queryByRole('button', { name: '知道了' });
  if (close) fireEvent.click(close);
}

it('composes the mobile page in order with a dock and no desktop-only or removed sections', async () => {
  await mount('0');
  const scroll = screen.getByTestId('mobile-scroll');
  const order = ['projects-yours', 'projects-others', 'job-market', 'hand-panel']
    .map((id) => within(scroll).getByTestId(id));
  order.slice(1).forEach((el, i) => {
    expect(order[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  // header → strip → scroll → dock
  const board = document.querySelector('[data-game-board]')!;
  expect(Array.from(board.children).map((el) => el.className)).toEqual(expect.arrayContaining(['m-top', 'm-scroll', 'm-dock']));
  expect(screen.getByTestId('app-header').textContent).toContain('開源星手村');
  // Rules and leave are the header's only controls (#547).
  expect(within(screen.getByTestId('app-header')).getAllByRole('button')).toEqual([screen.getByTestId('header-rules'), screen.getByTestId('header-leave')]);
  // Removed / absent on the default mobile page.
  for (const id of ['header-menu', 'header-round', 'completed-projects-button', 'mobile-sheet']) {
    expect(screen.queryByTestId(id)).toBeNull();
  }
  expect(screen.queryByText('排名')).toBeNull();
  expect(document.querySelector('.game-history')).toBeNull();
  expect(screen.queryByRole('link', { name: /RULES|規則/ })).toBeNull();
  // Swipe rows carry no « » buttons.
  expect(screen.queryByTestId('job-market-prev')).toBeNull();
  expect(screen.queryByTestId('job-market-next')).toBeNull();
  expect(screen.getAllByTestId('context-action')).toHaveLength(1);
});

it('dock toggles the existing ContextAction container and end turn arms the existing end-turn action', async () => {
  await mount('0');
  const sheet = screen.getByTestId('mobile-action-sheet');
  expect(sheet.hasAttribute('hidden')).toBe(true);
  const action = screen.getByTestId('dock-action');
  fireEvent.click(action);
  expect(sheet.hasAttribute('hidden')).toBe(false);
  expect(within(sheet).getByTestId('context-action')).toBeTruthy();
  fireEvent.click(action);
  expect(sheet.hasAttribute('hidden')).toBe(true);
  fireEvent.click(screen.getByTestId('dock-end-turn'));
  expect(sheet.hasAttribute('hidden')).toBe(false);
  expect(within(sheet).getByTestId('context-action').getAttribute('data-mode')).toBe('endActionTurn');
});

it('shows the active player AP to a seated waiting viewer and disables the dock', async () => {
  await mount('2');
  const meter = await screen.findByTestId('turn-ap');
  const active = meter.getAttribute('data-ap-player')!;
  expect(active).not.toBe('2');
  expect(screen.getByTestId('hand-panel')).toBeTruthy();
  expect((screen.getByTestId('dock-action') as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByTestId('dock-end-turn') as HTMLButtonElement).disabled).toBe(true);
  expect(meter.getAttribute('data-ap')).toBe(String(4));
});

it('observers get no hand, an AP meter for the current player, and a disabled dock', async () => {
  await mount(undefined);
  await waitFor(() => expect(screen.getByTestId('turn-ap')).toBeTruthy());
  expect(screen.queryByTestId('hand-panel')).toBeNull();
  expect(screen.queryByTestId('projects-yours')).toBeNull();
  expect(screen.getByTestId('projects-others')).toBeTruthy();
  expect((screen.getByTestId('dock-action') as HTMLButtonElement).disabled).toBe(true);
});

it('folds the sheet during START without cancelling picks; 取消行動 resets (MA-A3)', async () => {
  await mount('0');
  const sheet = screen.getByTestId('mobile-action-sheet');
  const action = screen.getByTestId('dock-action') as HTMLButtonElement;
  fireEvent.click(action);
  fireEvent.click(screen.getByTestId('action-createProject'));
  expect(sheet.hasAttribute('hidden')).toBe(false);
  expect(action.disabled).toBe(false);
  fireEvent.click(action);
  expect(sheet.hasAttribute('hidden')).toBe(true);
  expect(action.disabled).toBe(false);
  fireEvent.click(action);
  expect(sheet.hasAttribute('hidden')).toBe(false);
  expect(screen.getByTestId('context-action').getAttribute('data-mode')).toBe('createProject');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(sheet.hasAttribute('hidden')).toBe(true);
  fireEvent.click(action);
  expect(screen.getByTestId('context-action').getAttribute('data-mode')).toBe('createProject');
  fireEvent.click(screen.getByTestId('ca-cancel'));
  expect(screen.getByTestId('context-action').getAttribute('data-mode')).toBe('idle');
  expect(action.disabled).toBe(false);
  expect(sheet.hasAttribute('hidden')).toBe(false);
});
