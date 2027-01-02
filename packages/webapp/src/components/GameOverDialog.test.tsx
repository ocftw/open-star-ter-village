/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { GameOverDialog } from './BoardGame';
import { GameContext } from '@/components/GameContextHelpers';
import { GameMemberProvider } from '@/components/members/GameMemberContext';

const pushMock = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

const playAgainMock = jest.fn();
jest.mock('@/lib/lobbyClient', () => ({
  GAME_NAME: 'OpenStarTerVillage',
  GAME_SERVER_URL: 'http://localhost:3001',
  lobbyClient: { playAgain: (...args: unknown[]) => playAgainMock(...args) },
}));

const joinRoomMock = jest.fn();
const getMatchMock = jest.fn();
jest.mock('@/app/lobby/actions', () => ({
  hasPlayerName: (player: { name?: string }) => Boolean(player.name),
  hasHostStarted: (match: { players: { id: number; data?: { started?: boolean } }[] }) =>
    Boolean(match.players.find(player => player.id === 0)?.data?.started),
  joinRoom: (...args: unknown[]) => joinRoomMock(...args),
  getMatch: (...args: unknown[]) => getMatchMock(...args),
  getPromotedCredentials: jest.fn().mockResolvedValue(null),
  getLobbyErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

jest.mock('@/lib/matchPersistence', () => ({
  fetchEndGameUnsaved: jest.fn().mockResolvedValue(false),
  declineRematch: jest.fn().mockResolvedValue(undefined),
}));

const CREDS_KEY = 'open-star-ter-village.match-credentials.room-1';

const makeContext = (overrides?: {
  isMultiplayer?: boolean; gameover?: unknown; playerID?: string | null; scoreBoard?: Record<string, number>;
}) =>
  ({
    G: { table: { scoreBoard: overrides?.scoreBoard ?? { '0': 12, '1': 9, '2': 12 } } },
    ctx: { gameover: overrides && 'gameover' in overrides ? overrides.gameover : { winners: ['0', '2'] } },
    playerID: overrides?.playerID === undefined ? '0' : overrides.playerID,
    matchID: 'room-1',
    isMultiplayer: overrides?.isMultiplayer ?? true,
    matchData: [
      { id: 0, name: 'Alice' },
      { id: 1, name: 'Bob' },
      { id: 2, name: 'Carol' },
    ],
  }) as unknown as GameContext;

describe('GameOverDialog (#419 end-game modal)', () => {
  beforeEach(() => {
    localStorage.clear();
    pushMock.mockReset();
    playAgainMock.mockReset();
    joinRoomMock.mockReset();
    getMatchMock.mockReset();
    getMatchMock.mockResolvedValue({ players: [] });
  });

  it('shows the tie winners and the full VP ranking', () => {
    const { getByText, getAllByText } = render(
      <GameOverDialog gameContext={makeContext()} open onClose={jest.fn()} />,
    );
    expect(getByText(/平手：Alice、Carol/)).toBeTruthy();
    expect(getAllByText('12 VP')).toHaveLength(2);
    expect(getByText('9 VP')).toBeTruthy();
  });

  it('uses the saved public name when a finished player has left', () => {
    const context = makeContext({ gameover: { winners: ['1'] }, scoreBoard: { '0': 3, '1': 9, '2': 5 } });
    context.matchData = [
      { id: 0, name: 'Alice' },
      { id: 1, data: { displayName: 'Bob' } },
      { id: 2, name: 'Carol' },
    ] as never;
    const { getByText } = render(<GameOverDialog gameContext={context} open onClose={jest.fn()} />);

    expect(getByText(/Bob 獲勝/)).toBeTruthy();
  });

  it.each([[null], [false], [{ winners: 'nobody' }], [{}]])(
    'names the winners from the scoreboard when gameover is %p',
    (gameover) => {
      const { getByText } = render(
        <GameOverDialog gameContext={makeContext({ gameover })} open onClose={jest.fn()} />,
      );
      expect(getByText(/平手：Alice、Carol/)).toBeTruthy();
    },
  );

  it('shows a seat whose name is not a string as the fallback name', () => {
    const context = makeContext();
    context.matchData = [
      { id: 0, name: { nested: true } },
      { id: 1, name: 'Bob' },
      { id: 2, name: 'Carol' },
    ] as never;
    const { getByText } = render(<GameOverDialog gameContext={context} open onClose={jest.fn()} />);
    expect(getByText(/平手：玩家 0、Carol/)).toBeTruthy();
  });

  it('offers 再玩一次 only when this browser holds seat credentials', () => {
    const noCreds = render(<GameOverDialog gameContext={makeContext()} open onClose={jest.fn()} />);
    expect(noCreds.queryByTestId('play-again')).toBeNull();
    noCreds.unmount();

    localStorage.setItem(
      CREDS_KEY,
      JSON.stringify({ matchID: 'room-1', playerID: '0', credential: 'secret', playerName: 'Alice' }),
    );
    const withCreds = render(<GameOverDialog gameContext={makeContext()} open onClose={jest.fn()} />);
    expect(withCreds.getByTestId('play-again')).toBeTruthy();
  });

  it('再玩一次 runs playAgain → joins the next match → navigates to it', async () => {
    localStorage.setItem(
      CREDS_KEY,
      JSON.stringify({ matchID: 'room-1', playerID: '0', credential: 'secret', playerName: 'Alice' }),
    );
    playAgainMock.mockResolvedValue({ nextMatchID: 'room-2' });
    joinRoomMock.mockResolvedValue({
      matchID: 'room-2',
      playerID: '1',
      credential: 'next-secret',
      playerName: 'Alice',
    });

    const { getByTestId } = render(
      <GameOverDialog gameContext={makeContext()} open onClose={jest.fn()} />,
    );
    fireEvent.click(getByTestId('play-again'));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/game/room-2'));
    expect(playAgainMock).toHaveBeenCalledWith('OpenStarTerVillage', 'room-1', {
      playerID: '0',
      credentials: 'secret',
    });
    expect(joinRoomMock).toHaveBeenCalledWith('room-2', 'Alice', '0', 'secret');
    // Fresh credentials for the next room are persisted for re-entry.
    expect(localStorage.getItem('open-star-ter-village.match-credentials.room-2')).toContain('next-secret');
  });

  it('holds 再玩一次 while the sign-in cannot be checked, never rejoining as a guest', async () => {
    localStorage.setItem(
      CREDS_KEY,
      JSON.stringify({ matchID: 'room-1', playerID: '1', credential: 'secret', playerName: 'Bob' }),
    );
    const { getByTestId, getByText } = render(
      <GameMemberProvider value={{ available: false, sessionUnavailable: true }}>
        <GameOverDialog gameContext={makeContext({ playerID: '1' })} open onClose={jest.fn()} />
      </GameMemberProvider>,
    );
    fireEvent.click(getByTestId('play-again'));

    await waitFor(() => expect(getByText(/We could not check your sign-in/)).toBeTruthy());
    expect(playAgainMock).not.toHaveBeenCalled();
    expect(joinRoomMock).not.toHaveBeenCalled();
  });

  it('a failed rematch shows the error and stays on the result', async () => {
    localStorage.setItem(
      CREDS_KEY,
      JSON.stringify({ matchID: 'room-1', playerID: '0', credential: 'secret', playerName: 'Alice' }),
    );
    playAgainMock.mockRejectedValue(new Error('boom'));

    const { getByTestId, getByRole } = render(
      <GameOverDialog gameContext={makeContext()} open onClose={jest.fn()} />,
    );
    fireEvent.click(getByTestId('play-again'));
    await waitFor(() => expect(getByRole('alert')).toBeTruthy());
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('closing keeps access to the final board via onClose', () => {
    const onClose = jest.fn();
    const { getByText } = render(
      <GameOverDialog gameContext={makeContext()} open onClose={onClose} />,
    );
    fireEvent.click(getByText(/關閉，查看最終盤面/));
    expect(onClose).toHaveBeenCalled();
  });

  it('offers the project catalog after the game in a new tab', () => {
    const { getByTestId } = render(
      <GameOverDialog gameContext={makeContext()} open onClose={jest.fn()} />,
    );
    const link = getByTestId('project-catalog-game_over');

    expect(link.getAttribute('href')).toBe(
      'https://openstartervillage.ocf.tw/cards',
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});


describe('rematch invitation (#459)', () => {
  beforeEach(() => {
    localStorage.clear();
    pushMock.mockReset();
    playAgainMock.mockReset();
    joinRoomMock.mockReset();
    getMatchMock.mockReset();
    localStorage.setItem(CREDS_KEY, JSON.stringify({matchID:'room-1', playerID:'0', credential:'secret', playerName:'Alice'}));
    getMatchMock.mockResolvedValue({nextMatchID:'room-2', players:[]});
  });

  it('notifies a player who closed the results, and recovers after refresh', async () => {
    const first = render(<GameOverDialog gameContext={makeContext()} open={false} onClose={jest.fn()} />);
    await waitFor(() => expect(first.getByTestId('rematch-invitation')).toBeTruthy());
    expect(first.getByTestId('play-again').textContent).toContain('加入下一局');
    first.unmount();
    const refreshed = render(<GameOverDialog gameContext={makeContext()} open={false} onClose={jest.fn()} />);
    await waitFor(() => expect(refreshed.getByTestId('rematch-invitation')).toBeTruthy());
  });

  it('dismisses the invitation without navigating or reopening for the same next match', async () => {
    jest.useFakeTimers();
    try {
      const onClose = jest.fn();
      const view = render(<GameOverDialog gameContext={makeContext()} open={false} onClose={onClose} />);
      await act(async () => {});
      fireEvent.click(view.getByText(/關閉，查看最終盤面/));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(view.queryByTestId('rematch-invitation')).toBeNull();
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(view.queryByTestId('rematch-invitation')).toBeNull();
      expect(pushMock).not.toHaveBeenCalled();
      expect(joinRoomMock).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it('joins the shared next game from the invitation', async () => {
    playAgainMock.mockResolvedValue({nextMatchID:'room-2'});
    joinRoomMock.mockResolvedValue({matchID:'room-2',playerID:'1',credential:'new-secret',playerName:'Alice'});
    const view = render(<GameOverDialog gameContext={makeContext()} open={false} onClose={jest.fn()} />);
    await waitFor(() => expect(view.getByTestId('rematch-invitation')).toBeTruthy());
    fireEvent.click(view.getByTestId('play-again'));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/game/room-2'));
    expect(joinRoomMock).toHaveBeenCalledWith('room-2', 'Alice', '0', 'secret');
  });

  it('returns to an already joined next room without claiming another seat', async () => {
    localStorage.setItem('open-star-ter-village.match-credentials.room-2', JSON.stringify({matchID:'room-2',playerID:'1',credential:'new-secret',playerName:'Alice'}));
    playAgainMock.mockResolvedValue({nextMatchID:'room-2'});
    getMatchMock.mockImplementation(async id => id === 'room-1' ? {nextMatchID:'room-2',players:[]} : {players:[{id:1,name:'Alice'}]});
    const view = render(<GameOverDialog gameContext={makeContext()} open={false} onClose={jest.fn()} />);
    await waitFor(() => expect(view.getByTestId('rematch-invitation')).toBeTruthy());
    fireEvent.click(view.getByTestId('play-again'));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/game/room-2'));
    expect(joinRoomMock).not.toHaveBeenCalled();
  });
});

describe('observer 繼續觀戰 (#373)', () => {
  const observer = () => makeContext({ playerID: null });
  const watchButton = (view: ReturnType<typeof render>) => view.getByTestId('observer-watch');
  const noNextRoom = () => getMatchMock.mockResolvedValue({ players: [] });
  const nextRoom = (players: unknown[]) => getMatchMock.mockImplementation(async (id: string) =>
    id === 'room-1' ? { nextMatchID: 'room-2', players: [] } : { players });
  const nextRoomOpenedBy = (host?: string) => nextRoom([{ id: 0, name: host }, { id: 1 }, { id: 2 }]);
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    pushMock.mockReset();
    joinRoomMock.mockReset();
    getMatchMock.mockReset();
  });

  it('replaces 再玩一次 with 繼續觀戰 next to 回大廳', async () => {
    noNextRoom();
    const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(getMatchMock).toHaveBeenCalledWith('room-1'));
    expect(view.queryByTestId('play-again')).toBeNull();
    expect(watchButton(view).textContent).toContain('繼續觀戰');
    expect(watchButton(view).getAttribute('aria-pressed')).toBe('false');
    expect(view.getByRole('button', { name: /回大廳/ })).toBeTruthy();
  });

  it('stays armed and shows the waiting state until the next room opens, then moves in as an observer', async () => {
    jest.useFakeTimers();
    try {
      noNextRoom();
      const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
      await act(async () => {});
      fireEvent.click(watchButton(view));
      expect(watchButton(view).getAttribute('aria-pressed')).toBe('true');
      expect(watchButton(view).className).toContain('armed');
      expect(view.getByTestId('observer-waiting').textContent).toContain('等待玩家開啟下一局房間');
      await act(async () => { await jest.advanceTimersByTimeAsync(3_000); });
      expect(view.getByTestId('observer-waiting').textContent).toContain('等待玩家開啟下一局房間');
      expect(pushMock).not.toHaveBeenCalled();

      nextRoomOpenedBy('Alice');
      await act(async () => { await jest.advanceTimersByTimeAsync(3_000); });
      expect(pushMock).toHaveBeenCalledWith('/game/room-2');
      expect(joinRoomMock).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays armed across a remount or refresh of the results', async () => {
    noNextRoom();
    const first = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    fireEvent.click(watchButton(first));
    first.unmount();
    const refreshed = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(watchButton(refreshed).getAttribute('aria-pressed')).toBe('true'));
    expect(refreshed.getByTestId('observer-waiting').textContent).toContain('等待玩家開啟下一局房間');
  });

  it('can be disarmed before the next room opens', async () => {
    noNextRoom();
    const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    fireEvent.click(watchButton(view));
    fireEvent.click(watchButton(view));
    expect(watchButton(view).getAttribute('aria-pressed')).toBe('false');
    expect(view.queryByTestId('observer-waiting')).toBeNull();
  });

  it('turns into 加入觀戰 when the next room opens without being armed, and moves in on click', async () => {
    nextRoomOpenedBy('Alice');
    const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(watchButton(view).textContent).toContain('加入觀戰'));
    expect(view.getByTestId('rematch-invitation').textContent).toContain('可以加入觀戰了');
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.click(watchButton(view));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/game/room-2'));
    expect(joinRoomMock).not.toHaveBeenCalled();
  });

  it('re-checks the next room on 加入觀戰 and stays when it was deleted since the last poll', async () => {
    nextRoomOpenedBy('Alice');
    const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(watchButton(view).textContent).toContain('加入觀戰'));
    getMatchMock.mockImplementation(async (id: string) => {
      if (id === 'room-1') return { nextMatchID: 'room-2', players: [] };
      throw new Error('Match room-2 not found');
    });
    fireEvent.click(watchButton(view));
    await waitFor(() => expect(watchButton(view).textContent).toContain('繼續觀戰'));
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('drops the armed 繼續觀戰 when leaving for the lobby', async () => {
    noNextRoom();
    const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    fireEvent.click(watchButton(view));
    expect(sessionStorage.getItem('open-star-ter-village.keep-watching.room-1')).toBe('true');
    fireEvent.click(view.getByRole('button', { name: /回大廳/ }));
    expect(pushMock).toHaveBeenCalledWith('/lobby');
    expect(sessionStorage.getItem('open-star-ter-village.keep-watching.room-1')).toBeNull();
  });

  it('waits until the player who opened the next room holds its host seat', async () => {
    nextRoomOpenedBy(undefined);
    const view = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    fireEvent.click(watchButton(view));
    await waitFor(() => expect(getMatchMock).toHaveBeenCalledWith('room-2'));
    expect(view.getByTestId('observer-waiting')).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('still offers a next game that already started, but not a terminated or deleted one', async () => {
    nextRoom([{ id: 0, name: 'Alice', data: { started: true } }, { id: 1, name: 'Bob' }, { id: 2, name: 'Carol' }]);
    const started = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(watchButton(started).textContent).toContain('加入觀戰'));
    started.unmount();

    nextRoom([{ id: 0, name: 'Alice', data: { started: true } }, { id: 1 }, { id: 2, name: 'Carol' }]);
    const terminated = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(getMatchMock).toHaveBeenCalledWith('room-2'));
    expect(watchButton(terminated).textContent).toContain('繼續觀戰');
    terminated.unmount();

    getMatchMock.mockReset();
    getMatchMock.mockImplementation(async (id: string) => {
      if (id === 'room-1') return { nextMatchID: 'room-2', players: [] };
      throw new Error('Match room-2 not found');
    });
    const deleted = render(<GameOverDialog gameContext={observer()} open onClose={jest.fn()} />);
    await waitFor(() => expect(getMatchMock).toHaveBeenCalledWith('room-2'));
    expect(watchButton(deleted).textContent).toContain('繼續觀戰');
  });

  it('is not offered in local / hot-seat games', () => {
    const view = render(
      <GameOverDialog gameContext={makeContext({ playerID: null, isMultiplayer: false })} open onClose={jest.fn()} />,
    );
    expect(view.queryByTestId('observer-watch')).toBeNull();
  });
});
