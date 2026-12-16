/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { GameOverDialog } from './BoardGame';
import { GameContext } from '@/components/GameContextHelpers';
import { GameMemberProvider } from '@/components/members/GameMemberContext';

// Real lobby actions: only the network edges are faked.
const pushMock = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }));

const mockLobby = { playAgain: jest.fn(), joinMatch: jest.fn(), getMatch: jest.fn() };
jest.mock('@/lib/lobbyClient', () => ({
  GAME_NAME: 'OpenStarTerVillage',
  GAME_SERVER_URL: 'http://game.test',
  get lobbyClient() { return mockLobby; },
}));
jest.mock('@/lib/getHostToken', () => ({
  hostTokenInit: async () => ({ headers: { Authorization: 'Bearer member-fixture' } }),
}));
jest.mock('@/lib/matchPersistence', () => ({
  fetchEndGameUnsaved: jest.fn().mockResolvedValue(false),
  declineRematch: jest.fn().mockResolvedValue(undefined),
}));

const REQUEST_KEY = 'open-star-ter-village.join-request.room-2.2';
const REQUEST_ID = '00000000-0000-4000-8000-0000000000c1';
const recoverURL = 'http://game.test/games/OpenStarTerVillage/room-2/recoverSeat';

const fetchMock = jest.fn();
const reply = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
});

const context = {
  G: { table: { scoreBoard: { '0': 12, '1': 9, '2': 12 } } },
  ctx: { gameover: { winners: ['2'] } },
  playerID: '2',
  matchID: 'room-1',
  isMultiplayer: true,
  matchData: [{ id: 0, name: 'Alice' }, { id: 1, name: 'Bob' }, { id: 2, name: 'Carol' }],
} as unknown as GameContext;

function clickPlayAgain() {
  const view = render(
    <GameMemberProvider value={{ available: true, nickname: 'Carol' }}>
      <GameOverDialog gameContext={context} open onClose={jest.fn()} />
    </GameMemberProvider>,
  );
  fireEvent.click(view.getByTestId('play-again'));
  return view;
}

/**
 * Review round 3 (P1): Carol asked for seat 2; the rematch seated her in the
 * host seat (the host had declined) but the response was lost. A plain join
 * replay asks for seat 2 and gets 409, which used to drop the pending request.
 */
describe('再玩一次 after a lost join response (member)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    jest.resetAllMocks();
    global.fetch = fetchMock as never;
    localStorage.setItem('open-star-ter-village.match-credentials.room-1',
      JSON.stringify({ matchID: 'room-1', playerID: '2', credential: 'old-secret', playerName: 'Carol' }));
    sessionStorage.setItem(REQUEST_KEY, REQUEST_ID);
    sessionStorage.setItem(`${REQUEST_KEY}.name`, 'Carol');
    mockLobby.playAgain.mockResolvedValue({ nextMatchID: 'room-2' });
    mockLobby.getMatch.mockResolvedValue({ players: [{ id: 0, name: 'Carol' }, { id: 1 }, { id: 2 }] });
    mockLobby.joinMatch.mockRejectedValue(new Error('HTTP status 409'));
  });

  it('recovers the seat the rematch assigned and saves its credential', async () => {
    fetchMock.mockResolvedValue(reply(200, { playerID: '0', playerCredentials: 'assigned-secret' }));
    clickPlayAgain();

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/game/room-2'));
    expect(fetchMock).toHaveBeenCalledWith(recoverURL, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ playerName: 'Carol', joinRequestID: REQUEST_ID });
    expect(mockLobby.joinMatch).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('open-star-ter-village.match-credentials.room-2')!))
      .toMatchObject({ playerID: '0', credential: 'assigned-secret' });
    expect(sessionStorage.getItem(REQUEST_KEY)).toBeNull();
  });

  it.each([
    ['409 (seat held, request does not match)', () => Promise.resolve(reply(409, { code: 'MEMBER_SEATED' }))],
    ['503', () => Promise.resolve(reply(503, 'not json'))],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 404 from a game server without the route', () => Promise.resolve(reply(404, 'not json'))],
  ])('keeps the pending request on %s and takes no new seat', async (_label, response) => {
    fetchMock.mockImplementation(response);
    const { findByRole } = clickPlayAgain();

    await findByRole('alert');
    expect(pushMock).not.toHaveBeenCalled();
    expect(mockLobby.joinMatch).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(REQUEST_KEY)).toBe(REQUEST_ID);
  });

  /**
   * Review round 5 (P2): in a guest-hosted rematch (no seat links) the join
   * that lost its response may hold seat 2 already. Joining afresh would seat
   * Carol a second time, so Play Again stops and tells her to check.
   */
  it('takes no new seat when the room cannot verify the lost join', async () => {
    fetchMock.mockResolvedValue(reply(409, { code: 'CANNOT_VERIFY_JOIN' }));
    mockLobby.getMatch.mockResolvedValue({ players: [{ id: 0 }, { id: 1 }, { id: 2, name: 'Carol' }] });
    mockLobby.joinMatch.mockResolvedValue({ playerID: '1', playerCredentials: 'second-seat' });
    const { findByRole } = clickPlayAgain();

    expect((await findByRole('alert')).textContent).toMatch(/check the seat list/);
    expect(fetchMock).toHaveBeenCalledWith(recoverURL, expect.objectContaining({ method: 'POST' }));
    expect(mockLobby.joinMatch).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(REQUEST_KEY)).toBe(REQUEST_ID);
    expect(localStorage.getItem('open-star-ter-village.match-credentials.room-2')).toBeNull();
  });

  it('joins afresh only after the server proves no join committed', async () => {
    fetchMock.mockResolvedValue(reply(404, { code: 'NO_JOIN_TO_RECOVER' }));
    mockLobby.joinMatch.mockResolvedValue({ playerID: '2', playerCredentials: 'fresh-secret' });
    clickPlayAgain();

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/game/room-2'));
    expect(mockLobby.joinMatch).toHaveBeenCalledTimes(1);
    expect(mockLobby.joinMatch.mock.calls[0][2]).toMatchObject({ playerID: '2', playerName: 'Carol' });
    // The dropped request is not replayed: the fresh join has a new request ID.
    expect(mockLobby.joinMatch.mock.calls[0][2].joinRequestID).not.toBe(REQUEST_ID);
  });
});
