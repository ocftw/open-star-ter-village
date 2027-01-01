/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { LobbyClientError } from 'boardgame.io/client';
import Lobby from './Lobby';
import { CreatedRoomJoinError } from './actions';

const mockPush = jest.fn();
const mockCreateRoom = jest.fn();

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('@/lib/useLobbyUpdates', () => ({ useLobbyUpdates: () => undefined }));
jest.mock('@/components/lobby/LobbyNav', () => ({ __esModule: true, default: () => <nav>Lobby</nav> }));
jest.mock('@/components/GameIntentTracker', () => ({ __esModule: true, default: () => null }));
jest.mock('./actions', () => ({
  ...jest.requireActual('./actions'),
  createRoom: (...args: unknown[]) => mockCreateRoom(...args),
  listPublicMatches: async () => [],
}));

const playerCount = (view: ReturnType<typeof render>, count: number) =>
  view.getByRole('group', { name: /Players/ }).querySelectorAll('button')[count - 2] as HTMLButtonElement;

describe('a room whose host-seat join was lost (guest)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockPush.mockReset();
    mockCreateRoom.mockReset();
  });

  it('lets the player abandon the half-made room and create a fresh one', async () => {
    // The join committed but its response was lost; every retry of that room is refused.
    mockCreateRoom
      .mockRejectedValueOnce(new CreatedRoomJoinError('lost-room', new TypeError('Failed to fetch')))
      .mockRejectedValueOnce(new CreatedRoomJoinError('lost-room', new LobbyClientError('HTTP status 409', { status: 409 })))
      .mockResolvedValueOnce({ matchID: 'fresh-room', playerID: '0', credential: 'host-secret', playerName: 'Ann' });
    const view = render(<Lobby memberAvailable={false} signOut={async () => undefined} />);
    fireEvent.change(view.getByLabelText(/Player name/), { target: { value: 'Ann' } });
    expect(view.queryByTestId('create-fresh-room')).toBeNull();

    fireEvent.click(view.getByText('建立房間 · Create'));
    await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
    fireEvent.click(view.getByText('重試建立房間 · Retry create'));
    await waitFor(() => expect(mockCreateRoom).toHaveBeenCalledTimes(2));
    expect(mockCreateRoom.mock.calls[1]).toEqual(['Ann', 4, false, 'lost-room']);
    await waitFor(() => expect(view.getByTestId('create-fresh-room')).toBeTruthy());
    // Stuck on that room: its size cannot change.
    expect(playerCount(view, 3).disabled).toBe(true);

    fireEvent.click(view.getByTestId('create-fresh-room'));
    expect(view.queryByRole('alert')).toBeNull();
    expect(view.queryByTestId('create-fresh-room')).toBeNull();
    expect(playerCount(view, 3).disabled).toBe(false);
    fireEvent.click(playerCount(view, 3));
    fireEvent.click(view.getByText('建立房間 · Create'));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/game/fresh-room'));
    expect(mockCreateRoom.mock.calls[2]).toEqual(['Ann', 3, false, undefined]);
  });

  it('drops a signed-in host request it abandons, so it is never replayed', async () => {
    const pendingKey = 'open-star-ter-village.join-request.lost-room.0';
    mockCreateRoom.mockImplementationOnce(async () => {
      sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000001');
      sessionStorage.setItem(`${pendingKey}.name`, 'Ann');
      throw new CreatedRoomJoinError('lost-room', new TypeError('Failed to fetch'));
    });
    const view = render(<Lobby memberAvailable nickname="Ann" signOut={async () => undefined} />);
    fireEvent.click(view.getByText('建立房間 · Create'));
    await waitFor(() => expect(view.getByTestId('create-fresh-room')).toBeTruthy());
    fireEvent.click(view.getByTestId('create-fresh-room'));
    expect(sessionStorage.getItem(pendingKey)).toBeNull();
    expect(sessionStorage.getItem(`${pendingKey}.name`)).toBeNull();
  });
});

describe('a session cookie whose lookup failed (the member database is asleep)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockCreateRoom.mockReset();
  });

  it('never creates a guest room in its place', async () => {
    const view = render(<Lobby memberAvailable={false} sessionUnavailable signOut={async () => undefined} />);
    fireEvent.change(view.getByLabelText(/Player name/), { target: { value: 'Ann' } });
    expect(view.getByTestId('session-unavailable').textContent).toContain('We could not check your sign-in');
    const create = view.getByText('建立房間 · Create').closest('button')!;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockCreateRoom).not.toHaveBeenCalled();
  });
});

describe('your ongoing games', () => {
  const games = [{ matchID: 'm1', createdAt: '2027-01-01T01:02:03.000Z', playerName: 'Dana', otherPlayers: ['阿明', 'Kai'], playerID: '1' }];
  const lobby = (ongoingGames?: typeof games | null) =>
    render(<Lobby memberAvailable nickname="Dana" signOut={async () => undefined} ongoingGames={ongoingGames} />);

  beforeEach(() => localStorage.clear());

  it('lists each seat with a link back to the game and forgets a moved-away mark on click', () => {
    localStorage.setItem('open-star-ter-village.seat-moved.m1', '1');
    const view = lobby(games);
    expect(view.getByText('Dana、阿明、Kai')).toBeTruthy();
    expect(view.getByText('2027/01/01 09:02 建立 · 座位 Seat 1')).toBeTruthy(); // Taipei, plain spaces
    const link = view.getByText('回到座位 · Return to seat').closest('a')!;
    expect(link.getAttribute('href')).toBe('/game/m1');
    fireEvent.click(link);
    expect(localStorage.getItem('open-star-ter-village.seat-moved.m1')).toBeNull();
  });

  it('shows nothing without games or when signed out', () => {
    expect(lobby([]).queryByTestId('ongoing-games')).toBeNull();
    expect(lobby(undefined).queryByTestId('ongoing-games')).toBeNull();
  });

  it('keeps the lobby and shows one line when the lookup failed', () => {
    const view = lobby(null);
    expect(view.getByTestId('ongoing-games-error').textContent).toContain('Could not load your games. Reload to try again.');
    expect(view.getByTestId('create-room-card')).toBeTruthy();
  });
});
