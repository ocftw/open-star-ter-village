/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import Boardgame from './BoardGame';
import StoreProvider from '@/app/StoreProvider';
import game, { ProjectCard } from '@/game';
import { setup } from '@/game/core/setup';
import { ProjectBoardMutator, ProjectBoardSelector } from '@/game/store/slice/projectBoard';
import { ProjectSlotMutator } from '@/game/store/slice/projectSlot/projectSlot';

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
  const mq = Object.assign(new EventTarget(), {
    matches: false, media: '(max-width: 899px)', onchange: null, addListener() {}, removeListener() {},
  }) as MediaQueryList;
  window.matchMedia = jest.fn(() => mq);
});

const mk = (id: string, name: string, requirements: Record<string, number>): ProjectCard =>
  ({ id, name, difficulty: 1, description: '', requirements });
const PROJECTS = [
  mk('pa', '甲專案', { 工程師: 8, 視覺設計: 4 }), // fits either job card
  mk('pb', '乙專案', { 工程師: 8 }), // engineer only
  mk('pc', '丙專案', { 視覺設計: 8 }), // designer only
];
const joinGame: typeof game = {
  ...game,
  setup: (context) => {
    const G = setup(context);
    G.playOrder = ['0', '1'];
    G.table.jobSlots = [{ id: 'j-eng', name: '工程師' }, { id: 'j-des', name: '視覺設計' }];
    PROJECTS.forEach((p) => {
      ProjectBoardMutator.add(G.table.projectBoard, p);
      ProjectSlotMutator.assignOwner(ProjectBoardSelector.getSlotByCard(G.table.projectBoard, p), '1', 1);
    });
    return G;
  },
};
joinGame.turn = { ...game.turn, onBegin: () => {} };
joinGame.phases = { round: { ...game.phases!.round, turn: joinGame.turn } };

let n = 0;
const mount = (playerID: string | undefined) =>
  render(
    <StoreProvider>
      <Boardgame isLocal matchID={`join-hints-${n++}`} playerID={playerID} numPlayers={2} gameConfig={joinGame} />
    </StoreProvider>,
  );
const slotOf = (name: string) => {
  const el = screen.getAllByTestId(/^project-slot-/).find((e) => e.textContent?.includes(name));
  if (!el) throw new Error(`no slot ${name}`);
  return el;
};
const litRows = (name: string) =>
  Array.from(slotOf(name).querySelectorAll('.project-card__progress-row--hinted [title]')).map((e) => e.getAttribute('title'));
const isFaded = (name: string) => slotOf(name).hasAttribute('data-join-unavailable');
const glows = (name: string) => slotOf(name).classList.contains('project-card--generalHint');
const ringed = (name: string) => slotOf(name).classList.contains('project-card--focused');
const control = (name: string) => within(slotOf(name)).queryByRole('button', { name: /選擇專案|查看專案/ });
const startJoin = async (playerID = '0') => {
  mount(playerID);
  await screen.findByTestId('context-action');
  fireEvent.click(screen.getByTestId('action-recruit'));
};
const expectNoHints = () => {
  PROJECTS.forEach((p) => {
    expect(glows(p.name)).toBe(false);
    expect(isFaded(p.name)).toBe(false);
    expect(litRows(p.name)).toEqual([]);
  });
};

describe('join hints in the real board (#508)', () => {
  it('nothing picked: joinable projects glow, others stay plain and clickable (JOIN-A3)', async () => {
    await startJoin();
    expect(glows('甲專案') && glows('乙專案') && glows('丙專案')).toBe(true);
    expect(PROJECTS.every((p) => !isFaded(p.name) && litRows(p.name).length === 0)).toBe(true);
    expect(control('丙專案')).toBeTruthy();
  });

  it('job picked: matching row lit, non-joinable faded without a control, glow gone (JOIN-A1, A2)', async () => {
    await startJoin();
    fireEvent.click(screen.getByTestId('job-card-j-eng'));
    expect(litRows('甲專案')).toEqual(['工程師']);
    expect(litRows('乙專案')).toEqual(['工程師']);
    expect(isFaded('丙專案')).toBe(true);
    expect(slotOf('丙專案').hasAttribute('data-contribution-faded')).toBe(true);
    expect(control('丙專案')).toBeNull();
    expect(control('甲專案')).toBeTruthy();
    PROJECTS.forEach((p) => expect(glows(p.name)).toBe(false));
    expect(screen.getByTestId('context-action').textContent).toContain('點選亮起的專案。');
  });

  it('project only: the chosen project keeps its ring, no other hints (state table)', async () => {
    await startJoin();
    fireEvent.click(control('乙專案')!);
    expect(ringed('乙專案')).toBe(true);
    PROJECTS.forEach((p) => {
      expect(glows(p.name)).toBe(false);
      expect(isFaded(p.name)).toBe(false);
      expect(litRows(p.name)).toEqual([]);
    });
    expect(control('丙專案')).toBeTruthy();
  });

  it('both picked: selected keeps ring and lit row, other joinable stay lit, rest fade (state table)', async () => {
    await startJoin();
    fireEvent.click(screen.getByTestId('job-card-j-eng'));
    fireEvent.click(control('甲專案')!);
    expect(ringed('甲專案')).toBe(true);
    expect(litRows('甲專案')).toEqual(['工程師']);
    expect(litRows('乙專案')).toEqual(['工程師']);
    expect(isFaded('丙專案')).toBe(true);
  });

  it('a selected project that no longer fits the new card keeps its ring, is not faded and can be deselected', async () => {
    await startJoin();
    fireEvent.click(screen.getByTestId('job-card-j-eng'));
    fireEvent.click(control('乙專案')!);
    fireEvent.click(screen.getByTestId('job-card-j-des'));
    expect(ringed('乙專案')).toBe(true);
    expect(isFaded('乙專案')).toBe(false);
    expect(litRows('乙專案')).toEqual([]);
    expect(litRows('丙專案')).toEqual(['視覺設計']);
    fireEvent.click(control('乙專案')!);
    expect(ringed('乙專案')).toBe(false);
    expect(isFaded('乙專案')).toBe(true);
    expect(control('乙專案')).toBeNull();
  });

  it('cancelling the action removes every hint (JOIN-A7)', async () => {
    await startJoin();
    fireEvent.click(screen.getByTestId('job-card-j-eng'));
    fireEvent.click(control('甲專案')!);
    fireEvent.click(screen.getByTestId('ca-cancel'));
    expectNoHints();
    expect(PROJECTS.some((p) => ringed(p.name))).toBe(false);
  });

  it('other actions show no join hints', async () => {
    mount('0');
    await screen.findByTestId('context-action');
    fireEvent.click(screen.getByTestId('action-contributeOwnedProjects'));
    fireEvent.click(screen.getByTestId('job-card-j-eng'));
    expectNoHints();
  });

  it('another player turn and spectators see no hints', async () => {
    const view = mount('1'); // turn belongs to player 0
    await screen.findAllByTestId(/^project-slot-/);
    expectNoHints();
    view.unmount();
    mount(undefined);
    await screen.findAllByTestId(/^project-slot-/);
    expectNoHints();
  });
});
