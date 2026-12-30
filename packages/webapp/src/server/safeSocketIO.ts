import type { Game } from 'boardgame.io';
import { Master } from 'boardgame.io/master';
import { SocketIO } from 'boardgame.io/server';
import { getSafeFilterPlayerView } from './syncFilter';

type MasterArgs = ConstructorParameters<typeof Master>;
type MasterTransport = MasterArgs[2];
type Payload = Parameters<MasterTransport['sendAll']>[0];
type Socket = {
  id: string;
  emit(event: string, ...args: unknown[]): void;
  on(event: string, listener: (...args: never[]) => unknown): void;
  join(room: string): void;
};
type Namespace = {
  removeAllListeners(event: string): void;
  on(event: 'connection', listener: (socket: Socket) => void): void;
};
type Client = { matchID: string; playerID: string; socket: Socket; credentials: string | undefined };
type Internals = {
  removeClient(socketID: string): void;
  addClient(client: Client, game: Game): void;
  pubSub: { subscribe(channel: string, cb: (payload: Payload) => void): void; publish(channel: string, payload: Payload): void };
  roomInfo: Map<string, Set<string>>;
  clientInfo: Map<string, Client>;
  getMatchQueue(matchID: string): { add<T>(task: () => Promise<T>): Promise<T> };
};
type InitArgs = Parameters<SocketIO['init']>;

/**
 * boardgame.io's stock transport copies `initialState` into every `sync` frame
 * unfiltered (decks, hands, PRNG seed). This transport is the stock one with
 * the safe filter ({@link getSafeFilterPlayerView}) on every outgoing frame:
 * the match pub/sub broadcast and the per-socket handlers, which mirror
 * boardgame.io 0.50.2's `SocketIO.init`.
 */
export class SafeSocketIO extends SocketIO {
  constructor(...args: ConstructorParameters<typeof SocketIO>) {
    super(...args);
    // `subscribePubSubChannel` is private in boardgame.io's typings, so it cannot be overridden as a method.
    (this as unknown as { subscribePubSubChannel: SafeSocketIO['subscribeSafely'] }).subscribePubSubChannel = this.subscribeSafely;
  }

  private subscribeSafely(this: SafeSocketIO, matchID: string, game: Game): void {
    const internals = this as unknown as Internals;
    const filter = getSafeFilterPlayerView(game);
    internals.pubSub.subscribe(`MATCH-${matchID}`, (payload) => {
      internals.roomInfo.get(matchID)?.forEach((clientID) => {
        const client = internals.clientInfo.get(clientID);
        // Overlapping syncs can leave this socket in a previous match's room.
        if (!client || client.matchID !== matchID) return;
        const { type, args } = filter(client.playerID, payload);
        client.socket.emit(type, ...args);
      });
    });
  }

  init(app: InitArgs[0], games: InitArgs[1], origins?: InitArgs[2]): void {
    super.init(app, games, origins);
    const io = (app as unknown as { _io: { of(name: string): Namespace } })._io;
    const internals = this as unknown as Internals;
    for (const game of games) {
      const nsp = io.of(game.name!);
      nsp.removeAllListeners('connection');
      const filter = getSafeFilterPlayerView(game);
      const master = (matchID: string, socket: Socket) => new Master(game, app.context.db, {
        send: ({ playerID, ...data }) => {
          const { type, args } = filter(playerID, data);
          socket.emit(type, ...args);
        },
        sendAll: (payload) => internals.pubSub.publish(`MATCH-${matchID}`, payload),
      }, app.context.auth);

      nsp.on('connection', (socket: Socket) => {
        socket.on('update', async (...args: Parameters<Master['onUpdate']>) => {
          const [action, stateID, matchID, playerID] = args;
          await internals.getMatchQueue(matchID).add(() => master(matchID, socket).onUpdate(action, stateID, matchID, playerID));
        });
        socket.on('sync', async (...args: Parameters<Master['onSync']>) => {
          const [matchID, playerID, credentials] = args;
          socket.join(matchID);
          internals.removeClient(socket.id);
          const m = master(matchID, socket);
          const syncResponse = await m.onSync(...args);
          if (syncResponse && syncResponse.error === 'unauthorized') return;
          internals.addClient({ socket, matchID, playerID: playerID as string, credentials }, game);
          await m.onConnectionChange(matchID, playerID, credentials, true);
        });
        socket.on('disconnect', async () => {
          const client = internals.clientInfo.get(socket.id);
          internals.removeClient(socket.id);
          if (client) {
            const { matchID, playerID, credentials } = client;
            await master(matchID, socket).onConnectionChange(matchID, playerID, credentials, false);
          }
        });
        socket.on('chat', async (...args: Parameters<Master['onChatMessage']>) => {
          void master(args[0], socket).onChatMessage(...args);
        });
      });
    }
  }
}
