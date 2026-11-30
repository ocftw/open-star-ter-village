import { lobbyClient } from '@/lib/lobbyClient';
import { getLobbyStatus, joinRoom, toVisibleMatch, type LobbyMatch } from './actions';

type LobbyPlayer = LobbyMatch['players'][number];

const makeMatch = (players: Partial<LobbyPlayer>[], extra: Partial<LobbyMatch> = {}): LobbyMatch =>
  ({
    matchID: 'room-1',
    players: players.map((player, id) => ({ id, ...player })),
    ...extra,
  } as LobbyMatch);

const startedHost = { name: 'Alice', data: { started: true } };

describe('getLobbyStatus / toVisibleMatch (#420 abandoned-match lobby filter)', () => {
  it('hides a started match with a vacated seat as Abandoned', () => {
    const match = makeMatch([startedHost, { name: 'Bob' }, {}]);
    expect(getLobbyStatus(match)).toBe('Abandoned');
    expect(toVisibleMatch(match)).toBeNull();
  });

  it('keeps a fully seated started match visible as In Progress', () => {
    const match = makeMatch([startedHost, { name: 'Bob' }, { name: 'Carol' }]);
    expect(getLobbyStatus(match)).toBe('In Progress');
    expect(toVisibleMatch(match)?.status).toBe('In Progress');
  });

  it('keeps a not-yet-started match with open seats visible as Waiting', () => {
    const match = makeMatch([{ name: 'Alice' }, {}, {}]);
    expect(getLobbyStatus(match)).toBe('Waiting');
    expect(toVisibleMatch(match)?.openSeatID).toBe('1');
  });

  it('hides a match every player has left or disconnected from', () => {
    const match = makeMatch([{ name: 'Alice', isConnected: false }, {}, {}]);
    expect(getLobbyStatus(match)).toBe('Abandoned');
    expect(toVisibleMatch(match)).toBeNull();
  });

  it('hides finished matches', () => {
    const match = makeMatch([startedHost, { name: 'Bob' }, { name: 'Carol' }], {
      gameover: { winners: ['0'] },
    });
    expect(getLobbyStatus(match)).toBe('Finished');
    expect(toVisibleMatch(match)).toBeNull();
  });
});

describe('join authentication', () => {
  const slots = new Map<string, string>();

  beforeEach(() => {
    slots.clear();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => slots.get(key) ?? null,
        setItem: (key: string, value: string) => slots.set(key, value),
        removeItem: (key: string) => slots.delete(key),
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'sessionStorage');
    jest.restoreAllMocks();
  });

  it('joins as a guest without asking for a token', async () => {
    const tokenRequest = jest.spyOn(globalThis, 'fetch');
    const join = jest.spyOn(lobbyClient, 'joinMatch').mockResolvedValue({ playerID: '1', playerCredentials: 'fixture' });
    await joinRoom('room-1', 'Guest');
    expect(tokenRequest).not.toHaveBeenCalled();
    expect(join.mock.calls[0][3]).toBeUndefined();
  });

  it('forwards a member token and reuses its request ID after a failed join', async () => {
    const tokenRequest = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ token: 'member-fixture' }));
    const join = jest.spyOn(lobbyClient, 'joinMatch').mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ playerID: '1', playerCredentials: 'fixture' });
    await expect(joinRoom('room-1', 'Member', '1', undefined, true)).rejects.toThrow('response lost');
    await joinRoom('room-1', 'Member', '1', undefined, true);

    expect(tokenRequest.mock.calls.map(([url]) => url)).toEqual(['/api/game-token', '/api/game-token']);
    expect(join.mock.calls[0][3]).toEqual({ headers: { Authorization: 'Bearer member-fixture' } });
    expect(join.mock.calls[0][2]).toMatchObject({ playerName: 'Member', joinRequestID: expect.any(String) });
    expect(join.mock.calls[1][2]).toEqual(join.mock.calls[0][2]);
    expect(slots.size).toBe(0);
  });

  it('keeps the seat open for a signed-in player when token issuance fails', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    const join = jest.spyOn(lobbyClient, 'joinMatch');
    await expect(joinRoom('room-1', 'Member', '1', undefined, true)).rejects.toThrow('Could not verify member sign-in');
    expect(join).not.toHaveBeenCalled();
  });
});
