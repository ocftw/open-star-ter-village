import type { Game } from 'boardgame.io';
import { Master } from 'boardgame.io/master';
import type { SocketIO } from 'boardgame.io/server';
import { MatchUnavailableError, MemberPostgresStore, type MoveWriteScope, runMoveWrites, StaleStateError } from './memberStore';
import { reportPersistenceFailure } from './report';
import { credentialMatches } from './seatCredential';
import { SafeSocketIO } from '../safeSocketIO';
import { getSafeFilterPlayerView } from '../syncFilter';

type MasterArgs = ConstructorParameters<typeof Master>;
type MasterTransport = MasterArgs[2];
type Storage = MasterArgs[1];
type Auth = MasterArgs[3];
type Broadcast = Parameters<MasterTransport['sendAll']>[0];
type SyncPayload = Omit<Extract<Parameters<MasterTransport['send']>[0], { type: 'sync' }>, 'playerID'>;
type UpdateArgs = Parameters<Master['onUpdate']>;
type Metadata = NonNullable<Awaited<ReturnType<Storage['fetch']>>['metadata']>;

/**
 * Thin Master subclass (no boardgame.io patch): stock `Master.onUpdate`
 * broadcasts the new state before it awaits storage. This subclass holds the
 * broadcast until the storage write attempt has settled, then publishes it.
 *
 * - Transient write failure: the store resolves (memory keeps the move), so
 *   the move is published and play goes on (DB-C7, DB-C8).
 * - Hard `_stateID` reject: the held broadcast is dropped, never published as
 *   success; the moving client gets an authoritative `sync` to reconcile, and
 *   the reject is logged and reported without seat credentials (DB-P9).
 * - Slow database: the store stops waiting after its move deadline, so the
 *   move is published while the write is still pending. If that write is
 *   later rejected as stale, the store has evicted the match; every client
 *   of the match gets an authoritative `sync` reloaded from PostgreSQL. If
 *   that reload fails, it is retried with backoff and on the match's next
 *   update until a sync is sent.
 */
const lateWrites = new WeakSet<Promise<void>>();

/**
 * Timed retries of a failed resync; afterwards only the match's next update
 * retries. `moveWaitMs` bounds how long a move waits for a pending resync.
 */
export const RESYNC_RETRY = { firstMs: 250, maxMs: 30_000, timedTries: 10, moveWaitMs: 300 };

interface PendingResync {
  /** Any master of the match: `sendAll` publishes to the match channel, not one socket. */
  master: PersistentMaster;
  attempt?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  delayMs: number;
  tries: number;
}
/** Matches whose clients may still hold a state PostgreSQL rejected. */
const pendingResyncs = new Map<string, PendingResync>();

/** Test seam: whether a match still waits for a resync. */
export const hasPendingResync = (matchID: string) => pendingResyncs.has(matchID);

/** The match left memory for good (every player left): nothing is left to resync. */
function forgetResync(matchID: string): void {
  const pending = pendingResyncs.get(matchID);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingResyncs.delete(matchID);
}

export class PersistentMaster extends Master {
  private readonly outbox: { held: Broadcast[] | null };
  private readonly downstream: MasterTransport;
  /**
   * When the move reached the server. The transport queues a match's moves
   * one at a time, so the resync wait is measured from arrival, not from
   * dispatch: moves queued behind a refused one must not each wait again.
   */
  arrivedAt?: number;

  constructor(game: MasterArgs[0], storage: Storage, transport: MasterTransport, auth?: Auth) {
    const outbox: { held: Broadcast[] | null } = { held: null };
    super(game, storage, {
      send: (data) => transport.send(data),
      sendAll: (payload) => (outbox.held ? outbox.held.push(payload) : transport.sendAll(payload)),
    }, auth);
    this.outbox = outbox;
    this.downstream = transport;
  }

  async onUpdate(...args: UpdateArgs): Promise<Awaited<ReturnType<Master['onUpdate']>>> {
    const [credAction, , matchID, playerID] = args;
    // Their clients are on a rejected state, so this move would fail on its
    // state ID. The match was evicted, so the move itself (Master's fetch)
    // would also wait for the reload, and a database waking from sleep can
    // hold that for up to 30 s with every later move of the match queued
    // behind it. Give the resync a short window; past it the move is refused
    // at once and the resync carries on in the background (deduplicated, and
    // retried with backoff), sending the stored state when it lands.
    if (pendingResyncs.has(matchID) && !(await this.resyncWithin(matchID, this.windowMs()))) {
      return { error: 'match resync pending' };
    }
    const held: Broadcast[] = [];
    this.outbox.held = held;
    const writes: MoveWriteScope = { late: [] };
    let result: Awaited<ReturnType<Master['onUpdate']>>;
    try {
      result = await runMoveWrites(writes, () => super.onUpdate(...args));
    } catch (error) {
      this.outbox.held = null;
      if (!(error instanceof StaleStateError)) throw error;
      await this.rejectStale(matchID, playerID, credAction?.payload, this.windowMs());
      return { error: 'stale state rejected' };
    }
    this.outbox.held = null;
    // The write attempt has settled: publish.
    for (const payload of held) this.downstream.sendAll(payload);
    for (const write of writes.late) this.reconcileLateStale(matchID, write);
    return result;
  }

  /** What is left of this move's wait window, counted from its arrival. */
  private windowMs(): number {
    return (this.arrivedAt ?? Date.now()) + RESYNC_RETRY.moveWaitMs - Date.now();
  }

  private reconcileLateStale(matchID: string, write: Promise<void>): void {
    // setState and setMetadata share one write; resync once per write.
    if (lateWrites.has(write)) return;
    lateWrites.add(write);
    write.catch((error: unknown) => {
      if (!(error instanceof StaleStateError)) return;
      console.warn('Stale match state rejected after the move was published; resyncing clients', { matchID });
      reportPersistenceFailure('stale-state-rejected', { matchID });
      const pending = pendingResyncs.get(matchID) ?? { master: this, delayMs: RESYNC_RETRY.firstMs, tries: 0 };
      pendingResyncs.set(matchID, pending);
      void this.resync(matchID);
    });
  }

  /** Start or join the pending resync; true once it has landed within `ms`. */
  private async resyncWithin(matchID: string, ms: number): Promise<boolean> {
    if (ms <= 0) {
      // Past the move's window already: still (re)start the reload, never wait on it.
      void this.resync(matchID).catch(() => undefined);
      return !pendingResyncs.has(matchID);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
    try {
      // resync() handles its own failures; never let one reach the move.
      await Promise.race([this.resync(matchID).catch(() => undefined), deadline]);
    } finally {
      clearTimeout(timer);
    }
    return !pendingResyncs.has(matchID);
  }

  /**
   * Reload the match and send its stored state to every client. Stays pending
   * until that succeeds: a failed reload (the database is still waking) is
   * retried with backoff, and again on the match's next update.
   */
  private resync(matchID: string): Promise<void> {
    const pending = pendingResyncs.get(matchID);
    if (!pending) return Promise.resolve();
    clearTimeout(pending.timer);
    pending.timer = undefined;
    pending.attempt ??= (async () => {
      try {
        const sync = await this.authoritativeSync(matchID);
        if (pendingResyncs.get(matchID) === pending) pendingResyncs.delete(matchID);
        if (sync) this.downstream.sendAll(sync);
      } catch (error) {
        reportPersistenceFailure('stale-state-rejected', { matchID, error, sentry: pending.tries === 0 });
        if (pendingResyncs.get(matchID) !== pending) return; // forgotten meanwhile (match wiped)
        pending.tries += 1;
        if (pending.tries >= RESYNC_RETRY.timedTries) return;
        const wait = pending.delayMs;
        pending.delayMs = Math.min(wait * 2, RESYNC_RETRY.maxMs);
        pending.timer = setTimeout(() => void pending.master.resync(matchID), wait);
        pending.timer.unref?.();
      } finally {
        pending.attempt = undefined;
      }
    })();
    return pending.attempt;
  }

  async onConnectionChange(
    ...args: Parameters<Master['onConnectionChange']>
  ): Promise<Awaited<ReturnType<Master['onConnectionChange']>>> {
    try {
      return await super.onConnectionChange(...args);
    } catch (error) {
      if (!(error instanceof StaleStateError)) throw error;
      reportPersistenceFailure('stale-state-rejected', { matchID: args[0] });
      return { error: 'stale state rejected' };
    }
  }

  /**
   * Send the mover the stored state. The store evicted the match on the
   * reject, so this reloads it, and a waking database can hold that reload
   * for up to 30 s. This runs inside the match queue, so it waits only for
   * the rest of the move's window: past that (or if the reload fails) the
   * match becomes a pending resync, retried in the background and sent to
   * every client when it lands, and later moves are bounded by their own
   * window instead of queueing behind this reload.
   */
  private async rejectStale(
    matchID: string, playerID: string | null | undefined, payload: { type?: unknown; credentials?: string } | undefined, waitMs: number,
  ) {
    const actionType = payload?.type;
    // Only the match ID and the move name: never the action payload, which
    // carries the seat credentials.
    console.warn('Stale match state rejected; reconciling client', {
      matchID,
      playerID,
      action: typeof actionType === 'string' ? actionType : undefined,
    });
    reportPersistenceFailure('stale-state-rejected', { matchID });
    const reload = this.reload(matchID).then((loaded) => loaded, () => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), Math.max(waitMs, 0)); });
    const landed = await Promise.race([reload, deadline]).finally(() => clearTimeout(timer));
    if (!landed) {
      // The store deduplicates concurrent reloads, so the resync joins this one.
      if (!pendingResyncs.has(matchID)) {
        pendingResyncs.set(matchID, { master: this, delayMs: RESYNC_RETRY.firstMs, tries: 0 });
      }
      void this.resync(matchID);
      return;
    }
    if (!landed.sync || playerID === undefined || playerID === null) return;
    // The reply goes to whoever sent the move, who may never have registered
    // for the seat: prove the credential they sent still owns it now.
    const credentials = payload?.credentials;
    const auth = (this as unknown as { auth?: Auth }).auth;
    const current = !auth || await auth.authenticateCredentials({
      playerID: String(playerID), credentials, metadata: landed.metadata,
    } as never);
    if (!current) return;
    this.downstream.send({ ...landed.sync, playerID: playerID as string });
  }

  /** The stored state as a `sync` payload, seat credentials stripped. */
  private async authoritativeSync(matchID: string): Promise<SyncPayload | undefined> {
    return (await this.reload(matchID)).sync;
  }

  /**
   * Reload the match and build its `sync`. The per-viewer filter only knows
   * the seat a socket registered for, so before anything is sent every
   * registered socket's credential is checked again against the reloaded
   * seats, and sockets that no longer hold one are dropped.
   */
  private async reload(matchID: string): Promise<{ sync: SyncPayload | undefined; metadata: Metadata }> {
    const { state, metadata, initialState, log } = await this.storageAPI.fetch(matchID, {
      state: true,
      metadata: true,
      initialState: true,
      log: true,
    });
    if (this.storageAPI instanceof MemberPostgresStore) await this.storageAPI.seatMoved(matchID);
    if (!state) return { sync: undefined, metadata: metadata! };
    const filteredMetadata = Object.values(metadata?.players ?? {}).map(
      ({ credentials: _credentials, ...player }) => player,
    );
    return {
      sync: { type: 'sync', args: [matchID, { state, filteredMetadata, initialState, log: log ?? [] }] },
      metadata: metadata!,
    };
  }
}

// Structural socket.io types (socket.io is boardgame.io's dependency, not ours).
type Socket = {
  id: string;
  emit(event: string, ...args: unknown[]): void;
  on(event: string, listener: (...args: never[]) => unknown): void;
  join(room: string): void;
  disconnect(close?: boolean): void;
  disconnected?: boolean;
};
type Namespace = {
  removeAllListeners(event: string): void;
  on(event: 'connection', listener: (socket: Socket) => void): void;
};
type Client = { matchID: string; playerID: string; socket: Socket; credentials: string | undefined };
type SocketIOInternals = {
  removeClient(socketID: string): void;
  addClient(client: Client, game: Game): void;
  pubSub: { publish(channel: string, payload: Broadcast): void };
  clientInfo: Map<string, Client>;
};
type InitArgs = Parameters<SocketIO['init']>;
type MatchQueue = { add<T>(task: () => Promise<T>): Promise<T> };
type TrackedQueue = MatchQueue & { size: number; pending: number; onIdle(): Promise<void> };

const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * False when any string or key in the value holds a NUL or an unpaired
 * surrogate, which PostgreSQL's jsonb rejects. Checks every field, used or not.
 */
export function storable(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return !UNSTORABLE.test(value);
  if (value === null || typeof value !== 'object') return true;
  if (depth > 64) return false;
  if (Array.isArray(value)) return value.every((child) => storable(child, depth + 1));
  return Object.entries(value).every(([key, child]) => !UNSTORABLE.test(key) && storable(child, depth + 1));
}

/**
 * Queue a move on its match's queue (concurrency one), stamping its arrival
 * before it waits there so its resync window counts from arrival.
 */
export function queueUpdate(queue: MatchQueue, master: PersistentMaster, args: UpdateArgs) {
  master.arrivedAt = Date.now();
  return queue.add(() => ignoreUnavailable(master.onUpdate(...args)));
}

function ignoreUnavailable<T>(request: Promise<T>): Promise<T | { error: 'match unavailable' }> {
  return request.catch((error: unknown) => {
    if (!(error instanceof MatchUnavailableError)) throw error;
    return { error: 'match unavailable' };
  });
}

/**
 * boardgame.io's SocketIO transport, with its per-socket handlers re-registered
 * to run {@link PersistentMaster}. Everything else (rooms, pub/sub, per-match
 * queue) is the stock transport. Mirrors boardgame.io 0.50.2's handlers.
 */
export class PersistentSocketIO extends SafeSocketIO {
  /**
   * boardgame.io drops a match's queue when its last socket leaves. Work that
   * is still running or waiting (a seat move, a connection change) would then
   * share the match with a fresh queue, and the two would run at once. Keep
   * the queue until it is idle, and drop it then only if nobody came back.
   */
  deleteMatchQueue(matchID: string): void {
    const internals = this as unknown as { perMatchQueue: Map<string, TrackedQueue>; roomInfo: Map<string, Set<string>> };
    const queue = internals.perMatchQueue.get(matchID);
    if (!queue || (queue.size === 0 && queue.pending === 0)) {
      internals.perMatchQueue.delete(matchID);
      return;
    }
    void queue.onIdle().then(() => {
      if (internals.perMatchQueue.get(matchID) !== queue || queue.size > 0 || queue.pending > 0) return;
      if (internals.roomInfo.get(matchID)?.size) return;
      internals.perMatchQueue.delete(matchID);
    });
  }

  /** Drop the match's queue once nobody is in its room and it has gone idle. */
  releaseQueue(matchID: string): void {
    const rooms = (this as unknown as { roomInfo: Map<string, Set<string>> }).roomInfo;
    if (!rooms.get(matchID)?.size) this.deleteMatchQueue(matchID);
  }

  init(app: InitArgs[0], games: InitArgs[1], origins?: InitArgs[2]): void {
    super.init(app, games, origins);
    const io = (app as unknown as { _io: { of(name: string): Namespace } })._io;
    const internals = this as unknown as SocketIOInternals;
    const db = app.context.db as Storage;
    const auth = app.context.auth as Auth;
    if (db instanceof MemberPostgresStore) {
      db.liveSeats = (matchID) => Array.from(internals.clientInfo.values())
        .filter((client) => client.matchID === matchID && client.playerID != null)
        .map(({ playerID, credentials }) => ({ playerID: String(playerID), credentials }));
      db.matchWiped = forgetResync;
      // The seat's credential was replaced: sockets still holding the old one
      // must stop receiving the seat's hand, so drop them.
      db.seatMoved = async (matchID, playerID) => {
        const { metadata } = await db.fetch(matchID, { metadata: true });
        for (const [socketID, client] of Array.from(internals.clientInfo)) {
          if (client.matchID !== matchID || client.playerID == null) continue;
          if (playerID !== undefined && String(client.playerID) !== playerID) continue;
          const current = metadata?.players[Number(client.playerID)]?.credentials;
          if (credentialMatches(client.credentials, current)) continue;
          internals.removeClient(socketID);
          client.socket.disconnect(true);
        }
      };
    }
    for (const game of games) {
      const nsp = io.of(game.name!);
      nsp.removeAllListeners('connection');
      const filterPlayerView = getSafeFilterPlayerView(game);
      const transport = (matchID: string, socket: Socket): MasterTransport => ({
        send: ({ playerID, ...data }) => {
          const { type, args } = filterPlayerView(playerID, data);
          socket.emit(type, ...args);
        },
        // Same channel name as boardgame.io's SocketIO (getPubSubChannelId).
        sendAll: (payload) => internals.pubSub.publish(`MATCH-${matchID}`, payload),
      });
      const master = (matchID: string, socket: Socket) => new PersistentMaster(game, db, transport(matchID, socket), auth);

      nsp.on('connection', (socket: Socket) => {
        socket.on('update', async (...args: UpdateArgs) => {
          const [action, stateID, matchID, playerID] = args;
          // A string PostgreSQL's jsonb cannot hold would make every later
          // write of this match fail: refuse it before it reaches state or log.
          if (!storable(action)) {
            console.warn('Rejected an action with text that cannot be stored', { matchID });
            return;
          }
          await queueUpdate(this.getMatchQueue(matchID), master(matchID, socket), [action, stateID, matchID, playerID]);
        });
        socket.on('sync', async (matchID: string, playerID: string, credentials?: string, numPlayers?: number) => {
          socket.join(matchID);
          internals.removeClient(socket.id);
          const downstream = transport(matchID, socket);
          let sentStateID: number | undefined;
          const m = new PersistentMaster(game, db, {
            ...downstream,
            send: (payload) => {
              if (payload.type === 'sync') sentStateID = payload.args[1].state._stateID;
              downstream.send(payload);
            },
          }, auth);
          const syncResponse = await ignoreUnavailable(m.onSync(matchID, playerID, credentials, numPlayers));
          if (syncResponse) return;
          // Register inside the match queue, behind any seat move, and check
          // the credential again there: a move that landed after onSync
          // validated it must not leave this socket receiving the seat.
          await this.getMatchQueue(matchID).add(async () => {
            const spectator = playerID === undefined || playerID === null;
            if (!spectator) {
              let current = false;
              try {
                const { metadata } = await db.fetch(matchID, { metadata: true });
                current = Boolean(metadata) && (!auth || await auth.authenticateCredentials({ playerID, credentials, metadata: metadata! } as never));
              } catch (error) {
                if (!(error instanceof MatchUnavailableError)) throw error;
              }
              if (!current) {
                socket.disconnect(true);
                return;
              }
            }
            if (socket.disconnected) return;
            internals.addClient({ socket, matchID, playerID, credentials }, game);
            // A move that ran after onSync read the state was broadcast before
            // this socket registered, so it never saw it: send the state again.
            const latest = await ignoreUnavailable(Promise.resolve(db.fetch(matchID, { state: true })));
            if (latest && 'state' in latest && latest.state && latest.state._stateID !== sentStateID) {
              await ignoreUnavailable(m.onSync(matchID, playerID, credentials, numPlayers));
            }
            const change = await ignoreUnavailable(m.onConnectionChange(matchID, playerID, credentials, true));
            if (change && 'error' in change && change.error === 'unauthorized') {
              internals.removeClient(socket.id);
              socket.disconnect(true);
            }
          }).finally(() => this.releaseQueue(matchID));
        });
        socket.on('disconnect', async () => {
          const client = internals.clientInfo.get(socket.id);
          internals.removeClient(socket.id);
          if (client) {
            const { matchID, playerID, credentials } = client;
            await this.getMatchQueue(matchID).add(() =>
              ignoreUnavailable(master(matchID, socket).onConnectionChange(matchID, playerID, credentials, false)))
              .finally(() => this.releaseQueue(matchID));
          }
        });
        socket.on('chat', async (matchID: string, chatMessage: Parameters<Master['onChatMessage']>[1], credentials?: string) => {
          await ignoreUnavailable(master(matchID, socket).onChatMessage(matchID, chatMessage, credentials));
        });
      });
    }
  }
}
