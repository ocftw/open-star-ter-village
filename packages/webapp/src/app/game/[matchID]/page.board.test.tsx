/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import GameRoomPage from './page';
import StoreProvider from '@/app/StoreProvider';
import game from '@/game';
import type { LobbyMatch } from '@/app/lobby/actions';
import { loadCredentials } from '@/lib/matchCredentials';
import { GameMemberProvider } from '@/components/members/GameMemberContext';

// The real GameView, boardgame.io client and board render here: only the
// socket is faked. A mocked GameView hid that a seat recovered on the
// spectator board re-rendered the spectator snapshot as a seated player.
const mockGetMatch = jest.fn();
const mockRecoverSeat = jest.fn();
const mockSyncs: (string | null)[] = [];

jest.mock('next/navigation', () => ({
  useParams: () => ({ matchID: 'room-1' }),
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/game/room-1',
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/app/lobby/actions', () => ({
  ...jest.requireActual('@/app/lobby/actions'),
  getMatch: (...args: unknown[]) => mockGetMatch(...args),
  recoverSeat: (...args: unknown[]) => mockRecoverSeat(...args),
}));
jest.mock('@/lib/usePolling', () => ({
  usePolling: (callback: () => Promise<void>, _interval: number, enabled: boolean) => {
    const react = jest.requireActual<typeof React>('react');
    react.useEffect(() => {
      if (enabled) void callback();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled]);
  },
}));
jest.mock('@/components/lobby/LobbyNav', () => ({ __esModule: true, default: () => <nav>Lobby</nav> }));

/**
 * The real SocketIO transport over a fake socket that answers each sync the
 * way the game server's master does: with the state filtered by playerView
 * for the requesting seat, after a network round trip.
 */
jest.mock('boardgame.io/multiplayer', () => {
  const actual = jest.requireActual('boardgame.io/multiplayer');
  const { InitializeGame: initialize } = jest.requireActual('boardgame.io/internal');
  const { default: realGame } = jest.requireActual('@/game');
  return {
    ...actual,
    SocketIO: () => (options: object) => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const state = initialize({ game: realGame, numPlayers: 3 });
      const socket = {
        on: (event: string, handler: (...args: unknown[]) => void) => {
          handlers.set(event, handler);
          if (event === 'connect') setTimeout(handler, 0);
        },
        emit: (event: string, matchID: string, playerID: string | null) => {
          if (event !== 'sync') return;
          mockSyncs.push(playerID);
          setTimeout(() => handlers.get('sync')?.(matchID, {
            state: { ...state, G: realGame.playerView({ G: state.G, ctx: state.ctx, playerID }) },
            log: [],
          }), 10);
        },
        close: () => undefined,
      };
      return actual.SocketIO()({ ...options, socket });
    },
  };
});

const startedRoom: LobbyMatch = {
  matchID: 'room-1',
  gameName: 'OpenStarTerVillage',
  createdAt: 1_793_059_200_000,
  updatedAt: 1_793_059_200_000,
  players: [{ id: 0, name: 'Alice', data: { started: true } }, { id: 1, name: 'Dana' }, { id: 2, name: 'Carol' }],
};

beforeEach(() => {
  global.ResizeObserver = jest.fn(() => ({ observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn() }));
  window.matchMedia = jest.fn(() => Object.assign(new EventTarget(), {
    matches: false, media: '', onchange: null, addListener() {}, removeListener() {},
  }) as unknown as MediaQueryList);
  localStorage.clear();
  sessionStorage.clear();
  mockSyncs.length = 0;
});

it('mounts a fresh client for a seat recovered on the spectator board', async () => {
  sessionStorage.setItem('open-star-ter-village.join-request.room-1.1', '00000000-0000-4000-8000-000000000001');
  mockGetMatch.mockResolvedValue(startedRoom);
  mockRecoverSeat.mockResolvedValue({ matchID: 'room-1', playerID: '1', credential: 'dana-secret', playerName: 'Dana' });
  const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const view = render(
    <StoreProvider>
      <GameMemberProvider value={{ available: true, nickname: 'Dana' }}><GameRoomPage /></GameMemberProvider>
    </StoreProvider>,
  );
  await waitFor(() => expect(view.getByTestId('observer-mode-banner')).toBeTruthy());
  await waitFor(() => expect(mockSyncs).toEqual([null]));

  fireEvent.click(view.getByTestId('seat-replay'));
  await waitFor(() => expect(loadCredentials('room-1')).toMatchObject({ playerID: '1' }));
  await waitFor(() => expect(view.queryByTestId('observer-mode-banner')).toBeNull());
  expect(mockSyncs).toContain('1');
  // The seated board waits for its own sync, which carries Dana's hand.
  await waitFor(() => expect(view.container.querySelector('.hand-row__item')).toBeTruthy());
  expect(errors.mock.calls.map((call) => String(call[0]))).not.toContainEqual(expect.stringContaining('projects'));
  errors.mockRestore();
});
