/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { GameContext } from '@/components/GameContextHelpers';
import GameStore from '@/game/store/store';
import { PlayersMutator } from '@/game/store/slice/players';
import { ProjectBoardMutator, ProjectBoardSelector } from '@/game/store/slice/projectBoard';
import { ProjectSlotMutator } from '@/game/store/slice/projectSlot/projectSlot';
import { JobSlotsMutator } from '@/game/store/slice/jobSlots';
import { ProjectCard } from '@/game/card';
import { makeStore } from '@/lib/store';
import { getCurrentAction, UserActionMoves } from '@/lib/reducers/actionStepSlice';
import ContextAction from './ContextAction';
import MobileActionDock from './MobileActionDock';
import { getActionAreaView } from './actionAreaView';

const card: ProjectCard = {
  id: 'hand-project', name: '測試專案', type: '開放政府', difficulty: 1,
  description: '', requirements: { 工程師: 8, 美術設計: 4 },
};

function makeContext(playerID: string | null = '0', ap = 4) {
  const G = GameStore.initialState();
  PlayersMutator.initialize(G.players, ['0', '1']);
  PlayersMutator.resetActionTokens(G.players, '0', ap);
  PlayersMutator.resetWorkerTokens(G.players, '0', 12);
  PlayersMutator.addProjects(G.players, '0', [card]);
  ProjectBoardMutator.initialize(G.table.projectBoard, 8);
  JobSlotsMutator.addJobCards(G.table.jobSlots, [{ id: 'engineer', name: '工程師' }]);
  ['0', '1'].forEach((owner) => {
    const project = { ...card, id: `board-${owner}` };
    ProjectBoardMutator.add(G.table.projectBoard, project);
    const slot = ProjectBoardSelector.getSlotByCard(G.table.projectBoard, project);
    ProjectSlotMutator.assignOwner(slot, owner, 1);
    ProjectSlotMutator.assignWorker(slot, '工程師', '0', 1);
  });
  const moves = {
    createProject: jest.fn(), recruit: jest.fn(), contributeOwnedProjects: jest.fn(),
    contributeJoinedProjects: jest.fn(), removeAndRefillJobs: jest.fn(), endActionTurn: jest.fn(),
  };
  const gameContext = {
    G, ctx: { currentPlayer: '0', playOrder: ['0', '1'], turn: 1, numMoves: 0 }, moves, playerID, _stateID: 1, log: [],
  } as unknown as GameContext;
  return { gameContext, moves };
}

// Mirrors BoardGame's mobile wiring: dock open state + ContextAction in the sheet.
function Harness({ gameContext, view = 'context', onEnd }: { gameContext: GameContext; view?: ReturnType<typeof getActionAreaView>; onEnd: () => void }) {
  const [open, setOpen] = React.useState(false);
  return (
    <MobileActionDock
      open={open}
      disabled={view !== 'context'}
      onToggleAction={() => setOpen((o) => !o)}
      onClose={() => setOpen(false)}
      onEndTurn={onEnd}
      sheet={view === 'context' ? <ContextAction gameContext={gameContext} presentation="mobile-sheet" /> : null}
    />
  );
}

function mount(playerID: string | null = '0', view: ReturnType<typeof getActionAreaView> = 'context', ap = 4) {
  const { gameContext, moves } = makeContext(playerID, ap);
  const store = makeStore();
  const onEnd = jest.fn();
  render(<Provider store={store}><Harness gameContext={gameContext} view={view} onEnd={onEnd} /></Provider>);
  return { moves, store, onEnd };
}

const toggle = () => screen.getByTestId('dock-action') as HTMLButtonElement;
const sheet = () => screen.getByTestId('mobile-action-sheet');

it('closed dock reads 行動 | 結束我的回合; open reads 收起行動 | 結束我的回合 and folding restores it', () => {
  mount();
  expect(toggle().textContent).toBe('行動');
  expect(screen.getByTestId('dock-end-turn').textContent).toBe('結束我的回合');
  fireEvent.click(toggle());
  expect(toggle().textContent).toBe('收起行動');
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('dock-end-turn').textContent).toBe('結束我的回合');
  expect(screen.getAllByRole('button').map((b) => b.getAttribute('data-testid')).filter((id) => id?.startsWith('dock-')))
    .toEqual(['dock-action', 'dock-end-turn']);
  fireEvent.click(toggle());
  expect(toggle().textContent).toBe('行動');
  expect(sheet().hasAttribute('hidden')).toBe(true);
});

it('the open sheet lists the four actions, one disabled 取消行動 under a dashed footer, no end-turn, no AP', () => {
  mount();
  fireEvent.click(toggle());
  const region = screen.getByRole('region', { name: '行動' });
  expect(region).toBe(sheet());
  const ids = within(sheet()).getAllByRole('button', { pressed: false }).map((b) => b.getAttribute('data-testid'));
  expect(ids).toEqual(['action-createProject', 'action-contributeOwnedProjects', 'action-contributeJoinedProjects', 'action-recruit']);
  expect(within(sheet()).getAllByRole('button', { name: '取消行動' })).toHaveLength(1);
  expect((within(sheet()).getByTestId('ca-cancel') as HTMLButtonElement).disabled).toBe(true);
  expect(within(sheet()).getByTestId('ca-cancel').closest('.gr-action-panel__footer--sheet')).toBeTruthy();
  expect(within(sheet()).queryByTestId('end-turn')).toBeNull();
  expect(within(sheet()).queryByText('結束我的回合')).toBeNull();
  expect(within(sheet()).queryByTestId('ap-dots')).toBeNull();
  expect(screen.getAllByText('結束我的回合')).toHaveLength(1);
  // live contribution limit, not the prototype's sample
  expect(within(sheet()).getByTestId('action-contributeOwnedProjects').textContent).toContain('+4');
});

it('moves focus to the heading on open, Escape folds without dropping the selection and restores focus', () => {
  const { moves, store } = mount();
  toggle().focus();
  fireEvent.click(toggle());
  expect(document.activeElement).toBe(screen.getByTestId('mobile-action-sheet-heading'));
  fireEvent.click(within(sheet()).getByTestId('action-contributeOwnedProjects'));
  expect(getCurrentAction(store.getState())).toBe(UserActionMoves.ContributeOwnedProjects);
  expect((within(sheet()).getByTestId('ca-cancel') as HTMLButtonElement).disabled).toBe(false);
  fireEvent.keyDown(document.activeElement ?? sheet(), { key: 'Escape' });
  expect(sheet().hasAttribute('hidden')).toBe(true);
  expect(document.activeElement).toBe(toggle());
  expect(getCurrentAction(store.getState())).toBe(UserActionMoves.ContributeOwnedProjects);
  fireEvent.click(toggle());
  expect(getCurrentAction(store.getState())).toBe(UserActionMoves.ContributeOwnedProjects);
  expect(moves.contributeOwnedProjects).not.toHaveBeenCalled();
  expect(moves.endActionTurn).not.toHaveBeenCalled();
});

it('取消行動 resets the action (not just the sheet)', () => {
  const { store } = mount();
  fireEvent.click(toggle());
  fireEvent.click(within(sheet()).getByTestId('action-contributeJoinedProjects'));
  expect(getCurrentAction(store.getState())).toBe(UserActionMoves.ContributeJoinedProjects);
  fireEvent.click(within(sheet()).getByTestId('ca-cancel'));
  expect(getCurrentAction(store.getState())).toBeNull();
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
});

it('取消行動 moves focus to the sheet heading so it does not drop to body', () => {
  mount();
  fireEvent.click(toggle());
  fireEvent.click(within(sheet()).getByTestId('action-contributeJoinedProjects'));
  const cancel = within(sheet()).getByTestId('ca-cancel');
  cancel.focus();
  fireEvent.click(cancel);
  expect(document.activeElement).toBe(screen.getByTestId('mobile-action-sheet-heading'));
});

it('the dock end-turn stays operable while the sheet is open and calls back once', () => {
  const { onEnd } = mount();
  fireEvent.click(toggle());
  const end = screen.getByTestId('dock-end-turn') as HTMLButtonElement;
  expect(end.closest('[inert]')).toBeNull();
  fireEvent.click(end);
  expect(onEnd).toHaveBeenCalledTimes(1);
});

it.each([
  ['waiting', '1', 'waiting'],
  ['observer', null, 'waiting'],
  ['discard', '0', 'discard'],
  ['game over', '0', 'gameover'],
] as const)('%s: both dock slots stay labelled but disabled and no sheet content', (_name, playerID, view) => {
  mount(playerID, view);
  expect(toggle().textContent).toBe('行動');
  expect(toggle().disabled).toBe(true);
  expect((screen.getByTestId('dock-end-turn') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByTestId('context-action')).toBeNull();
  fireEvent.click(toggle());
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
});

it('with 0 AP every action row is disabled but 結束我的回合 stays available', () => {
  const { onEnd } = mount('0', 'context', 0);
  fireEvent.click(toggle());
  within(sheet()).getAllByTestId(/^action-/).forEach((b) => expect((b as HTMLButtonElement).disabled).toBe(true));
  fireEvent.click(screen.getByTestId('dock-end-turn'));
  expect(onEnd).toHaveBeenCalledTimes(1);
});
