/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import Boardgame from './BoardGame';
import StoreProvider from '@/app/StoreProvider';
import game, { ProjectCard } from '@/game';
import { setup } from '@/game/core/setup';
import { ProjectBoardMutator, ProjectBoardSelector } from '@/game/store/slice/projectBoard';
import { ProjectSlotMutator } from '@/game/store/slice/projectSlot/projectSlot';
import { makeStore } from '@/lib/store';
import { UserActionMoves } from '@/lib/reducers/actionStepSlice';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/dev',
  useSearchParams: () => new URLSearchParams(),
}));

const getMatchMock = jest.fn();
jest.mock('@/app/lobby/actions', () => ({
  ...jest.requireActual('@/app/lobby/actions'),
  getMatch: (id: string) => getMatchMock(id),
}));

let mobileMediaQuery: MediaQueryList;
beforeEach(() => {
  // jsdom has no layout observer; TurnStrip measures real geometry in the browser.
  global.ResizeObserver = jest.fn(() => ({
    observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn(),
  }));
  mobileMediaQuery = Object.assign(new EventTarget(), {
    matches: false,
    media: '(max-width: 899px)',
    onchange: null,
    addListener() {},
    removeListener() {},
  }) as MediaQueryList;
  window.matchMedia = jest.fn(() => mobileMediaQuery);
});

const card: ProjectCard = {
  id: 'action-first-hand', name: '行動優先測試', difficulty: 1,
  description: '', requirements: { 工程師: 8 },
};
const actionFirstGame: typeof game = {
  ...game,
  setup: (context) => {
    const G = setup(context);
    G.playOrder = ['0', '1'];
    G.players['0'].hand.projects = [card];
    G.table.jobSlots = [{ id: 'action-first-job', name: '工程師' }];
    const project = { ...card, id: 'action-first-board' };
    ProjectBoardMutator.add(G.table.projectBoard, project);
    const slot = ProjectBoardSelector.getSlotByCard(G.table.projectBoard, project);
    ProjectSlotMutator.assignOwner(slot, '0', 1);
    ProjectSlotMutator.assignWorker(slot, '工程師', '0', 1);
    return G;
  },
};
// Keep this UI regression fixture independent of the random first event (e.g.
// 人力釋出 replaces every job slot). The turn must also be set on the round
// phase: boardgame.io's ProcessGameConfig writes `phases.round.turn = game.turn`
// into the phase object in place, and `...game` shares that object, so once any
// test processes the real game its turn would win over a top-level override.
actionFirstGame.turn = { ...game.turn, onBegin: () => {} };
actionFirstGame.phases = { round: { ...game.phases!.round, turn: actionFirstGame.turn } };

// Offline dev games run on Local(), where boardgame.io still reports isMultiplayer.
it('offers no observer 繼續觀戰 and polls no lobby in an offline game (#373)', async () => {
  const finishedGame = { ...game, endIf: () => ({ winners: ['0'] }) };
  render(
    <StoreProvider>
      <Boardgame isLocal matchID="dev-local" playerID={undefined} numPlayers={3} gameConfig={finishedGame} />
    </StoreProvider>,
  );
  await waitFor(() => expect(screen.getByText('遊戲結束', { selector: 'h2' })).toBeTruthy());
  expect(screen.queryByTestId('observer-watch')).toBeNull();
  expect(screen.queryByTestId('round-start-overlay')).toBeNull();
  expect(getMatchMock).not.toHaveBeenCalled();
});

it('opens the actual first-round event and keeps a fixed match dismissed across a board remount', async () => {
  const seededGame = { ...game, seed: 'e2e-2' };
  const board = (
    <StoreProvider>
      <Boardgame isLocal matchID="round-start-remount" playerID="0" numPlayers={3} gameConfig={seededGame} />
    </StoreProvider>
  );
  const first = render(board);
  const dialog = await screen.findByRole('dialog', { name: /^回合一 / });
  expect(within(dialog).getByTestId('event-card-banner')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '知道了' }));
  expect(screen.queryByTestId('round-start-overlay')).toBeNull();
  first.unmount();
  render(board);
  await screen.findByTestId('context-action');
  expect(screen.queryByTestId('round-start-overlay')).toBeNull();
});

it('starts actions from the panel rather than idle cards in the real board', async () => {
  render(
    <StoreProvider>
      <Boardgame isLocal matchID="action-first-board" playerID="0" numPlayers={2} gameConfig={actionFirstGame} />
    </StoreProvider>,
  );
  const panel = await screen.findByTestId('context-action');
  fireEvent.click(screen.getByTestId('hand-card-action-first-hand'));
  fireEvent.click(screen.getByTestId('job-card-action-first-job'));
  fireEvent.click(screen.getByTestId('project-slot-0'));
  expect(panel.getAttribute('data-mode')).toBe('idle');
  fireEvent.click(screen.getByTestId('action-createProject'));
  fireEvent.click(screen.getByTestId('hand-card-action-first-hand'));
  fireEvent.click(screen.getByTestId('job-card-action-first-job'));
  expect((screen.getByTestId('ca-confirm') as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByTestId('ca-cancel'));
  expect(panel.getAttribute('data-mode')).toBe('idle');
});

it('announces a reached cap for 2000ms and shows gain after the actual Local move', async () => {
  const board = (
    <StoreProvider>
      <Boardgame isLocal matchID="contribution-feedback" playerID="0" numPlayers={2} gameConfig={actionFirstGame} />
    </StoreProvider>
  );
  const view = render(board);
  await screen.findByTestId('context-action');
  jest.useFakeTimers();
  try {
    fireEvent.click(screen.getByTestId('action-contributeOwnedProjects'));
    const plus = screen.getByTestId('contribution-increment') as HTMLButtonElement;
    const minus = screen.getByTestId('contribution-decrement');
    for (let i = 0; i < 4; i++) fireEvent.click(plus);
    expect(plus.disabled).toBe(true);
    expect(screen.getAllByTestId('contribution-cap-notice')).toHaveLength(1);

    act(() => jest.advanceTimersByTime(1500));
    fireEvent.click(minus);
    act(() => jest.advanceTimersByTime(499));
    expect(screen.getByTestId('contribution-cap-notice')).toBeTruthy();
    act(() => jest.advanceTimersByTime(1));
    expect(screen.queryByTestId('contribution-cap-notice')).toBeNull();

    fireEvent.click(plus);
    expect(screen.getByTestId('contribution-cap-notice')).toBeTruthy();
    fireEvent.click(screen.getByTestId('contribution-cancel-pending'));
    expect(screen.queryByTestId('contribution-cap-notice')).toBeNull();
    expect(screen.getByTestId('context-action').getAttribute('data-mode')).toBe('contributeOwnedProjects');

    act(() => jest.advanceTimersByTime(2000));
    fireEvent.click(plus);
    expect(screen.queryByTestId('contribution-gain')).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId('ca-confirm')));
    expect(screen.getByTestId('contribution-gain').textContent).toBe('+1');
    expect(screen.getByTestId('ap-dots').getAttribute('data-ap')).toBe('3');
    expect(screen.queryByTestId('contribution-confirm-bar')).toBeNull();
  } finally {
    view.unmount();
    jest.useRealTimers();
  }
});

it('clears action and interaction flags when the board swaps from desktop to mobile', async () => {
  const store = makeStore();
  render(
    <Provider store={store}>
      <Boardgame isLocal matchID="breakpoint-swap" playerID="0" numPlayers={2} gameConfig={actionFirstGame} />
    </Provider>,
  );
  const desktopPanel = await screen.findByTestId('context-action');
  expect(screen.queryByTestId('mobile-dock')).toBeNull();
  fireEvent.click(within(desktopPanel).getByTestId('action-createProject'));
  expect(store.getState().actionSteps.currentAction).toBe(UserActionMoves.CreateProject);
  expect(store.getState().actionSteps.interactiveState.handProjectCards).toBe(true);
  expect(store.getState().actionSteps.interactiveState.jobSlots).toBe(true);

  act(() => {
    Object.assign(mobileMediaQuery, { matches: true });
    mobileMediaQuery.dispatchEvent(Object.assign(new Event('change'), {
      matches: true,
      media: mobileMediaQuery.media,
    }));
  });

  const mobileSheet = await screen.findByTestId('mobile-action-sheet');
  const mobilePanel = within(mobileSheet).getByTestId('context-action');
  expect(mobilePanel).not.toBe(desktopPanel);
  expect(mobilePanel.getAttribute('data-mode')).toBe('idle');
  expect(store.getState().actionSteps.currentAction).toBeNull();
  expect(store.getState().actionSteps.interactiveState).toEqual({
    handProjectCards: false,
    jobSlots: false,
    projectSlots: false,
    ownedContribution: false,
    joinedContribution: false,
  });
});

it('keeps a completed project when the same board crosses the mobile breakpoint', async () => {
  const settledCard = { ...card, id: 'breakpoint-project', name: '已完成的公開專案', requirements: { 工程師: 1 } };
  const archiveGame: typeof game = {
    ...actionFirstGame,
    setup: (context) => {
      const G = actionFirstGame.setup!(context);
      const project = G.table.projectBoard.find((slot) => slot.card?.id === 'action-first-board')!;
      project.card = settledCard;
      return G;
    },
  };
  render(
    <StoreProvider>
      <Boardgame isLocal matchID="archive-breakpoint" playerID="0" numPlayers={2} gameConfig={archiveGame} />
    </StoreProvider>,
  );
  await screen.findByTestId('end-turn');
  const event = screen.queryByTestId('round-start-overlay');
  if (event) fireEvent.click(within(event).getByRole('button', { name: '知道了' }));
  expect(screen.getByTestId('project-slot-0').textContent).toContain(settledCard.name);
  fireEvent.click(screen.getByTestId('end-turn'));
  fireEvent.click(screen.getByTestId('ca-confirm'));
  const openArchive = () => fireEvent.click(screen.getByTestId('completed-projects-button'));
  const setMobile = (matches: boolean) => act(() => {
    Object.assign(mobileMediaQuery, { matches });
    mobileMediaQuery.dispatchEvent(Object.assign(new Event('change'), { matches, media: mobileMediaQuery.media }));
  });

  await waitFor(() => expect(screen.queryByTestId('project-slot-0')).toBeNull());
  openArchive();
  expect(screen.getByTestId('completed-project').textContent).toContain(settledCard.name);
  setMobile(true);
  expect(screen.getByTestId('mobile-scroll')).toBeTruthy();
  expect(screen.queryByTestId('completed-projects-button')).toBeNull();
  expect(screen.queryByTestId('completed-projects-dialog')).toBeNull();
  expect(screen.queryByTestId('completed-projects-list')).toBeNull();
  expect(document.querySelector('[data-completed-flight]')).toBeNull();
  setMobile(false);
  openArchive();
  expect(screen.getByTestId('completed-project').getAttribute('data-card-id')).toBe(settledCard.id);
});

it('keeps the tutorial closed when a desktop board crosses to mobile and back', async () => {
  render(
    <StoreProvider>
      <Boardgame isLocal matchID="tutorial-breakpoint" playerID="0" numPlayers={2} gameConfig={actionFirstGame} />
    </StoreProvider>,
  );
  const setMobile = (matches: boolean) => act(() => {
    Object.assign(mobileMediaQuery, { matches });
    mobileMediaQuery.dispatchEvent(Object.assign(new Event('change'), { matches, media: mobileMediaQuery.media }));
  });
  fireEvent.click(await screen.findByTestId('header-rules'));
  expect(screen.getByRole('dialog', { name: '新手教學' })).toBeTruthy();

  setMobile(true);
  expect(screen.queryByRole('dialog', { name: '新手教學' })).toBeNull();
  setMobile(false);
  expect(screen.queryByRole('dialog', { name: '新手教學' })).toBeNull();
});
