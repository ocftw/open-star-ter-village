/** @jest-environment jsdom */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import GameRoomPage from './page';
import type { LobbyMatch } from '@/app/lobby/actions';
import { GameMemberProvider } from '@/components/members/GameMemberContext';
import {
  clearSeatMovedAway, isSeatMovedAway, loadCredentials, markSeatMovedAway, saveCredentials,
} from '@/lib/matchCredentials';

const mockGetMatch = jest.fn();
const mockPromoted = jest.fn();
const mockMine = jest.fn();
const mockMove = jest.fn();
const mockCheck = jest.fn();
let mockPollMatch: () => Promise<void>;

jest.mock('next/navigation', () => ({
  useParams: () => ({ matchID: 'room-1' }),
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));
jest.mock('@/app/lobby/actions', () => ({
  ...jest.requireActual('@/app/lobby/actions'),
  getMatch: (...args: unknown[]) => mockGetMatch(...args),
  getPromotedCredentials: (...args: unknown[]) => mockPromoted(...args),
}));
jest.mock('@/lib/seatMoveApi', () => ({
  fetchMySeat: (...args: unknown[]) => mockMine(...args),
  moveSeat: (...args: unknown[]) => mockMove(...args),
  checkSeat: (...args: unknown[]) => mockCheck(...args),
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
  default: ({ playerID, credentials }: { playerID?: string; credentials?: string }) =>
    <div data-testid="board">{playerID ?? 'spectator'}:{credentials ?? '-'}</div>,
}));
jest.mock('@/components/lobby/LobbyNav', () => ({ __esModule: true, default: () => <nav>Lobby</nav> }));

const room = (seatVersion = 0, extra: Partial<LobbyMatch> = {}): LobbyMatch => ({
  matchID: 'room-1', gameName: 'OpenStarTerVillage', createdAt: 1, updatedAt: 1,
  players: [
    { id: 0, name: 'Alice', data: { started: true } },
    { id: 1, name: 'Bob', seatVersion },
    { id: 2, name: 'Carol' },
  ] as LobbyMatch['players'],
  ...extra,
});
const mySeat = { playerID: '1', playerName: 'Bob', seatVersion: 0 };
const moved = { playerID: '1', playerCredentials: 'new-cred', playerName: 'Bob', seatVersion: 1 };
const oldSeat = { matchID: 'room-1', playerID: '1', credential: 'old-cred', playerName: 'Bob' };
const page = (nickname: string | null = 'Bob') =>
  <GameMemberProvider value={{ available: true, nickname: nickname ?? undefined }}><GameRoomPage /></GameMemberProvider>;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
  mockGetMatch.mockImplementation(async () => room(0));
  mockPromoted.mockResolvedValue(null);
  mockCheck.mockResolvedValue({ ok: true, value: { current: true, seatVersion: 0 } });
});

describe('a new device', () => {
  it('moves a seat nobody is using at once and says so', async () => {
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, connected: false } });
    mockMove.mockResolvedValue({ ok: true, value: moved });
    mockGetMatch.mockImplementation(async () => room(1));
    const view = render(page());
    await waitFor(() => expect(view.getByText('已回到你的座位 · You are back in your seat')).toBeTruthy());
    expect(mockMove).toHaveBeenCalledWith('room-1', '1', 0, false);
    expect(loadCredentials('room-1')).toMatchObject({ playerID: '1', credential: 'new-cred', seatVersion: 1 });
    expect(view.getByTestId('board').textContent).toBe('1:new-cred');
  });

  it('asks first when the seat is connected; cancelling keeps everything and leaves a way back', async () => {
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, connected: true } });
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('seat-move-confirm')).toBeTruthy());
    expect(view.getByTestId('seat-move-confirm').textContent).toContain('座位 Seat 1 · Bob移到這台裝置後，另一台會停止操作。');
    fireEvent.click(view.getByTestId('seat-move-cancel'));
    expect(mockMove).not.toHaveBeenCalled();
    expect(loadCredentials('room-1')).toBeNull();
    // The next polls do not ask or move again.
    await act(() => mockPollMatch());
    expect(mockMine).toHaveBeenCalledTimes(1);

    mockMove.mockResolvedValue({ ok: true, value: moved });
    fireEvent.click(view.getByTestId('seat-return'));
    await waitFor(() => expect(view.getByTestId('seat-move-confirm')).toBeTruthy());
    fireEvent.click(view.getByTestId('seat-move-confirm-button'));
    await waitFor(() => expect(loadCredentials('room-1')?.credential).toBe('new-cred'));
    expect(mockMove).toHaveBeenCalledWith('room-1', '1', 0, true);
  });

  it('asks instead of retrying when the server says another device just connected', async () => {
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, connected: false } });
    mockMove.mockResolvedValue({ ok: false, reason: 'connected' });
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('seat-move-confirm')).toBeTruthy());
    expect(mockMove).toHaveBeenCalledTimes(1);
  });

  it('after SEAT_CHANGED it stays a spectator with a button, even if the seat looks free again', async () => {
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, connected: false } });
    mockMove.mockResolvedValue({ ok: false, reason: 'changed' });
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('seat-return')).toBeTruthy());
    await act(() => mockPollMatch());
    await flush();
    expect(mockMine).toHaveBeenCalledTimes(1);
    expect(mockMove).toHaveBeenCalledTimes(1);
    expect(view.queryByTestId('seat-move-confirm')).toBeNull();
  });

  it.each([
    ['an old server', { ok: false, reason: 'unsupported' }],
    ['no sign-in', { ok: false, reason: 'unauthorized' }],
    ['rate limiting', { ok: false, reason: 'limited' }],
    ['an unavailable database', { ok: false, reason: 'unavailable' }],
    ['no seat', { ok: false, reason: 'no-seat' }],
  ])('stays a quiet spectator on %s', async (_label, result) => {
    mockMine.mockResolvedValue(result);
    const view = render(page());
    await waitFor(() => expect(mockMine).toHaveBeenCalled());
    await flush();
    expect(view.queryByRole('dialog')).toBeNull();
    expect(view.queryByRole('alert')).toBeNull();
    expect(mockMove).not.toHaveBeenCalled();
  });

  it.each([
    ['the lookup fails', () => mockMine.mockResolvedValue({ ok: false, reason: 'unavailable' })],
    ['the move is rate limited', () => mockMove.mockResolvedValue({ ok: false, reason: 'limited' })],
    ['the request throws', () => mockMine.mockRejectedValue(new Error('offline'))],
  ])('keeps the return button when %s', async (_label, breakIt) => {
    markSeatMovedAway('room-1');
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, connected: false } });
    breakIt();
    const view = render(page());
    fireEvent.click(await view.findByTestId('seat-return'));
    await waitFor(() => expect(view.getByRole('alert')).toBeTruthy());
    expect(view.getByTestId('seat-return')).toBeTruthy();
  });

  it('does nothing for a visitor who is not signed in', async () => {
    const view = render(page(null));
    await waitFor(() => expect(view.getByTestId('board')).toBeTruthy());
    expect(mockMine).not.toHaveBeenCalled();
  });

  it('does not move on its own while the moved-away mark is set; the lobby link clears it', async () => {
    markSeatMovedAway('room-1');
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, connected: false } });
    const first = render(page());
    await waitFor(() => expect(first.getByTestId('seat-return')).toBeTruthy());
    expect(mockMine).not.toHaveBeenCalled();
    expect(mockMove).not.toHaveBeenCalled();
    first.unmount();

    clearSeatMovedAway('room-1');
    mockMove.mockResolvedValue({ ok: true, value: moved });
    render(page());
    await waitFor(() => expect(mockMove).toHaveBeenCalled());
  });
});

describe('the old device', () => {
  it('sees the notice once the room shows a newer seat version and never takes the seat back', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockImplementation(async () => room(0));
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('board').textContent).toBe('1:old-cred'));

    mockGetMatch.mockImplementation(async () => room(1));
    mockCheck.mockResolvedValue({ ok: true, value: { current: false, seatVersion: 1 } });
    await act(() => mockPollMatch());
    await waitFor(() => expect(view.getByTestId('seat-moved-notice')).toBeTruthy());
    expect(view.getByText('這個座位已移到另一台裝置', { selector: 'strong' })).toBeTruthy();
    expect(loadCredentials('room-1')).toBeNull();
    expect(isSeatMovedAway('room-1')).toBe(true);
    expect(view.getByTestId('board').textContent).toBe('spectator:-');
    // Escape does not close it.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(view.getByTestId('seat-moved-notice')).toBeTruthy();
    await flush();
    expect(mockMove).not.toHaveBeenCalled();
    expect(mockMine).not.toHaveBeenCalled();

    fireEvent.click(view.getByTestId('seat-moved-ack'));
    expect(view.getByTestId('seat-return')).toBeTruthy();
    view.unmount();

    // A reload keeps the mark: still no move.
    const again = render(page());
    await waitFor(() => expect(again.getByTestId('seat-return')).toBeTruthy());
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('only records the new version when the credential is still current', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockImplementation(async () => room(1));
    mockCheck.mockResolvedValue({ ok: true, value: { current: true, seatVersion: 1 } });
    const view = render(page());
    await waitFor(() => expect(loadCredentials('room-1')?.seatVersion).toBe(1));
    expect(view.queryByTestId('seat-moved-notice')).toBeNull();
    expect(loadCredentials('room-1')?.credential).toBe('old-cred');
  });

  it('shows the notice on a reload with a dead credential, without moving', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockImplementation(async () => room(1));
    mockCheck.mockResolvedValue({ ok: true, value: { current: false, seatVersion: 1 } });
    mockMine.mockResolvedValue({ ok: true, value: { ...mySeat, seatVersion: 1, connected: false } });
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('seat-moved-notice')).toBeTruthy());
    await flush();
    expect(mockMove).not.toHaveBeenCalled();
    expect(mockMine).not.toHaveBeenCalled();
    expect(loadCredentials('room-1')).toBeNull();
  });

  it('keeps a newer credential another tab stored while the check was out', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockImplementation(async () => room(0));
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('board').textContent).toBe('1:old-cred'));
    let answer!: (value: unknown) => void;
    mockCheck.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    mockGetMatch.mockImplementation(async () => room(1));
    await act(() => mockPollMatch());
    await waitFor(() => expect(mockCheck).toHaveBeenCalled());
    saveCredentials({ ...oldSeat, credential: 'tab-two-cred', seatVersion: 1 });
    await act(async () => { answer({ ok: true, value: { current: false, seatVersion: 1 } }); });
    await flush();
    expect(loadCredentials('room-1')?.credential).toBe('tab-two-cred');
    expect(view.queryByTestId('seat-moved-notice')).toBeNull();
    expect(isSeatMovedAway('room-1')).toBe(false);
  });

  it('a second tab sees the notice once the first tab left the mark', async () => {
    saveCredentials(oldSeat);
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('board').textContent).toBe('1:old-cred'));
    // The first tab found the seat gone: the mark first, then the credential.
    markSeatMovedAway('room-1');
    localStorage.removeItem('open-star-ter-village.match-credentials.room-1');
    await act(() => mockPollMatch());
    await waitFor(() => expect(view.getByTestId('seat-moved-notice')).toBeTruthy());
    expect(mockMove).not.toHaveBeenCalled();
  });
});

describe('a seat that moved and was then promoted to host', () => {
  const promotedRoom = (): LobbyMatch => room(0, {
    players: [
      { id: 0, name: 'Bob', data: { promotedFromSeat: '1' } },
      { id: 1 },
      { id: 2, name: 'Carol' },
    ] as LobbyMatch['players'],
  });

  it('shows the notice on load and on polls when neither seat accepts the old credential', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockImplementation(async () => promotedRoom());
    mockCheck.mockResolvedValue({ ok: true, value: { current: false, seatVersion: 1 } });
    const view = render(page());
    await waitFor(() => expect(view.getByTestId('seat-moved-notice')).toBeTruthy());
    expect(mockCheck).toHaveBeenCalledWith('room-1', '0', 'old-cred');
    expect(loadCredentials('room-1')).toBeNull();
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('keeps the credential of whoever sits in the vacated seat', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockResolvedValue({
      ...promotedRoom(),
      players: [
        { id: 0, name: 'Dave', data: { promotedFromSeat: '1' } },
        { id: 1, name: 'Bob' },
        { id: 2, name: 'Carol' },
      ],
    });
    mockCheck.mockImplementation(async (_match: string, seat: string) => ({ ok: true, value: { current: seat === '1', seatVersion: 0 } }));
    const view = render(page());
    await view.findByTestId('seat-grid');
    await act(() => mockPollMatch());
    await flush();
    expect(loadCredentials('room-1')?.credential).toBe('old-cred');
    expect(view.queryByTestId('seat-moved-notice')).toBeNull();
    // Decided once, not on every poll (the limit is 30 a minute).
    const calls = mockCheck.mock.calls.length;
    await act(() => mockPollMatch());
    await act(() => mockPollMatch());
    expect(mockCheck).toHaveBeenCalledTimes(calls);
  });

  it('checks again after a check that failed', async () => {
    saveCredentials(oldSeat);
    mockGetMatch.mockImplementation(async () => promotedRoom());
    mockCheck.mockResolvedValue({ ok: false, reason: 'limited' });
    const view = render(page());
    await view.findByTestId('seat-grid');
    await act(() => mockPollMatch());
    await flush();
    expect(loadCredentials('room-1')?.credential).toBe('old-cred');

    mockCheck.mockResolvedValue({ ok: true, value: { current: false, seatVersion: 1 } });
    await act(() => mockPollMatch());
    await waitFor(() => expect(view.getByTestId('seat-moved-notice')).toBeTruthy());
  });

  it('checks a kept credential again once the vacated seat itself moves', async () => {
    saveCredentials(oldSeat);
    const reseated = (seatVersion: number): LobbyMatch => room(0, {
      players: [
        { id: 0, name: 'Dave', data: { promotedFromSeat: '1' } },
        { id: 1, name: 'Bob', seatVersion },
        { id: 2, name: 'Carol' },
      ] as LobbyMatch['players'],
    });
    mockGetMatch.mockImplementation(async () => reseated(0));
    mockCheck.mockImplementation(async (_match: string, seat: string) => ({ ok: true, value: { current: seat === '1', seatVersion: 0 } }));
    const view = render(page());
    await view.findByTestId('seat-grid');
    await act(() => mockPollMatch());
    await flush();

    mockGetMatch.mockImplementation(async () => reseated(1));
    mockCheck.mockResolvedValue({ ok: true, value: { current: false, seatVersion: 1 } });
    await act(() => mockPollMatch());
    await waitFor(() => expect(view.getByTestId('seat-moved-notice')).toBeTruthy());
    expect(loadCredentials('room-1')).toBeNull();
  });
});

it('taking a seat on purpose forgets the moved-away mark, so the new seat is kept', async () => {
  markSeatMovedAway('room-1');
  saveCredentials({ ...oldSeat, credential: 'fresh-cred' });
  expect(isSeatMovedAway('room-1')).toBe(false);
  mockGetMatch.mockImplementation(async () => room(0));
  const view = render(page());
  await waitFor(() => expect(view.getByTestId('board').textContent).toBe('1:fresh-cred'));
  await act(() => mockPollMatch());
  expect(loadCredentials('room-1')?.credential).toBe('fresh-cred');
  expect(view.queryByTestId('seat-moved-notice')).toBeNull();
});
