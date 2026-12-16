/** @jest-environment jsdom */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { LobbyClientError } from 'boardgame.io/client';
import GameRoomPage from './page';
import { SeatRecoveryError, type LobbyMatch } from '@/app/lobby/actions';
import { loadCredentials, saveCredentials } from '@/lib/matchCredentials';
import { GameMemberProvider } from '@/components/members/GameMemberContext';

const mockGetMatch = jest.fn();
const mockJoinRoom = jest.fn();
const mockRecoverSeat = jest.fn();
let mockPollMatch: () => Promise<void>;
const mockRefresh = jest.fn();

jest.mock('next/navigation', () => ({
  useParams: () => ({ matchID: 'room-1' }),
  useRouter: () => ({ push: jest.fn(), refresh: mockRefresh }),
}));
jest.mock('@/app/lobby/actions', () => ({
  ...jest.requireActual('@/app/lobby/actions'),
  getMatch: (...args: unknown[]) => mockGetMatch(...args),
  joinRoom: (...args: unknown[]) => mockJoinRoom(...args),
  recoverSeat: (...args: unknown[]) => mockRecoverSeat(...args),
}));
jest.mock('@/lib/usePolling', () => ({
  usePolling: (callback: () => Promise<void>, _interval: number, enabled: boolean) => {
    mockPollMatch = callback;
    const react = jest.requireActual<typeof React>('react');
    react.useEffect(() => {
      if (enabled) void callback();
      // The test drives subsequent authoritative metadata updates explicitly.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled]);
  },
}));
jest.mock('@/components/GameView', () => ({
  __esModule: true,
  default: () => <div data-testid="final-board">Final board and results</div>,
}));
jest.mock('@/components/lobby/LobbyNav', () => ({
  __esModule: true,
  default: () => <nav>Lobby</nav>,
}));

const room = (finished: boolean): LobbyMatch => ({
  matchID: 'room-1',
  gameName: 'OpenStarTerVillage',
  createdAt: 1_793_059_200_000,
  updatedAt: 1_793_059_200_000,
  players: [
    { id: 0, name: 'Alice', data: { started: true } },
    { id: 1, name: 'Bob' },
    { id: 2, name: 'Carol' },
  ],
  ...(finished ? { gameover: { winners: ['0'] } } : {}),
});

it('keeps the saved seat during a temporary match lookup failure', async () => {
  localStorage.clear();
  const seat = { matchID: 'room-1', playerID: '1', credential: 'bob-fixture', playerName: 'Bob' };
  saveCredentials(seat);
  mockGetMatch.mockRejectedValue(new LobbyClientError('HTTP status 503', { status: 503 }));
  const view = render(<GameRoomPage />);
  await waitFor(() => expect(view.getByText(/HTTP status 503/)).toBeTruthy());
  expect(loadCredentials('room-1')).toEqual(seat);

  mockGetMatch.mockResolvedValue(room(false));
  await act(() => mockPollMatch());
  expect(view.getByTestId('final-board')).toBeTruthy();
  expect(loadCredentials('room-1')).toEqual(seat);
});

it('recovers the promoted host on reload even after the old seat is refilled', async () => {
  localStorage.clear();
  const seat = { matchID: 'room-1', playerID: '1', credential: 'bob-fixture', playerName: 'Bob' };
  saveCredentials(seat);
  mockGetMatch.mockResolvedValue({
    ...room(false),
    players: [
      { id: 0, name: 'Bob', data: { promotedFromSeat: '1' } },
      { id: 1, name: 'Dana' },
      { id: 2, name: 'Carol' },
    ],
  });
  const originalFetch = globalThis.fetch;
  const verifySeat = jest.fn().mockResolvedValue({ ok: true, status: 200 });
  globalThis.fetch = verifySeat;
  try {
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByText(/開始遊戲 · Start game/)).toBeTruthy());
    expect(loadCredentials('room-1')).toEqual({ ...seat, playerID: '0' });
    expect(verifySeat).toHaveBeenCalledWith(expect.stringContaining('/room-1/rematchSeat'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ playerID: '1', credentials: seat.credential }),
    }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

describe('finished room departures (#458)', () => {
  beforeEach(() => {
    localStorage.clear();
    mockGetMatch.mockReset();
  });

  it('keeps the final board mounted when a player leaves a finished room', async () => {
    const match = room(true);
    mockGetMatch.mockResolvedValue(match);
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());

    mockGetMatch.mockResolvedValue({
      ...match,
      players: match.players.map(player => player.id === 1 ? { id: player.id } : player),
    });
    await act(() => mockPollMatch());

    expect(view.getByTestId('final-board')).toBeTruthy();
    expect(view.queryByTestId('match-terminated-overlay')).toBeNull();
  });

  it('opens the final board on refresh after the host has left', async () => {
    const match = room(true);
    match.players[0] = { id: 0, data: { started: true } };
    mockGetMatch.mockResolvedValue(match);
    const view = render(<GameRoomPage />);

    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
    expect(view.queryByTestId('match-terminated-overlay')).toBeNull();
  });

  it('still terminates an unfinished room after a player leaves', async () => {
    const match = room(false);
    mockGetMatch.mockResolvedValue(match);
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());

    mockGetMatch.mockResolvedValue({
      ...match,
      players: match.players.map(player => player.id === 1 ? { id: player.id } : player),
    });
    await act(() => mockPollMatch());

    expect(view.queryByTestId('final-board')).toBeNull();
    expect(view.getByTestId('match-terminated-overlay')).toBeTruthy();
  });
});

describe('seatless visitors picking an open seat (#373)', () => {
  const waitingRoom = (players: LobbyMatch['players']): LobbyMatch => ({ ...room(false), players });
  const openRoom = () => waitingRoom([{ id: 0, name: 'Alice' }, { id: 1 }, { id: 2, name: 'Carol' }]);

  beforeEach(() => {
    localStorage.clear();
    mockGetMatch.mockReset();
    mockJoinRoom.mockReset();
    localStorage.setItem('open-star-ter-village.player-name', 'Dana');
  });

  it('holds seat-taking while the sign-in cannot be checked, never joining as a guest', async () => {
    mockGetMatch.mockResolvedValue(openRoom());
    const view = render(
      <GameMemberProvider value={{ available: false, sessionUnavailable: true }}><GameRoomPage /></GameMemberProvider>,
    );
    await waitFor(() => expect(view.getByTestId('seat-1-sit')).toBeTruthy());
    expect(view.getByTestId('game-session-unavailable').textContent).toContain('We could not check your sign-in');
    expect((view.getByTestId('seat-1-sit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(view.getByTestId('seat-1-sit'));
    expect(mockJoinRoom).not.toHaveBeenCalled();

    // "Check again" re-runs the layout's session lookup.
    fireEvent.click(view.getByTestId('game-session-retry'));
    expect(mockRefresh).toHaveBeenCalled();
  });

  it('lets an observer sit in the open seat they pick', async () => {
    mockGetMatch.mockResolvedValue(openRoom());
    mockJoinRoom.mockResolvedValue({ matchID: 'room-1', playerID: '1', credential: 'dana-secret', playerName: 'Dana' });
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('seat-1-sit')).toBeTruthy());
    expect(view.getByText(/選一個空位坐下/)).toBeTruthy();
    expect((view.getByTestId('seat-name') as HTMLInputElement).value).toBe('Dana');

    mockGetMatch.mockResolvedValueOnce(openRoom());
    mockGetMatch.mockResolvedValue(waitingRoom([{ id: 0, name: 'Alice' }, { id: 1, name: 'Dana' }, { id: 2, name: 'Carol' }]));
    fireEvent.click(view.getByTestId('seat-1-sit'));

    await waitFor(() => expect(view.getByText(/你的座位是 Seat 1/)).toBeTruthy());
    expect(mockJoinRoom).toHaveBeenCalledWith('room-1', 'Dana', '1');
    expect(localStorage.getItem('open-star-ter-village.match-credentials.room-1')).toContain('dana-secret');
    expect(view.queryByTestId('seat-name')).toBeNull();
  });

  it('never offers the host seat, and offers nothing until the host holds it', async () => {
    mockGetMatch.mockResolvedValue(waitingRoom([{ id: 0 }, { id: 1, name: 'Bob' }, { id: 2 }]));
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('seat-grid')).toBeTruthy());
    expect(view.queryByTestId('seat-2-sit')).toBeNull();
    expect(view.queryByTestId('seat-0-sit')).toBeNull();
  });

  it('needs a valid name before sitting', async () => {
    localStorage.clear();
    mockGetMatch.mockResolvedValue(openRoom());
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('seat-1-sit')).toBeTruthy());
    expect((view.getByTestId('seat-1-sit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(view.getByTestId('seat-name'), { target: { value: 'Eve' } });
    expect((view.getByTestId('seat-1-sit') as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ['the host left', waitingRoom([{ id: 0 }, { id: 1 }, { id: 2, name: 'Carol' }])],
    ['the game started', waitingRoom([{ id: 0, name: 'Alice', data: { started: true } }, { id: 1 }, { id: 2, name: 'Carol' }])],
    ['someone took the seat', waitingRoom([{ id: 0, name: 'Alice' }, { id: 1, name: 'Bob' }, { id: 2, name: 'Carol' }])],
  ])('re-checks the room before sitting and does not join once %s', async (_label, changedRoom) => {
    mockGetMatch.mockResolvedValue(openRoom());
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('seat-1-sit')).toBeTruthy());
    mockGetMatch.mockResolvedValue(changedRoom);
    const callsBeforeClick = mockGetMatch.mock.calls.length;
    fireEvent.click(view.getByTestId('seat-1-sit'));
    // One re-check before joining, then the refresh after the attempt.
    await waitFor(() => expect(mockGetMatch.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeClick + 2));
    expect(mockJoinRoom).not.toHaveBeenCalled();
    expect(localStorage.getItem('open-star-ter-village.match-credentials.room-1')).toBeNull();
  });

  it('does not tell a visitor to pick a seat when every seat is taken', async () => {
    mockGetMatch.mockResolvedValue(waitingRoom([{ id: 0, name: 'Alice' }, { id: 1, name: 'Bob' }, { id: 2, name: 'Carol' }]));
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByTestId('seat-grid')).toBeTruthy());
    expect(view.queryByText(/選一個空位坐下/)).toBeNull();
    expect(view.queryByTestId('seat-name')).toBeNull();
  });

  it('does not offer seats to a visitor who already holds one', async () => {
    localStorage.setItem('open-star-ter-village.match-credentials.room-1', JSON.stringify({ matchID: 'room-1', playerID: '2', credential: 'carol', playerName: 'Carol' }));
    mockGetMatch.mockResolvedValue(openRoom());
    const view = render(<GameRoomPage />);
    await waitFor(() => expect(view.getByText(/你的座位是 Seat 2/)).toBeTruthy());
    expect(view.queryByTestId('seat-1-sit')).toBeNull();
  });
});

describe('replaying a signed-in seat join whose response was lost', () => {
  const pendingKey = 'open-star-ter-village.join-request.room-1.1';
  // The join committed, so the next poll shows the seat as taken.
  const takenRoom = (): LobbyMatch => ({
    ...room(false),
    players: [{ id: 0, name: 'Alice' }, { id: 1, name: 'Dana' }, { id: 2 }],
  });
  const asMember = () => (
    <GameMemberProvider value={{ available: true, nickname: 'Dana' }}><GameRoomPage /></GameMemberProvider>
  );

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockGetMatch.mockReset();
    mockJoinRoom.mockReset();
    mockRecoverSeat.mockReset();
  });

  it('offers to recover the pending seat even though it now appears occupied', async () => {
    sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000001');
    mockGetMatch.mockResolvedValue(takenRoom());
    mockRecoverSeat.mockResolvedValue({ matchID: 'room-1', playerID: '1', credential: 'dana-secret', playerName: 'Dana' });
    const view = render(asMember());
    await waitFor(() => expect(view.getByTestId('seat-replay')).toBeTruthy());
    expect(view.getByTestId('seat-replay-note').textContent).toContain('Seat 1');
    const callsBeforeClick = mockGetMatch.mock.calls.length;

    fireEvent.click(view.getByTestId('seat-replay'));
    await waitFor(() => expect(view.getByText(/你的座位是 Seat 1/)).toBeTruthy());
    // Recovery only, never an ordinary join that could take a new seat.
    expect(mockRecoverSeat).toHaveBeenCalledWith('room-1', '1');
    expect(mockJoinRoom).not.toHaveBeenCalled();
    // No "seat is no longer open" pre-check: only the refresh after the attempt.
    expect(mockGetMatch.mock.calls.length).toBe(callsBeforeClick + 1);
    expect(loadCredentials('room-1')).toMatchObject({ playerID: '1', credential: 'dana-secret' });
    expect(view.queryByTestId('seat-replay')).toBeNull();
  });

  it('drops the offer once the server proves there is no join to recover', async () => {
    sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000002');
    mockGetMatch.mockResolvedValue(takenRoom());
    // The real recoverSeat clears the pending request only on a definitive no-join 404.
    mockRecoverSeat.mockImplementation(async () => {
      sessionStorage.removeItem(pendingKey);
      throw new Error('There is no seat to recover.');
    });
    const view = render(asMember());
    await waitFor(() => expect(view.getByTestId('seat-replay')).toBeTruthy());
    fireEvent.click(view.getByTestId('seat-replay'));
    await waitFor(() => expect(view.queryByTestId('seat-replay')).toBeNull());
    expect(loadCredentials('room-1')).toBeNull();
  });

  it('still offers recovery after the host started the game (spectator board)', async () => {
    sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000004');
    // Dana's join filled the last seat and the host started before Dana retried.
    mockGetMatch.mockResolvedValue({
      ...room(false),
      players: [{ id: 0, name: 'Alice', data: { started: true } }, { id: 1, name: 'Dana' }, { id: 2, name: 'Carol' }],
    });
    mockRecoverSeat.mockResolvedValue({ matchID: 'room-1', playerID: '1', credential: 'dana-secret', playerName: 'Dana' });
    const view = render(asMember());
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
    expect(view.getByTestId('seat-replay-note').textContent).toContain('Seat 1');

    fireEvent.click(view.getByTestId('seat-replay'));
    await waitFor(() => expect(loadCredentials('room-1')).toMatchObject({ playerID: '1', credential: 'dana-secret' }));
    expect(mockRecoverSeat).toHaveBeenCalledWith('room-1', '1');
    await waitFor(() => expect(view.queryByTestId('seat-replay')).toBeNull());
    expect(view.getByTestId('final-board')).toBeTruthy();
  });

  it('reports a refused recovery on the spectator board', async () => {
    sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000005');
    mockGetMatch.mockResolvedValue({
      ...room(false),
      players: [{ id: 0, name: 'Alice', data: { started: true } }, { id: 1, name: 'Dana' }, { id: 2, name: 'Carol' }],
    });
    mockRecoverSeat.mockImplementation(async () => {
      sessionStorage.removeItem(pendingKey);
      throw new LobbyClientError('HTTP status 409', { status: 409 });
    });
    const view = render(asMember());
    await waitFor(() => expect(view.getByTestId('final-board')).toBeTruthy());
    fireEvent.click(view.getByTestId('seat-replay'));
    // The offer disappears, and the board says why.
    await waitFor(() => expect(view.queryByTestId('seat-replay')).toBeNull());
    expect(view.getByRole('alert').textContent).toContain('That seat was taken just now');
    expect(view.getByTestId('final-board')).toBeTruthy();
  });

  it('recovers a later pending seat after the first one is refused', async () => {
    // Seat 1 attempt failed without committing; the seat 2 attempt committed
    // but its response was lost. Both requests are still pending.
    sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000006');
    sessionStorage.setItem('open-star-ter-village.join-request.room-1.2', '00000000-0000-4000-8000-000000000007');
    mockGetMatch.mockResolvedValue({ ...room(false), players: [{ id: 0, name: 'Alice' }, { id: 1 }, { id: 2, name: 'Dana' }] });
    // Like the real recoverSeat: a 409 refusal keeps the request (and its proof).
    mockRecoverSeat.mockImplementation(async (_matchID: string, seatID: string) => {
      if (seatID === '1') throw new SeatRecoveryError('refused', 'This account already holds another seat.');
      return { matchID: 'room-1', playerID: '2', credential: 'dana-secret', playerName: 'Dana' };
    });
    const view = render(asMember());
    await waitFor(() => expect(view.getAllByTestId('seat-replay')).toHaveLength(2));
    expect(view.getByTestId('seat-replay-note').textContent).toContain('Seat 1, Seat 2');

    fireEvent.click(view.getByText(/Recover seat 1/));
    await waitFor(() => expect(view.getByText(/already holds another seat/)).toBeTruthy());
    // The refusal for seat 1 does not hide the seat 2 offer.
    fireEvent.click(view.getByText(/Recover seat 2/));
    await waitFor(() => expect(view.getByText(/你的座位是 Seat 2/)).toBeTruthy());
    expect(mockRecoverSeat.mock.calls).toEqual([['room-1', '1'], ['room-1', '2']]);
    expect(loadCredentials('room-1')).toMatchObject({ playerID: '2', credential: 'dana-secret' });
  });

  it('offers nothing without a pending request, or to a guest', async () => {
    mockGetMatch.mockResolvedValue(takenRoom());
    const member = render(asMember());
    await waitFor(() => expect(member.getByTestId('seat-grid')).toBeTruthy());
    expect(member.queryByTestId('seat-replay')).toBeNull();
    member.unmount();

    sessionStorage.setItem(pendingKey, '00000000-0000-4000-8000-000000000003');
    const guest = render(<GameRoomPage />);
    await waitFor(() => expect(guest.getByTestId('seat-grid')).toBeTruthy());
    expect(guest.queryByTestId('seat-replay')).toBeNull();
  });
});
