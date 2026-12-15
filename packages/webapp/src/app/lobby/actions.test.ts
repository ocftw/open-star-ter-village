import { lobbyClient } from '@/lib/lobbyClient';
import { createRoom, getLobbyStatus, joinRoom, recoverSeat, toVisibleMatch, type LobbyMatch } from './actions';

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
    const recovered = await joinRoom('room-1', 'Edited name', '1', undefined, true);

    expect(tokenRequest.mock.calls.map(([url]) => url)).toEqual(['/api/game-token', '/api/game-token']);
    expect(join.mock.calls[0][3]).toEqual({ headers: { Authorization: 'Bearer member-fixture' } });
    expect(join.mock.calls[0][2]).toMatchObject({ playerName: 'Member', joinRequestID: expect.any(String) });
    expect(join.mock.calls[1][2]).toEqual(join.mock.calls[0][2]);
    expect(recovered.playerName).toBe('Member');
    expect(slots.size).toBe(0);
  });

  it('recovers a seat only as a replay of the pending request, marked so the server never takes a new seat', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ token: 'member-fixture' }));
    const join = jest.spyOn(lobbyClient, 'joinMatch').mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ playerID: '1', playerCredentials: 'fixture' });
    await expect(recoverSeat('room-1', '1')).rejects.toThrow('No pending join to recover');
    expect(join).not.toHaveBeenCalled();

    await expect(joinRoom('room-1', 'Member', '1', undefined, true)).rejects.toThrow('response lost');
    await expect(recoverSeat('room-1', '1')).resolves.toMatchObject({ playerID: '1', playerName: 'Member' });
    expect(join.mock.calls[1][2]).toEqual(join.mock.calls[0][2]);
    expect(join.mock.calls[1][3]).toEqual({
      headers: { Authorization: 'Bearer member-fixture', 'X-OSV-Seat-Recovery': '1' },
    });
    expect(slots.size).toBe(0);
  });

  it('replays the host seat join with the original name and room after a lost response', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ token: 'member-fixture' }));
    const create = jest.spyOn(lobbyClient, 'createMatch').mockResolvedValue({ matchID: 'room-1' });
    const join = jest.spyOn(lobbyClient, 'joinMatch').mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ playerID: '0', playerCredentials: 'fixture' });
    await expect(createRoom('Original host', 3, true)).rejects.toMatchObject({ matchID: 'room-1' });
    await expect(createRoom('Edited host', 3, true, 'room-1')).resolves.toMatchObject({
      matchID: 'room-1', playerName: 'Original host',
    });
    expect(join.mock.calls[1][2]).toEqual(join.mock.calls[0][2]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('requests a guest-hosted-only join without a bearer when token issuance fails', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    const join = jest.spyOn(lobbyClient, 'joinMatch').mockResolvedValue({ playerID: '1', playerCredentials: 'fixture' });
    await joinRoom('room-1', 'Member', '1', undefined, true);
    expect(join.mock.calls[0][3]).toEqual({ headers: { 'X-OSV-Guest-Join': '1' } });
    expect(join.mock.calls[0][2].joinRequestID).toBeUndefined();
    expect(slots.size).toBe(0);
  });
});
