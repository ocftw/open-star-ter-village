import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Game } from 'boardgame.io';
import { Origins, Server } from 'boardgame.io/server';
import packageJson from '../../package.json';
import { hostIdentityMiddleware } from './persistence/hostToken';
import { createPersistence, type Persistence } from './persistence';
import { type MemberStoreOptions, runMatchList, type SummarizeResult } from './persistence/memberStore';
import { acceptHashedCredentials } from './persistence/seatCredential';
import { shutdownGracefully } from './persistence/shutdown';
import { registerLobbyUpdates } from './lobbyUpdates';
import { createRematchRules, runsBehindFlyProxy } from './rematch';

export interface GameServerOptions {
  games: Game[];
  port: number;
  origins: string[];
  env?: Record<string, string | undefined>;
  /** Test seam for store timings and fault injection. */
  storeOverrides?: Partial<MemberStoreOptions>;
  /** Makes the result kept for a finished member match; see `MemberStoreOptions.summarizeResult`. */
  summarizeResult?: SummarizeResult;
  rematchHostGraceMs?: number;
  callback?: () => void;
}

export interface RunningGameServer {
  server: ReturnType<typeof Server>;
  persistence: Persistence;
  port: number;
  /** Graceful stop: no new connections, finish moves and writes. True when nothing was left unsaved. */
  stop(timeoutMs?: number): Promise<boolean>;
}

/** End-game persistence status for one match; polled by the 遊戲結束 dialog. */
export interface MatchPersistenceStatus {
  endGameUnsaved: boolean;
}

const INVALID_CREDENTIALS_MESSAGE = '座位憑證無效 · Invalid seat credential';

/**
 * boardgame.io answers a wrong credential with `Invalid credentials <what was
 * sent>`, and the lobby page shows that text. Replace it with a fixed message.
 */
export async function hideInvalidCredentials(
  ctx: { status: number; body: unknown },
  next: () => Promise<unknown>,
): Promise<void> {
  try {
    await next();
  } catch (error) {
    const { status, message } = error as { status?: number; message?: unknown };
    if (status !== 403 || typeof message !== 'string' || !message.startsWith('Invalid credentials')) throw error;
    ctx.status = 403;
    ctx.body = INVALID_CREDENTIALS_MESSAGE;
    return;
  }
  if (ctx.status === 403 && typeof ctx.body === 'string' && ctx.body.startsWith('Invalid credentials')) {
    ctx.body = INVALID_CREDENTIALS_MESSAGE;
  }
}

/**
 * boardgame.io's default check admits any request for a seat that has no
 * credentials. Once a match is over and nobody sits at it, it is watch-only:
 * no player-identity socket or credentialed route is accepted, with or
 * without credentials. Wrapped on the shared Auth instance, like the
 * stored-credential wrapper.
 */
export function refuseSeatsOfEmptyFinishedRoom(auth: {
  authenticateCredentials(args: { playerID: unknown; credentials?: unknown; metadata?: unknown }): boolean | Promise<boolean>;
}): void {
  const authenticate = auth.authenticateCredentials.bind(auth);
  auth.authenticateCredentials = (args) => {
    const metadata = args.metadata as { gameover?: unknown; players?: Record<string, { name?: unknown; credentials?: unknown } | undefined> } | undefined;
    if (metadata && metadata.gameover !== undefined &&
        !Object.values(metadata.players ?? {}).some((player) => player?.name || player?.credentials)) return false;
    return authenticate(args);
  };
}

export async function startGameServer(options: GameServerOptions): Promise<RunningGameServer> {
  const env = options.env ?? process.env;
  const persistence = createPersistence(env, { summarizeResult: options.summarizeResult, ...options.storeOverrides });
  const gameName = options.games[0]?.name;

  const server = Server({
    games: options.games,
    ...(persistence.store ? { db: persistence.store } : {}),
    transport: persistence.transport,
    origins: [
      ...options.origins,
      // Allow localhost to connect, except when NODE_ENV is 'production'.
      Origins.LOCALHOST_IN_DEVELOPMENT,
    ],
  });

  server.app.use(hostIdentityMiddleware(persistence.hostTokenSecret));
  server.app.use(hideInvalidCredentials);

  // A restored seat holds the hash of its credential: hash what a client sends
  // before boardgame.io compares it. Wrapped on the shared Auth instance (not
  // the `authenticateCredentials` option, which would also demand credentials
  // of matches that have none). What a client sends is always plaintext, so
  // the stored hash itself is not accepted as a credential.
  acceptHashedCredentials(server.auth as Parameters<typeof acceptHashedCredentials>[0]);

  refuseSeatsOfEmptyFinishedRoom(server.auth as Parameters<typeof refuseSeatsOfEmptyFinishedRoom>[0]);

  // Member seat joins commit in their own transaction instead of through the
  // setMetadata that the lobby updates wrap, so the rules publish them. Bound
  // late: the lobby updates must wrap storage after the rules do, so closing
  // them restores the rules' createMatch wrapper rather than dropping it.
  let notifyLobby = () => {};

  // boardgame.io's playAgain read-check-create-write is not atomic. The
  // rematch rules serialize playAgain (so concurrent players receive the same
  // next match), joins into rematch rooms, and host declines.
  createRematchRules(server.db, {
    hostGraceMs: options.rematchHostGraceMs,
    store: persistence.store,
    trustFlyClientIp: runsBehindFlyProxy(env),
    onSeatsChanged: () => notifyLobby(),
    matchQueue: (matchID) => {
      const transport = server.transport as unknown as {
        getMatchQueue(id: string): { add<T>(task: () => Promise<T>): Promise<T> };
        releaseQueue?(id: string): void;
      };
      // No socket may ever join this match, so release the queue here too.
      return {
        add: (task) => transport.getMatchQueue(matchID).add(task).finally(() => transport.releaseQueue?.(matchID)),
      };
    },
  })
    .register(server.router as unknown as Parameters<ReturnType<typeof createRematchRules>['register']>[0]);
  const lobbyUpdates = registerLobbyUpdates(server);
  notifyLobby = lobbyUpdates.notify;

  server.router.get('/games/:name', (_ctx, next) => runMatchList(next));

  server.router.get('/games/:name/:id/persistence', (ctx) => {
    const body: MatchPersistenceStatus = { endGameUnsaved: persistence.endGameUnsaved(ctx.params.id) };
    ctx.body = body;
  });

  /**
   * A finished member match's result: names, scores and ranks only. Read from
   * memory or the database, whatever the match's age.
   */
  server.router.get('/games/:name/:id/result', async (ctx) => {
    ctx.set('Cache-Control', 'no-store');
    if (ctx.params.name !== gameName) return ctx.throw(404, 'Result not found');
    let result;
    try {
      result = await persistence.readResult(ctx.params.id);
    } catch {
      return ctx.throw(503, 'Result temporarily unavailable');
    }
    if (!result) return ctx.throw(404, 'Result not found');
    ctx.body = {
      endedAt: result.endedAt,
      winners: result.winners.map(String),
      players: result.players.map(({ playerID, nickname, score, rank }) => ({ playerID, nickname, score, rank })),
    };
  });

  server.router.get('/health', (ctx) => {
    ctx.status = 200;
    ctx.body = {
      status: 'ok',
      persistence: persistence.status(),
      uptime: process.uptime(),
      version: packageJson.version,
      gameName,
    };
  });

  const servers = await server.run({ port: options.port, callback: options.callback });
  const closeConnections = closeConnectionsWhenIdle(servers.appServer);
  const address = servers.appServer.address();
  const port = typeof address === 'object' && address ? address.port : options.port;

  let stopping: Promise<boolean> | undefined;
  const matchQueues = () =>
    Array.from((server.transport as unknown as { perMatchQueue?: Map<string, { onIdle(): Promise<void> }> })
      .perMatchQueue?.values() ?? []);
  const stop = (timeoutMs?: number) => {
    // Closing Socket.IO empties the rooms, and boardgame.io then drops their
    // move queues: take them first so queued moves still finish.
    const queuedMoves = matchQueues();
    stopping ??= shutdownGracefully({
      timeoutMs,
      stopAccepting: async () => {
        lobbyUpdates.close();
        const io = (server.app as unknown as { _io?: { close(callback?: () => void): void } })._io;
        const closed = new Promise<void>((resolve) => (io ? io.close(() => resolve()) : resolve()));
        closeConnections();
        await closed;
        server.kill(servers);
        // Let disconnect handlers enqueue their metadata writes.
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      waitForMoves: async () => {
        await Promise.all([...queuedMoves, ...matchQueues()].map((queue) => queue.onIdle()));
      },
      flushWrites: () => persistence.close(),
    });
    return stopping;
  };

  return { server, persistence, port, stop };
}

/**
 * Node's server.close() only drops keep-alive connections that are idle at that
 * moment. A connection still serving a request stays open afterwards (and can
 * carry a new one, such as a lobby event stream reconnect), and one that never
 * sent a request is not dropped at all. Either keeps close() from settling until
 * the shutdown deadline. Once the returned function runs, idle connections close
 * at once and busy ones right after their response.
 */
function closeConnectionsWhenIdle(http: HttpServer): () => void {
  const connections = new Set<Socket>();
  // Pipelined requests overlap on one socket, so count the responses still open.
  const open = new Map<Socket, number>();
  let closing = false;
  http.on('connection', (socket: Socket) => {
    connections.add(socket);
    socket.once('close', () => {
      connections.delete(socket);
      open.delete(socket);
    });
  });
  http.on('request', ({ socket }: IncomingMessage, res: ServerResponse) => {
    open.set(socket, (open.get(socket) ?? 0) + 1);
    res.once('close', () => {
      const remaining = (open.get(socket) ?? 1) - 1;
      if (remaining > 0) open.set(socket, remaining);
      else open.delete(socket);
      if (closing && remaining <= 0) socket.destroy();
    });
  });
  return () => {
    closing = true;
    connections.forEach((socket) => {
      if (!open.has(socket)) socket.destroy();
    });
  };
}

/**
 * Fly sends SIGTERM (start-production.sh forwards it to this process) and
 * kills after kill_timeout (5s by default): finish in-flight and pending
 * latest-state writes, then exit (0 when nothing was left unsaved).
 */
export function exitOnSignals(running: RunningGameServer, beforeExit: () => Promise<unknown> = async () => undefined) {
  const shutdown = async () => {
    const clean = await running.stop(4_000);
    await beforeExit().catch(() => undefined);
    process.exit(clean ? 0 : 1);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}
