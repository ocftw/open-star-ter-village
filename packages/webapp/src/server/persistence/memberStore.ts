import { AsyncLocalStorage } from 'node:async_hooks';
import { PostgresStore } from 'bgio-postgres';
import type { LogEntry, Server, State, StorageAPI } from 'boardgame.io';
import pg from 'pg';
import type { Options } from 'sequelize';
import { GAME_VERSION } from '@/game/gameVersion';
import { type MatchResult, trustedResult } from '@/game/core/summarizeResult';
import { REMATCH, REMATCH_DECLINED, REMATCH_HOST_CHANGE, type Rematch, type RematchMetadata } from '../rematch';
import { currentHostUserId } from './hostToken';
import { type MatchesSql, type MatchWrite, SequelizeMatchesSql, type Tx } from './matchesSql';
import { reportPersistenceFailure } from './report';
import { credentialKey, credentialMatches, storedCredential } from './seatCredential';
import { SeatConflictError, SequelizeSeatsSql, type SeatsSql } from './seatsSql';

/**
 * Pool and timeouts for the game store; see `MEMBER_POOL_OPTIONS` in
 * `members/database.ts` for the 20-connection budget (this pool: 5, the
 * Next.js pool: 4, so 18 while a deploy runs two machines, leaving 2 for an
 * admin session).
 *
 * The database may be asleep (8-15 s to wake), so connecting gets 30 s, and
 * `acquire` (which in sequelize-pool includes creating the connection and its
 * session setup queries) gets a little more. Once connected, `query_timeout`
 * (armed per query on the open client) and the server-side
 * `statement_timeout` keep a stuck query short. A move waits for its write
 * for at most `moveWriteWaitMs` (see `boundedWrite`), never for a wake.
 */
export const GAME_STORE_SEQUELIZE_OPTIONS = {
  pool: { max: 5, min: 0, idle: 10_000, acquire: 35_000 },
  dialectOptions: { connectionTimeoutMillis: 30_000, statement_timeout: 5_000, query_timeout: 5_000 },
} satisfies Options;

/** A conditional write found a newer `state_id` in PostgreSQL. Never retried. */
export class StaleStateError extends Error {
  name = 'StaleStateError';
  constructor(readonly matchID: string) {
    super('Stale match state rejected');
  }
}

export class MatchUnavailableError extends Error {
  readonly status = 503;

  constructor() {
    super('Match storage temporarily unavailable');
  }
}

export type MemberStoreStatus = 'on' | 'degraded';

/**
 * Set by PersistentMaster around one gameplay update. Only inside it do
 * setState/setMetadata stop waiting for their write after `moveWriteWaitMs`;
 * a write still pending then is added to `late` so the caller can reconcile
 * clients if PostgreSQL later rejects it as stale. Lobby routes (join, leave,
 * update player, play again) and connection changes run outside this scope
 * and keep waiting for, and propagating, the write's outcome.
 */
export interface MoveWriteScope {
  late: Promise<void>[];
}
const moveWriteScope = new AsyncLocalStorage<MoveWriteScope>();
export const runMoveWrites = <T>(scope: MoveWriteScope, fn: () => Promise<T>): Promise<T> => moveWriteScope.run(scope, fn);

const seatedIds = (metadata: RematchMetadata): Set<string> =>
  new Set(Object.entries(metadata.players ?? {}).filter(([, p]) => p?.credentials).map(([id]) => id));

export type SummarizeResult = (state: State, metadata: RematchMetadata, endedAt: number) => MatchResult;

export interface MemberStoreOptions {
  databaseUrl: string;
  resumeWindowHours: number;
  /** Delays between end-game write attempts; one entry per retry. */
  endGameRetryDelaysMs?: number[];
  /** First background retry delay for an unsaved end-game state (doubles to a cap). */
  backgroundRetryMs?: number;
  backgroundRetryMaxMs?: number;
  /** Retry interval when the database is unreachable at startup. */
  reconnectMs?: number;
  /** How often stale unfinished matches are marked abandoned. */
  abandonSweepMs?: number;
  /**
   * Longest a move's setState/setMetadata waits for its database write before
   * returning; the write itself keeps running in the background.
   */
  moveWriteWaitMs?: number;
  sequelizeOptions?: Options;
  /**
   * Summarizes a finished match for `matches.result` (and the result route).
   * Without it the raw `gameover` is stored, and nothing game-specific is read.
   */
  summarizeResult?: SummarizeResult;
  /** Test seam: replace the SQL layer. */
  sql?: MatchesSql;
  /** Seat-link storage override (unit tests); defaults to the match_seats table. */
  seats?: SeatsSql;
}

interface Entry {
  /** Verified member host; undefined means guest-hosted (memory only, no row). */
  hostUserId?: string;
  state: State;
  initialState: State;
  metadata: RematchMetadata;
  log: LogEntry[];
  /** Memory is ahead of PostgreSQL: the latest-state slot still needs writing. */
  dirty: boolean;
  hasSnapshot: boolean;
  /** The latest write that landed held a finished state (`hasSnapshot` may be an older, unfinished one). */
  savedFinal?: boolean;
  /** When the game ended: the first finished state seen, the stored summary's `endedAt`, or `updated_at` of an old row. Never moves. */
  endedAt?: number;
  /** Result summary, made once when the final state first arrives. */
  summary?: MatchResult;
  /** A wipe found the final state unsaved: drop the entry as soon as it is saved. */
  removeWhenSaved?: boolean;
  /**
   * Seats left before the game ended whose link is not deleted yet. The
   * sync_match_seats trigger keeps links of finished rows, so a leave whose write
   * failed and whose next write is the final state deletes them in that write.
   */
  earlyLeavers?: Set<string>;
  /** Seats that held credentials when the metadata was last handed out, until the next setMetadata. */
  seatedAtFetch?: Set<string>;
  /** Cleared when a seat transaction succeeds, independently of snapshot writes. */
  seatWriteFailed?: boolean;
  writing?: Promise<void>;
  /** When the current write transaction started; /health degrades once it exceeds `moveWriteWaitMs`. */
  writeStartedAt?: number;
  endGameUnsaved: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryDelayMs?: number;
  /** Consecutive failed writes; mid-game failures reach Sentry once repeated. */
  failures: number;
  /** Bumped by every persist() call: tells drain() a newer snapshot arrived during a write. */
  updates: number;
}

interface GuestRowRemoval {
  /** `_stateID` of the state the guest took over; a newer row is never deleted. */
  expectedStateID: number;
  deleting?: Promise<void>;
  retryScheduled?: boolean;
}

/** A mid-game write failure is reported to Sentry when it repeats (2nd, then every 20th). */
const reportToSentry = (failures: number) => failures === 2 || (failures > 2 && failures % 20 === 0);

/** A seat a socket is synced to right now, with the credentials it presented. */
export interface LiveSeat {
  playerID: string;
  credentials: string | undefined;
}

/** `metadata.players` as written to PostgreSQL: credentials stored as hashes, memory untouched. */
function hashPlayerCredentials(players: RematchMetadata['players'] | undefined): RematchMetadata['players'] {
  return Object.fromEntries(Object.entries(players ?? {}).map(([id, player]) => [
    id,
    typeof player?.credentials === 'string' ? { ...player, credentials: storedCredential(player.credentials) } : player,
  ])) as RematchMetadata['players'];
}

function hashRematchCredentials(rematch: Rematch | undefined): Rematch | undefined {
  if (!rematch) return rematch;
  return {
    ...rematch,
    joins: rematch.joins.map((join) => typeof join.credential === 'string'
      ? { ...join, credential: storedCredential(join.credential) } : join),
  };
}

const isGameover = (state: State) => state.ctx.gameover !== undefined;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const matchListScope = new AsyncLocalStorage<true>();

/**
 * Run boardgame.io's list route. It reads each listed match in turn and fails
 * for everyone when one left memory since the list was made, so inside this
 * scope such a match reads as unlisted, which the route leaves out.
 */
export const runMatchList = <T>(route: () => Promise<T>): Promise<T> => matchListScope.run(true, route);

/**
 * Phase 1 match store: a wrapper around bgio-postgres (`StorageAPI.Async`).
 *
 * It keeps bgio-postgres's Sequelize connection and its write shape (a
 * transaction that row-locks the match and only moves `_stateID` forward) but
 * stores rows in the accepted `matches` schema and adds two rules:
 *
 * - member-only: a match created by a guest host writes no row anywhere;
 * - `_stateID` guard: a write whose state is older than the stored one throws
 *   {@link StaleStateError}; a write that skips versions is accepted.
 *
 * The working copy of each active match stays in this process so a transient
 * database failure never stops play: the move is kept, the match is marked
 * dirty, and the next update writes the latest state (one slot per match, not
 * a queue). A failed end-game write is retried, then retried in the
 * background until it lands; {@link endGameUnsaved} exposes that state.
 * There is no lease or ownership check (Phase 2 adds one in
 * {@link assertWritable}, inside the same transaction).
 */
export class MemberPostgresStore extends PostgresStore {
  private readonly sql: MatchesSql;
  /** Member seat links (#452). Only meaningful for member-hosted matches. */
  readonly seats: SeatsSql;
  private readonly entries = new Map<string, Entry>();
  private readonly restoring = new Map<string, Promise<Entry | undefined>>();
  private readonly guestRowRemovals = new Map<string, GuestRowRemoval>();
  /** Unfinished matches everyone left whose row is not marked abandoned yet: not restorable until it is. */
  private readonly abandoning = new Set<string>();
  /** The part of {@link abandoning} whose mark failed and waits for its retry. */
  private readonly abandonFailed = new Set<string>();
  /** Finished matches everyone left, by end time: watchers may still be connected when the grace period ends. */
  private readonly leftFinished = new Map<string, number>();
  /**
   * Finished rows found past their grace period, by the time SQL stops listing
   * them. They never come back, so lists skip them without a read until then.
   */
  private readonly expiredRows = new Map<string, number>();
  private readonly opts: Required<Omit<MemberStoreOptions, 'sql' | 'seats' | 'sequelizeOptions' | 'databaseUrl' | 'summarizeResult'>>;
  private readonly summarize?: SummarizeResult;
  private ready = false;
  private lastOperationFailed = false;
  private closed = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private sweep?: ReturnType<typeof setInterval>;
  /**
   * Set by the socket transport. A match reloaded while its sockets are still
   * open (a late stale rejection evicted it) keeps those seats connected.
   */
  liveSeats: (matchID: string) => LiveSeat[] = () => [];
  /**
   * Set by the socket transport: a seat's credential was replaced (the seat
   * moved to another device), so sockets still holding the old one go. With no
   * `playerID`, every seat of the match is checked.
   */
  seatMoved: (matchID: string, playerID?: string) => void | Promise<void> = () => undefined;
  /** Set by the socket transport: the match was wiped, so drop its pending resync. */
  matchWiped: (matchID: string) => void = () => undefined;
  /** Set by the socket transport: a finished match aged out of memory, so disconnect what is left of its sockets. */
  matchExpired: (matchID: string) => void = () => undefined;

  constructor(options: MemberStoreOptions) {
    super(options.databaseUrl, {
      dialect: 'postgres',
      dialectModule: pg,
      logging: false,
      ...GAME_STORE_SEQUELIZE_OPTIONS,
      ...options.sequelizeOptions,
    });
    this.sql = options.sql ?? new SequelizeMatchesSql(this.sequelize);
    this.seats = options.seats ?? new SequelizeSeatsSql(this.sequelize);
    this.summarize = options.summarizeResult;
    this.opts = {
      resumeWindowHours: options.resumeWindowHours,
      endGameRetryDelaysMs: options.endGameRetryDelaysMs ?? [250, 1_000],
      backgroundRetryMs: options.backgroundRetryMs ?? 5_000,
      backgroundRetryMaxMs: options.backgroundRetryMaxMs ?? 60_000,
      reconnectMs: options.reconnectMs ?? 10_000,
      abandonSweepMs: options.abandonSweepMs ?? 60 * 60 * 1_000,
      moveWriteWaitMs: options.moveWriteWaitMs ?? 300,
    };
  }

  // ---- lifecycle ---------------------------------------------------------

  /**
   * Run migrations and report rows this build cannot resume. Never throws: an
   * unreachable database leaves the store `degraded` and retries in the
   * background while matches play from memory.
   */
  async connect(): Promise<void> {
    try {
      await this.sql.migrate();
      this.ready = true;
      this.lastOperationFailed = false;
    } catch (error) {
      this.lastOperationFailed = true;
      reportPersistenceFailure('connect', { error });
      this.schedule(() => void this.connect(), this.opts.reconnectMs);
      return;
    }
    try {
      for (const matchID of await this.sql.listUnknownVersions(GAME_VERSION, this.opts.resumeWindowHours)) {
        reportPersistenceFailure('unknown-game-version', { matchID, level: 'warning' });
      }
    } catch (error) {
      reportPersistenceFailure('restore', { error });
    }
    await this.sweepAbandoned();
    if (!this.sweep && !this.closed) {
      this.sweep = setInterval(() => void this.sweepAbandoned(), this.opts.abandonSweepMs);
      this.sweep.unref?.();
    }
  }

  status(): MemberStoreStatus {
    if (!this.ready || this.lastOperationFailed || this.guestRowRemovals.size > 0 || this.abandonFailed.size > 0) return 'degraded';
    const overdue = Date.now() - this.opts.moveWriteWaitMs;
    for (const entry of Array.from(this.entries.values())) {
      if (entry.seatWriteFailed || (entry.hostUserId && entry.dirty)) return 'degraded';
      // drain() clears `dirty` before its SQL runs: a write past the move deadline is not landed yet.
      if (entry.writeStartedAt !== undefined && entry.writeStartedAt <= overdue) return 'degraded';
    }
    return 'on';
  }

  /** True while a member match's final state is not yet in PostgreSQL. */
  endGameUnsaved(matchID: string): boolean {
    return this.entries.get(matchID)?.endGameUnsaved ?? false;
  }

  isMemberHosted(matchID: string): boolean {
    return Boolean(this.entries.get(matchID)?.hostUserId);
  }

  hasMemberSnapshot(matchID: string): boolean {
    const entry = this.entries.get(matchID);
    return Boolean(entry?.hostUserId && entry.hasSnapshot);
  }

  /**
   * Persist the staged seat and link together. Ordinary writes queued while the
   * transaction runs drain afterwards, so they cannot overwrite the joined seat.
   */
  async saveMemberSeat(
    matchID: string, playerID: string, userID: string,
    { metadata: staged, joinRequest, keepJoinRequest }: {
      metadata?: RematchMetadata;
      joinRequest?: string;
      /** A credential replacement that is not the member's own move keeps the join request proof. */
      keepJoinRequest?: boolean;
    } = {},
  ): Promise<void> {
    const entry = this.entries.get(matchID);
    const hostChange = staged?.[REMATCH_HOST_CHANGE];
    const hostUserId = hostChange ? hostChange.userId : entry?.hostUserId;
    if (!entry || !hostUserId) throw new Error('Match is unavailable');
    if (staged) delete staged[REMATCH_HOST_CHANGE];
    while (entry.writing) await entry.writing;
    if (this.entries.get(matchID) !== entry) throw new Error('Match is unavailable');
    const joinedPlayer = staged?.players[Number(playerID)];
    const row = this.toRow(matchID, staged && joinedPlayer ? {
      ...entry,
      hostUserId,
      metadata: {
        ...entry.metadata,
        [REMATCH]: staged[REMATCH],
        players: { ...entry.metadata.players, [playerID]: joinedPlayer },
      },
    } : entry);
    // Bind the link to the credential written in this same transaction, so a
    // join replay can verify it against the seat's current credential later.
    const credential = (row.metadata as RematchMetadata).players?.[Number(playerID)]?.credentials;
    const credentialHash = credential ? credentialKey(credential) : undefined;
    entry.writeStartedAt = Date.now();
    const write = this.sql.transaction(async (tx) => {
      // Lock the match row, then read the proof before the write: the trigger
      // removes the link when the credential changes.
      await this.sql.lockStateId(tx, matchID);
      const carriedJoinRequest = keepJoinRequest ? await this.seats.joinRequestOf(tx, matchID, playerID, userID) : null;
      await this.writeRow(tx, row);
      await this.seats.link(tx, matchID, playerID, userID, { joinRequest, credentialHash, keepJoinRequest, carriedJoinRequest });
    }).finally(() => {
      entry.writeStartedAt = undefined;
    }).then(() => {
      entry.hostUserId = hostUserId;
      if (staged && joinedPlayer) {
        // Keep any connection updates received on the other seats during SQL.
        entry.metadata.players[Number(playerID)] = joinedPlayer;
        entry.metadata[REMATCH] = staged[REMATCH];
      }
      entry.hasSnapshot = true;
      entry.seatWriteFailed = false;
    }).catch((error: unknown) => {
      if (!(error instanceof SeatConflictError || error instanceof StaleStateError)) {
        entry.seatWriteFailed = true;
        reportPersistenceFailure('seat-write', { matchID, error });
      }
      throw error;
    });
    entry.writing = write.catch(() => undefined).then(() => this.drain(matchID, entry, true)).finally(() => {
      entry.writing = undefined;
    });
    await write;
  }

  hostUserId(matchID: string): string | undefined {
    return this.entries.get(matchID)?.hostUserId;
  }

  /** Member matches whose latest state is not yet persisted. */
  unsavedMatchIDs(): string[] {
    return Array.from(this.entries).filter(([, e]) => e.hostUserId && (e.dirty || e.writing)).map(([id]) => id);
  }

  /**
   * Shutdown: stop background timers, finish in-flight writes and write every
   * pending latest state once. Retry pending guest row deletions before
   * closing the pool.
   */
  async flushAndClose(): Promise<boolean> {
    this.closed = true;
    for (const timer of Array.from(this.timers)) clearTimeout(timer);
    this.timers.clear();
    if (this.sweep) clearInterval(this.sweep);
    for (const entry of Array.from(this.entries.values())) {
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    const pending = Array.from(this.entries).filter(([, e]) => e.hostUserId && (e.dirty || e.writing));
    await Promise.all([
      ...pending.map(([id]) => this.persist(id, { endGameRetries: false }).catch(() => undefined)),
      ...Array.from(this.guestRowRemovals, async ([id, removal]) => {
        await removal.deleting?.catch(() => undefined);
        if (this.guestRowRemovals.has(id)) await this.removeGuestRow(id).catch(() => undefined);
      }),
      ...Array.from(this.abandonFailed, (id) => this.markAbandoned(id)),
    ]);
    const clean = this.unsavedMatchIDs().length === 0 && this.guestRowRemovals.size === 0 && this.abandonFailed.size === 0;
    await this.sql.close().catch(() => undefined);
    return clean;
  }

  // ---- StorageAPI.Async --------------------------------------------------

  async createMatch(matchID: string, { initialState, metadata }: StorageAPI.CreateMatchOpts): Promise<void> {
    const hostUserId = currentHostUserId();
    this.entries.set(matchID, {
      hostUserId,
      state: initialState,
      initialState,
      metadata,
      log: [],
      dirty: false,
      hasSnapshot: false,
      endGameUnsaved: false,
      failures: 0,
      updates: 0,
    });
    // Guest-hosted (DB-C1): nothing is written, in any table.
    if (hostUserId) await this.persist(matchID);
  }

  async setState(matchID: string, state: State, deltalog?: LogEntry[]): Promise<void> {
    const entry = this.entries.get(matchID) ?? (await this.restore(matchID));
    if (!entry) return;
    if (state._stateID < entry.state._stateID) throw new StaleStateError(matchID);
    // boardgame.io's Master re-sends the current `_stateID` for an invalid,
    // disallowed or post-game-over move. Like bgio-postgres (which writes only
    // when the ID increases), an equal ID changes nothing: no state, no log,
    // no write. Metadata at the same ID goes through setMetadata instead.
    if (state._stateID === entry.state._stateID) return;
    // The first final state stands: a later write must not leave the kept
    // summary next to a different scoreboard.
    if (isGameover(entry.state)) return;
    entry.state = state;
    if (deltalog?.length) entry.log = [...entry.log, ...deltalog];
    this.markFinished(entry);
    await this.boundedWrite(this.persist(matchID));
  }

  async setMetadata(matchID: string, metadata: RematchMetadata): Promise<void> {
    const entry = this.entries.get(matchID) ?? (await this.restore(matchID));
    if (!entry) return;
    const hostChange = metadata[REMATCH_HOST_CHANGE];
    delete metadata[REMATCH_HOST_CHANGE];
    if (entry.hostUserId && !isGameover(entry.state)) this.noteEarlyLeavers(entry, metadata);
    entry.metadata = metadata;
    this.markFinished(entry);
    // A finished match keeps its host: a guest taking over would delete its result.
    if (hostChange && hostChange.userId !== entry.hostUserId && !isGameover(entry.state)) {
      await this.setHost(matchID, hostChange.userId);
    } else {
      await this.boundedWrite(this.persist(matchID));
      if (entry.hostUserId && isGameover(entry.state)) this.requireFinalSaved(entry);
    }
  }

  private noteEarlyLeavers(entry: Entry, next: RematchMetadata): void {
    const seated = new Set(Array.from(seatedIds(entry.metadata)).concat(Array.from(entry.seatedAtFetch ?? [])));
    entry.seatedAtFetch = undefined;
    for (const id of Array.from(seated)) {
      if (!next.players?.[Number(id)]?.credentials) (entry.earlyLeavers ??= new Set()).add(id);
    }
  }

  /**
   * First sight of a finished state: fix its end time, make the summary once,
   * and keep `metadata.gameover` equal to the state's (a playAgain that read
   * its metadata before the game ended writes it back without `gameover`).
   */
  private markFinished(entry: Entry): void {
    if (!isGameover(entry.state)) return;
    entry.metadata.gameover = entry.state.ctx.gameover;
    entry.endedAt ??= Date.now();
    if (entry.hostUserId && this.summarize) entry.summary ??= this.summarize(entry.state, entry.metadata, entry.endedAt);
  }

  /** A seat left a finished match: the leave is only done once it is in PostgreSQL. */
  private requireFinalSaved(entry: Entry): void {
    if (!moveWriteScope.getStore() && (entry.dirty || entry.writing)) throw new MatchUnavailableError();
  }

  /**
   * Keep a sleeping or slow database off the move path. boardgame.io's Master
   * awaits setState/setMetadata, and PersistentMaster holds the move's
   * broadcast until they settle, inside a per-match queue. With a warm
   * connection the write settles well within the bound, so a stale-state
   * rejection still stops the broadcast (DB-P9). Past the bound the move is
   * published from memory and the write finishes in the background, like a
   * transient failure (DB-C8); the pending write is handed to the
   * {@link MoveWriteScope} so a late stale rejection resyncs the clients.
   * Outside a gameplay update the full write is awaited.
   *
   * The scope is an AsyncLocalStorage store, so anything started inside
   * `runMoveWrites` inherits it, including work that outlives the move. A
   * write issued from such a continuation after PersistentMaster has already
   * reconciled `late` would push into a list nobody reads: a stale rejection
   * would then be swallowed without a resync. No caller does this today; a
   * new one must run outside the scope (or be awaited inside the move).
   */
  private async boundedWrite(write: Promise<void>): Promise<void> {
    const scope = moveWriteScope.getStore();
    if (!scope) return write;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<'overdue'>((resolve) => {
      timer = setTimeout(() => resolve('overdue'), this.opts.moveWriteWaitMs);
    });
    try {
      if ((await Promise.race([write, bound])) !== 'overdue') return;
    } finally {
      clearTimeout(timer);
    }
    // A rejection that lands after the bound has nobody awaiting it here.
    write.catch(() => undefined);
    scope.late.push(write);
  }

  async fetch<O extends StorageAPI.FetchOpts>(matchID: string, opts: O): Promise<StorageAPI.FetchResult<O>> {
    const listing = matchListScope.getStore() === true;
    const entry = this.entries.get(matchID) ??
      (await (listing ? this.restore(matchID).catch(() => undefined) : this.restore(matchID)));
    if (!entry && listing) return { metadata: { unlisted: true, players: {} } } as unknown as StorageAPI.FetchResult<O>;
    const result = {} as Record<string, unknown>;
    if (!entry) return result as StorageAPI.FetchResult<O>;
    if (opts.state) result.state = entry.state;
    if (opts.metadata) {
      // boardgame.io edits this very object in place (a leave clears the seat's
      // credentials) before calling setMetadata, so remember who was seated now.
      entry.seatedAtFetch ??= seatedIds(entry.metadata);
      result.metadata = entry.metadata;
    }
    if (opts.log) result.log = entry.log;
    if (opts.initialState) result.initialState = entry.initialState;
    return result as StorageAPI.FetchResult<O>;
  }

  /**
   * Every player left. An unfinished member match is dropped from memory and its
   * row marked abandoned; if that fails the leave still succeeds, and the match
   * stays unreadable while the mark is retried. A finished one keeps its row (its result stays readable),
   * and the cleared seats are written first: until that lands the entry stays in
   * memory and retries, and the leave fails with 503 so the old credentials never
   * come back after a restart.
   */
  async wipe(matchID: string): Promise<void> {
    const entry = this.entries.get(matchID);
    if (entry?.hostUserId && isGameover(entry.state)) {
      entry.removeWhenSaved = true;
      await this.persist(matchID);
      if (this.entries.get(matchID) === entry && !this.removable(entry)) {
        this.scheduleEndGameRetry(matchID, entry);
        throw new MatchUnavailableError();
      }
      this.drop(matchID, entry);
      return;
    }
    this.entries.delete(matchID);
    this.matchWiped(matchID);
    if (entry?.retryTimer) clearTimeout(entry.retryTimer);
    if (entry && !entry.hostUserId) return;
    // Until the row is marked, a read would load it back with the old credentials.
    this.abandoning.add(matchID);
    await entry?.writing?.catch(() => undefined);
    await this.markAbandoned(matchID);
  }

  private async markAbandoned(matchID: string): Promise<void> {
    try {
      // Not gated on `ready`: writes land as soon as the database is back, before the next connect.
      await this.sql.markAbandoned(matchID);
      this.lastOperationFailed = false;
      this.abandonFailed.delete(matchID);
      this.abandoning.delete(matchID);
    } catch (error) {
      this.failed('abandon', matchID, error, !this.abandonFailed.has(matchID));
      this.abandonFailed.add(matchID);
      this.schedule(() => void this.markAbandoned(matchID), this.opts.reconnectMs);
    }
  }

  /**
   * The final state and every later change are in PostgreSQL, and nothing is
   * waiting or running. A failed seat transaction does not count: it was rolled
   * back and never changed this entry.
   */
  private removable(entry: Entry): boolean {
    return Boolean(entry.hostUserId) && isGameover(entry.state) && Boolean(entry.savedFinal) &&
      !entry.dirty && !entry.writing && !entry.endGameUnsaved;
  }

  private drop(matchID: string, entry: Entry): void {
    if (this.entries.get(matchID) !== entry) return;
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    this.entries.delete(matchID);
    this.matchWiped(matchID);
    if (entry.endedAt !== undefined) this.leftFinished.set(matchID, entry.endedAt);
  }

  private get graceMs(): number {
    return this.opts.resumeWindowHours * 3_600_000;
  }

  async listMatches(opts?: StorageAPI.ListMatchesOpts): Promise<string[]> {
    const where = opts?.where ?? {};
    const ids = new Set<string>();
    const selected = ({ metadata }: Entry) => {
      if (opts?.gameName && metadata.gameName !== opts.gameName) return false;
      if (where.updatedBefore !== undefined && !(metadata.updatedAt < where.updatedBefore)) return false;
      if (where.updatedAfter !== undefined && !(metadata.updatedAt > where.updatedAfter)) return false;
      return where.isGameover === undefined || where.isGameover === (metadata.gameover !== undefined);
    };
    for (const [id, entry] of Array.from(this.entries)) if (selected(entry)) ids.add(id);
    if (this.ready) {
      try {
        const restorable = await this.sql.listRestorable({
          gameName: opts?.gameName,
          isGameover: where.isGameover,
          updatedBefore: where.updatedBefore,
          updatedAfter: where.updatedAfter,
          gameVersion: GAME_VERSION,
          resumeWindowHours: this.opts.resumeWindowHours,
        });
        // A row can age out between the list and its read: load each one here
        // and leave out what cannot be read, or the list route would fail for everyone.
        for (const id of restorable) {
          if (this.guestRowRemovals.has(id) || ids.has(id) || this.expiredRows.has(id)) continue;
          // Memory can be ahead of the row (a final write still pending), so it decides.
          try {
            const entry = this.entries.get(id) ?? (await this.restore(id));
            if (entry && selected(entry)) ids.add(id);
          } catch {
            // skipped; the next list retries it
          }
        }
      } catch (error) {
        this.failed('list', undefined, error);
      }
    }
    // A match can end or leave memory while the rows were read.
    return Array.from(ids).filter((id) => {
      const entry = this.entries.get(id);
      return entry !== undefined && selected(entry);
    });
  }

  // ---- host succession (rematch, DB-P4) -----------------------------------

  /**
   * Point a match at a new host. A member host keeps or gains a row; a guest
   * host loses it, so the member-only rule follows whoever hosts the match.
   */
  async setHost(matchID: string, hostUserId: string | undefined): Promise<void> {
    const entry = this.entries.get(matchID) ?? (await this.restore(matchID));
    if (!entry || entry.hostUserId === hostUserId) return;
    if (hostUserId) {
      const removal = this.guestRowRemovals.get(matchID);
      if (removal) {
        await removal.deleting?.catch(() => undefined);
        this.guestRowRemovals.delete(matchID);
        // The pending delete met a newer row and dropped this copy from memory.
        if (this.entries.get(matchID) !== entry) throw new StaleStateError(matchID);
      }
      entry.hostUserId = hostUserId;
      await this.persist(matchID);
      return;
    }
    entry.hostUserId = undefined;
    entry.hasSnapshot = false;
    entry.dirty = false;
    entry.endGameUnsaved = false;
    this.guestRowRemovals.set(matchID, { expectedStateID: entry.state._stateID });
    await this.removeGuestRow(matchID, entry.writing);
  }

  private removeGuestRow(matchID: string, previousWrite?: Promise<void>): Promise<void> {
    const removal = this.guestRowRemovals.get(matchID);
    if (!removal) return Promise.resolve();
    removal.deleting ??= (async () => {
      await previousWrite?.catch(() => undefined);
      try {
        await this.sql.transaction((tx) => this.deleteGuestRow(tx, matchID, removal.expectedStateID));
        this.guestRowRemovals.delete(matchID);
        this.lastOperationFailed = false;
      } catch (error) {
        if (error instanceof StaleStateError) {
          // PostgreSQL holds a newer state than the one the guest took over:
          // keep that row, drop the diverged copy (and its host change) from
          // memory, and reject like a stale state or metadata write.
          this.guestRowRemovals.delete(matchID);
          const entry = this.entries.get(matchID);
          if (entry?.retryTimer) clearTimeout(entry.retryTimer);
          this.entries.delete(matchID);
          throw error;
        }
        this.failed('set-host', matchID, error);
        if (!removal.retryScheduled && !this.closed) {
          removal.retryScheduled = true;
          this.schedule(() => {
            removal.retryScheduled = false;
            if (this.guestRowRemovals.get(matchID) === removal) void this.removeGuestRow(matchID).catch(() => undefined);
          }, this.opts.reconnectMs);
        }
      }
    })().finally(() => {
      removal.deleting = undefined;
    });
    return removal.deleting;
  }

  // ---- writes ------------------------------------------------------------

  /**
   * Write the latest in-memory state of a member match. Concurrent callers
   * share one in-flight write; anything that arrives meanwhile is folded into
   * the next write (latest wins). Transient failures resolve normally and
   * leave the match dirty; only a stale-state rejection rejects.
   */
  private persist(matchID: string, { endGameRetries = true } = {}): Promise<void> {
    const entry = this.entries.get(matchID);
    if (!entry?.hostUserId) return this.removeGuestRow(matchID);
    entry.dirty = true;
    entry.updates += 1;
    if (!entry.writing) {
      entry.writing = this.drain(matchID, entry, endGameRetries).finally(() => {
        entry.writing = undefined;
        if (entry.removeWhenSaved && this.removable(entry)) this.drop(matchID, entry);
      });
    }
    return entry.writing;
  }

  private async drain(matchID: string, entry: Entry, endGameRetries: boolean): Promise<void> {
    // Let a setState and the setMetadata issued with it land in one write.
    await Promise.resolve();
    while (entry.dirty && entry.hostUserId) {
      entry.dirty = false;
      const updatesAtStart = entry.updates;
      const row = this.toRow(matchID, entry);
      const finalState = row.is_gameover;
      // Only seats still empty in this row: someone may have taken the seat since.
      const leavers = Array.from(entry.earlyLeavers ?? []).filter((id) => !entry.metadata.players?.[Number(id)]?.credentials);
      entry.writeStartedAt = Date.now();
      try {
        await this.writeWithRetry(row, finalState && endGameRetries ? this.opts.endGameRetryDelaysMs : [], finalState ? leavers : []);
        // A non-final write lets the trigger delete the link; a final one deleted it above.
        for (const id of leavers) entry.earlyLeavers?.delete(id);
        entry.hasSnapshot = true;
        entry.savedFinal = finalState;
        this.lastOperationFailed = false;
        entry.failures = 0;
        if (finalState && entry.endGameUnsaved) {
          entry.endGameUnsaved = false;
          console.info('End-game state persisted after retry', { matchID });
        }
      } catch (error) {
        if (error instanceof StaleStateError) {
          // Memory holds a state PostgreSQL refused; reload from the database next time.
          if (entry.hostUserId) this.entries.delete(matchID);
          if (entry.retryTimer) clearTimeout(entry.retryTimer);
          throw error;
        }
        entry.dirty = true;
        entry.failures += 1;
        if (finalState) {
          entry.endGameUnsaved = true;
          this.failed('end-game-write', matchID, error);
          this.scheduleEndGameRetry(matchID, entry);
          return;
        }
        this.failed('write', matchID, error, reportToSentry(entry.failures));
        // Moves no longer wait for their write, so newer moves, a final state
        // or a lobby change may have queued behind this attempt: give that
        // newer snapshot its own attempt (and a stale rejection to its
        // caller). An unchanged snapshot waits for the next update, so a dead
        // database is never hot-looped.
        if (entry.updates === updatesAtStart) return;
      } finally {
        entry.writeStartedAt = undefined;
      }
    }
  }

  private async writeWithRetry(row: MatchWrite, retryDelaysMs: number[], leavers: string[] = []): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.sql.transaction((tx) => this.writeRow(tx, row, leavers));
        return;
      } catch (error) {
        if (error instanceof StaleStateError || attempt >= retryDelaysMs.length) throw error;
        await delay(retryDelaysMs[attempt]);
      }
    }
  }

  private async writeRow(tx: Tx, row: MatchWrite, leavers: string[] = []): Promise<void> {
    const storedStateID = await this.sql.lockStateId(tx, row.match_id);
    if (storedStateID === undefined) {
      await this.sql.insert(tx, row);
      return;
    }
    this.assertWritable(row.match_id, storedStateID, row.state_id);
    await this.sql.update(tx, row);
    if (row.is_gameover) await this.seats.unlink(tx, row.match_id, leavers);
  }

  /**
   * Guest succession delete, under the same guard as {@link writeRow}: lock
   * the row, run {@link assertWritable} against the state the guest took over,
   * then delete only a row that is not newer (`state_id <= expected`, a second
   * check in the statement itself). A missing row is already gone.
   */
  private async deleteGuestRow(tx: Tx, matchID: string, expectedStateID: number): Promise<void> {
    const storedStateID = await this.sql.lockStateId(tx, matchID);
    if (storedStateID === undefined) return;
    this.assertWritable(matchID, storedStateID, expectedStateID);
    if ((await this.sql.deleteRow(tx, matchID, expectedStateID)) === 0) throw new StaleStateError(matchID);
  }

  /**
   * The write guard, run inside every row-changing transaction (state and
   * metadata writes, guest succession deletes) after the row lock. Phase 1:
   * reject a state older than the stored one; equal (metadata-only write) and
   * newer, including skipped versions, are accepted. Phase 2 adds its owner
   * check here, in the same transaction.
   */
  protected assertWritable(matchID: string, storedStateID: number, nextStateID: number): void {
    if (storedStateID > nextStateID) throw new StaleStateError(matchID);
  }

  private toRow(matchID: string, entry: Entry): MatchWrite {
    const { state } = entry;
    this.markFinished(entry);
    return {
      match_id: matchID,
      game_name: entry.metadata.gameName,
      game_version: GAME_VERSION,
      host_user_id: entry.hostUserId!,
      // The deltalog is per-update transport data, not match state.
      state: { ...state, deltalog: undefined },
      initial_state: entry.initialState,
      log: entry.log,
      metadata: {
        ...entry.metadata,
        players: hashPlayerCredentials(entry.metadata.players),
        osvRematch: hashRematchCredentials(entry.metadata[REMATCH]),
        osvRematchDeclined: entry.metadata[REMATCH_DECLINED],
      },
      result: entry.summary ?? state.ctx.gameover ?? null,
      state_id: state._stateID,
      is_gameover: isGameover(state),
    };
  }

  private scheduleEndGameRetry(matchID: string, entry: Entry): void {
    if (this.closed || entry.retryTimer) return;
    const wait = entry.retryDelayMs ?? this.opts.backgroundRetryMs;
    entry.retryDelayMs = Math.min(wait * 2, this.opts.backgroundRetryMaxMs);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined;
      if (this.entries.get(matchID) !== entry || !(entry.endGameUnsaved || entry.removeWhenSaved)) return;
      void this.persist(matchID, { endGameRetries: false })
        .then(() => {
          if (entry.endGameUnsaved) this.scheduleEndGameRetry(matchID, entry);
          else entry.retryDelayMs = undefined;
        })
        .catch(() => undefined);
    }, wait);
    entry.retryTimer.unref?.();
  }

  // ---- restore -------------------------------------------------------------

  /** Load a member match from PostgreSQL on first use after a restart. */
  private restore(matchID: string): Promise<Entry | undefined> {
    if (this.guestRowRemovals.has(matchID) || this.abandoning.has(matchID)) return Promise.resolve(undefined);
    if (!this.ready) return Promise.reject(new MatchUnavailableError());
    const inFlight = this.restoring.get(matchID);
    if (inFlight) return inFlight;
    const loading = this.loadRow(matchID).finally(() => this.restoring.delete(matchID));
    this.restoring.set(matchID, loading);
    return loading;
  }

  private async loadRow(matchID: string): Promise<Entry | undefined> {
    let row;
    try {
      row = await this.sql.findRestorable(matchID, this.opts.resumeWindowHours);
      this.lastOperationFailed = false;
    } catch (error) {
      this.failed('restore', matchID, error);
      throw new MatchUnavailableError();
    }
    if (!row || this.abandoning.has(matchID)) return undefined;
    if (row.game_version !== GAME_VERSION) {
      // Refuse rather than run new rules on an old state shape (#446).
      reportPersistenceFailure('unknown-game-version', { matchID, level: 'warning' });
      return undefined;
    }
    const existing = this.entries.get(matchID);
    if (existing) return existing;
    const { osvRematch, osvRematchDeclined, ...metadata }: RematchMetadata & {
      osvRematch?: Rematch;
      osvRematchDeclined?: true;
    } = row.metadata as RematchMetadata;
    if (osvRematch) metadata[REMATCH] = osvRematch;
    if (osvRematchDeclined) metadata[REMATCH_DECLINED] = true;
    // After a restart nobody is connected. A reload after a late stale
    // rejection happens while the match's sockets are still open, and no
    // connection change will follow, so take the transport's live seats.
    const live = this.liveSeats(matchID);
    for (const [id, player] of Object.entries(metadata.players ?? {})) {
      // boardgame.io's credential rule: a seat without credentials admits anyone.
      const connected = live.some((seat) => seat.playerID === id && (!player.credentials || credentialMatches(seat.credentials, player.credentials)));
      if (connected || player.isConnected !== undefined) player.isConnected = connected;
    }
    const state = row.state as State;
    let summary: MatchResult | undefined;
    let endedAt: number | undefined;
    if (isGameover(state)) {
      // A summary is trusted only when it matches this row's scoreboard and is not
      // the raw `gameover` an older server stored; anything else is an old row and
      // counts from `updated_at` as read now (it is written with the next write).
      summary = this.summarize ? trustedResult(row.result, state) : undefined;
      endedAt = summary?.endedAt ?? row.updated_at ?? Date.now();
      if (Date.now() - endedAt >= this.graceMs) {
        this.expiredRows.set(matchID, (row.updated_at ?? Date.now()) + this.graceMs);
        return undefined;
      }
      summary ??= this.summarize?.(state, metadata, endedAt);
      // A metadata write from before the game ended (or an older server) can lack it.
      metadata.gameover = state.ctx.gameover;
    }
    const entry: Entry = {
      hostUserId: row.host_user_id,
      state,
      savedFinal: isGameover(state),
      summary,
      endedAt,
      initialState: row.initial_state as State,
      metadata,
      // Rows from before the log column hold [] and anything unreadable is treated as empty.
      log: Array.isArray(row.log) ? (row.log as LogEntry[]) : [],
      dirty: false,
      hasSnapshot: true,
      endGameUnsaved: false,
      failures: 0,
      updates: 0,
    };
    this.entries.set(matchID, entry);
    return entry;
  }

  /**
   * A finished member match's result, or undefined when there is none (unfinished,
   * guest-hosted, unknown, another game version). Not limited by the grace period.
   * Throws {@link MatchUnavailableError} when the database cannot be read.
   */
  async readResult(matchID: string): Promise<MatchResult | undefined> {
    if (!this.summarize) return undefined;
    const entry = this.entries.get(matchID);
    if (entry) {
      if (!entry.hostUserId || !isGameover(entry.state)) return undefined;
      this.markFinished(entry);
      return entry.summary;
    }
    if (this.guestRowRemovals.has(matchID)) return undefined;
    if (!this.ready) throw new MatchUnavailableError();
    let row;
    try {
      row = await this.sql.findResult(matchID);
      this.lastOperationFailed = false;
    } catch (error) {
      this.failed('restore', matchID, error);
      throw new MatchUnavailableError();
    }
    if (!row || row.game_version !== GAME_VERSION) return undefined;
    const state = row.state as State;
    if (!state?.ctx || !isGameover(state)) return undefined;
    // An old row has no summary: compute it the same way, without writing it back.
    return trustedResult(row.result, state) ??
      this.summarize(state, (row.metadata ?? {}) as RematchMetadata, row.updated_at ?? Date.now());
  }

  // ---- helpers ---------------------------------------------------------------

  private async sweepAbandoned(): Promise<void> {
    // Finished matches past their grace period leave memory, connected or not.
    // Their row stays; the page switches to the result card.
    for (const [matchID, entry] of Array.from(this.entries)) {
      if (entry.endedAt !== undefined && Date.now() - entry.endedAt >= this.graceMs && this.removable(entry)) {
        this.drop(matchID, entry);
      }
    }
    for (const [matchID, unlistedAt] of Array.from(this.expiredRows)) {
      if (Date.now() >= unlistedAt) this.expiredRows.delete(matchID);
    }
    for (const [matchID, endedAt] of Array.from(this.leftFinished)) {
      // Back in memory (someone is looking at it): the loop above decides.
      if (this.entries.has(matchID) || Date.now() - endedAt < this.graceMs) continue;
      this.leftFinished.delete(matchID);
      this.matchExpired(matchID);
    }
    if (!this.ready) return;
    try {
      await this.sql.markStaleAbandoned(this.opts.resumeWindowHours);
    } catch (error) {
      this.failed('mark-abandoned', undefined, error);
    }
  }

  private failed(
    operation: Parameters<typeof reportPersistenceFailure>[0],
    matchID: string | undefined,
    error: unknown,
    sentry = true,
  ) {
    this.lastOperationFailed = true;
    reportPersistenceFailure(operation, { matchID, error, sentry, level: operation === 'write' ? 'warning' : 'error' });
  }

  private schedule(fn: () => void, ms: number): void {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    timer.unref?.();
    this.timers.add(timer);
  }
}
