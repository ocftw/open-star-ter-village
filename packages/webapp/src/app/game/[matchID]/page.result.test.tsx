/** @jest-environment jsdom */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { LobbyClientError } from 'boardgame.io/client';
import GameRoomPage from './page';
import type { LobbyMatch, MatchResultView } from '@/app/lobby/actions';
import { loadCredentials, saveCredentials } from '@/lib/matchCredentials';

const mockGetMatch = jest.fn();
const mockGetMatchResult = jest.fn();
let mockPollMatch: () => Promise<void>;

jest.mock('next/navigation', () => ({
  useParams: () => ({ matchID: 'room-1' }),
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));
jest.mock('@/app/lobby/actions', () => ({
  ...jest.requireActual('@/app/lobby/actions'),
  getMatch: (...args: unknown[]) => mockGetMatch(...args),
  getMatchResult: (...args: unknown[]) => mockGetMatchResult(...args),
}));
jest.mock('@/lib/usePolling', () => ({
  usePolling: (callback: () => Promise<void>, _interval: number, enabled: boolean) => {
    mockPollMatch = callback;
    const react = jest.requireActual<typeof React>('react');
    react.useEffect(() => {
      if (enabled) void callback();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled]);
  },
}));
jest.mock('@/components/GameView', () => ({
  __esModule: true,
  default: () => <div data-testid="final-board">Final board and results</div>,
}));
jest.mock('@/components/lobby/LobbyNav', () => ({ __esModule: true, default: () => <nav>Lobby</nav> }));

const notFound = () => new LobbyClientError('HTTP status 404', { status: 404 });
const result: MatchResultView = {
  endedAt: 1,
  winners: ['0', '1'],
  players: [
    { playerID: '0', nickname: 'Alice', score: 9, rank: 1 },
    { playerID: '1', nickname: 'Bob', score: 9, rank: 1 },
    { playerID: '2', nickname: 'Carol', score: 4, rank: 3 },
  ],
};
const room = (gameover?: unknown, players?: LobbyMatch['players']): LobbyMatch => ({
  matchID: 'room-1',
  gameName: 'OpenStarTerVillage',
  createdAt: 1,
  updatedAt: 1,
  players: players ?? [{ id: 0, name: 'Alice', data: { started: true } }, { id: 1, name: 'Bob' }, { id: 2, name: 'Carol' }],
  ...(gameover !== undefined ? { gameover } : {}),
} as LobbyMatch);

beforeEach(() => {
  localStorage.clear();
  mockGetMatch.mockReset();
  mockGetMatchResult.mockReset();
});

describe('a match the server no longer has (END-A4, END-A7)', () => {
  const seat = { matchID: 'room-1', playerID: '1', credential: 'bob-secret', playerName: 'Bob' };

  it('shows the read-only result card, clears the local seat, and never mounts the board', async () => {
    saveCredentials(seat);
    mockGetMatch.mockRejectedValue(notFound());
    mockGetMatchResult.mockResolvedValue(result);
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('archived-result')).toBeTruthy());
    expect(view.getByTestId('archived-result-title').textContent).toBe('平手：Alice、Bob');
    expect(['0', '1', '2'].map((id) => view.getByTestId(`result-rank-${id}`).textContent)).toEqual(['1', '1', '3']);
    expect(view.getByText('4 VP')).toBeTruthy();
    expect(view.queryByTestId('final-board')).toBeNull();
    expect(view.queryByTestId('match-expired-note')).toBeNull();
    expect(loadCredentials('room-1')).toBeNull();
  });

  it('shows the expired note when there is no result either', async () => {
    mockGetMatch.mockRejectedValue(notFound());
    mockGetMatchResult.mockResolvedValue(null);
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('match-expired-note')).toBeTruthy());
    expect(view.queryByTestId('final-board')).toBeNull();
    expect(view.queryByTestId('archived-result')).toBeNull();
  });

  it.each([
    ['an unavailable result (503)', () => new LobbyClientError('HTTP status 503', { status: 503 })],
    ['a network error', () => new TypeError('Failed to fetch')],
  ])('shows a retry message for %s, not the board or the expired note', async (_label, failure) => {
    mockGetMatch.mockRejectedValue(notFound());
    mockGetMatchResult.mockRejectedValue(failure());
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByText(/暫時讀不到這局的結果/)).toBeTruthy());
    expect(view.getByText(/Could not load this result\. Reload in a few seconds\./)).toBeTruthy();
    expect(view.queryByTestId('final-board')).toBeNull();
    expect(view.queryByTestId('match-expired-note')).toBeNull();
  });

  it('replaces a board that is already open once the match is removed', async () => {
    mockGetMatch.mockResolvedValue(room({ winners: ['0'] }));
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
    mockGetMatch.mockRejectedValue(notFound());
    mockGetMatchResult.mockResolvedValue(result);
    await act(() => mockPollMatch());
    expect(view.getByTestId('archived-result')).toBeTruthy();
    expect(view.queryByTestId('final-board')).toBeNull();
  });
});

describe('a finished match inside the grace period (END-A3)', () => {
  it.each([[null], [false], [{ winners: 'nobody' }], [{ winners: ['0'] }]])(
    'still shows the final board after a player left, whatever gameover is (%p)',
    async (gameover) => {
      mockGetMatch.mockResolvedValue(room(gameover, [{ id: 0, name: 'Alice', data: { started: true } }, { id: 1 }, { id: 2, name: 'Carol' }]));
      const view = render(<GameRoomPage />);
      await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
      expect(view.queryByTestId('match-terminated-overlay')).toBeNull();
    },
  );

  it('shows the final board when the host clears the started flag after the game', async () => {
    mockGetMatch.mockResolvedValue(room({ winners: ['0'] }, [{ id: 0, name: 'Alice', data: {} }, { id: 1, name: 'Bob' }, { id: 2, name: 'Carol' }]));
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
  });

  it('does not crash when a seat name is not a string', async () => {
    mockGetMatch.mockResolvedValue(room({ winners: ['0'] }, [
      { id: 0, name: { nested: true }, data: { started: true } },
      { id: 1, name: 'Bob' },
      { id: 2, name: 'Carol' },
    ] as never));
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
  });
});
