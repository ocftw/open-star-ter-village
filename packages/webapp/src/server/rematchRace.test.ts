import type { Server as ServerTypes, State, StorageAPI } from 'boardgame.io';
import { LobbyClient } from 'boardgame.io/client';
import { Async } from 'boardgame.io/internal';
import { Server } from 'boardgame.io/server';
import { createRematchRules } from './rematch';

const GAME = 'counter';

/**
 * Every read returns its own copy, like a database, so two playAgain requests
 * that both read before either writes cannot see each other's nextMatchID.
 */
class CopyStore extends Async {
  matches = new Map<string, { state: State; initialState: State; metadata: ServerTypes.MatchData }>();
  metadataReads = new Map<string, number>();
  onRead: () => void = () => undefined;
  beforeCreate: () => Promise<void> = async () => undefined;

  async connect() {}
  async createMatch(matchID: string, { initialState, metadata }: StorageAPI.CreateMatchOpts) {
    await this.beforeCreate();
    this.matches.set(matchID, structuredClone({ state: initialState, initialState, metadata }));
  }
  async setState(matchID: string, state: State) { this.matches.get(matchID)!.state = structuredClone(state); }
  async setMetadata(matchID: string, metadata: ServerTypes.MatchData) { this.matches.get(matchID)!.metadata = structuredClone(metadata); }
  async fetch<O extends StorageAPI.FetchOpts>(matchID: string, opts: O) {
    const match = this.matches.get(matchID);
    const copy = match && structuredClone(match);
    if (opts.metadata) {
      this.metadataReads.set(matchID, (this.metadataReads.get(matchID) ?? 0) + 1);
      this.onRead();
    }
    return {
      ...(opts.state && { state: copy?.state }),
      ...(opts.metadata && { metadata: copy?.metadata }),
      ...(opts.initialState && { initialState: copy?.initialState }),
      ...(opts.log && { log: [] }),
    } as StorageAPI.FetchResult<O>;
  }
  async wipe(matchID: string) { this.matches.delete(matchID); }
  async listMatches() { return Array.from(this.matches.keys()); }
}

/**
 * Two players press Play again at once. The first create waits until the other
 * request has read the source match (stock server) or has reached the server
 * (with the rules, where it must wait its turn and will not read before the
 * first is done). No timers, and the serialized arm cannot deadlock.
 */
async function pressTogether(withRules: boolean): Promise<string[]> {
  const db = new CopyStore();
  const server = Server({ games: [{ name: GAME, setup: () => ({}) }], db, origins: [] });
  if (withRules) {
    createRematchRules(server.db as CopyStore)
      .register(server.router as unknown as Parameters<ReturnType<typeof createRematchRules>['register']>[0]);
  }
  let arrived = 0;
  let check = () => undefined as void;
  server.app.use((ctx: { path: string }, next: () => Promise<unknown>) => {
    if (ctx.path.endsWith('/playAgain')) { arrived += 1; check(); }
    return next();
  });
  const servers = await server.run({ port: 0 });
  try {
    const lobby = new LobbyClient({ server: `http://localhost:${(servers.appServer.address() as { port: number }).port}` });
    const { matchID } = await lobby.createMatch(GAME, { numPlayers: 2 });
    const seats = [];
    for (const playerID of ['0', '1']) {
      seats.push({ playerID, credentials: (await lobby.joinMatch(GAME, matchID, { playerID, playerName: `P${playerID}` })).playerCredentials });
    }
    db.metadataReads.clear();
    const together = new Promise<void>((resolve) => {
      check = () => { if (withRules ? arrived === 2 : db.metadataReads.get(matchID) === 2) resolve(); };
    });
    db.onRead = () => check();
    db.beforeCreate = () => together;
    const results = await Promise.all(seats.map((seat) => lobby.playAgain(GAME, matchID, seat)));
    return results.map(({ nextMatchID }) => nextMatchID);
  } finally {
    server.kill(servers);
  }
}

describe('two players press Play again at the same moment (END-A9)', () => {
  beforeEach(() => { for (const level of ['log', 'info', 'warn'] as const) jest.spyOn(console, level).mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it('negative control: the stock server opens two rooms', async () => {
    expect(new Set(await pressTogether(false)).size).toBe(2);
  });

  it('opens one room with the rematch rules', async () => {
    expect(new Set(await pressTogether(true)).size).toBe(1);
  });
});
