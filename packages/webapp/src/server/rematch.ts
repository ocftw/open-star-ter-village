import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Server as BgioServer, StorageAPI } from 'boardgame.io';
import { currentHostUserId, hostIdentity } from './persistence/hostToken';
import type { MemberPostgresStore } from './persistence/memberStore';
import { credentialKey, credentialMatches, isStoredCredential } from './persistence/seatCredential';
import { SeatConflictError } from './persistence/seatsSql';

/**
 * Rematch host and seat rules (DB-P4), applied on top of boardgame.io's
 * playAgain and join routes:
 *
 * - playAgain creates the next match under the original match's host
 *   identity, so a member-hosted table stays member-hosted.
 * - In the next match every player rejoins their previous seat; seat 0 (the
 *   host seat) stays reserved for the original host.
 * - If the original host declines (POST declineRematch from seat 0 of the
 *   finished match, or no host join within the grace period), the first
 *   player to join the next match becomes host: an already-seated earliest
 *   joiner moves to seat 0, otherwise the next joiner is seated there.
 * - Persistence follows the resulting host (member-only rule).
 *
 * playAgain, joins into rematch rooms and declines all run through one
 * serialized queue (the playAgain serialization this server already had), so
 * concurrent joins have exactly one winner.
 */

export const REMATCH_HOST_SEAT = '0';
export const DEFAULT_HOST_GRACE_MS = 2 * 60 * 1000;

// boardgame.io spreads lobby metadata into public responses. Symbols keep
// server-only fields out of that JSON, including join-time member identities.
/** JSON `code` of a seat recovery refusal; the browser (lobby/actions.ts) matches these. */
export type SeatRecoveryCode = 'NO_JOIN_TO_RECOVER' | 'MEMBER_SEATED' | 'CANNOT_VERIFY_JOIN';
export const REMATCH = Symbol('rematch');
export const REMATCH_DECLINED = Symbol('rematch declined');
export const REMATCH_HOST_CHANGE = Symbol('rematch host change');
export type RematchMetadata = BgioServer.MatchData & {
  [REMATCH]?: Rematch;
  [REMATCH_DECLINED]?: true;
  [REMATCH_HOST_CHANGE]?: { userId?: string };
};

type Metadata = RematchMetadata;
type PlayerMetadata = Metadata['players'][number] & {
  /** Bumped each time the seat moves to another device; absent means 0. Not in `data`: startRoom overwrites that. */
  seatVersion?: number;
};
type MatchStore = StorageAPI.Async | StorageAPI.Sync;

interface HostAwareStore {
  hostUserId?(matchID: string): string | undefined;
}

export interface Rematch {
  fromMatchID: string;
  createdAt: number;
  hostDeclined: boolean;
  hostResolved: boolean;
  /** Join order, with the credential identifying each seat's occupant. */
  joins: { seat: string; credential: string; userId?: string }[];
}

interface Ctx {
  status: number;
  body: unknown;
  req: NodeJS.ReadableStream;
  throw(status: number, message?: string): never;
  app: { context: { auth: Auth } };
}
interface Auth {
  generateCredentials(ctx: unknown): Promise<string> | string;
  authenticateCredentials(args: { playerID: string; credentials?: string; metadata: Metadata }): Promise<boolean> | boolean;
}
type Next = () => Promise<unknown>;

type RouteCtx = Ctx & {
  params: Record<string, string>;
  ip: string;
  get(field: string): string;
  set(field: string, value: string): void;
};
interface Router {
  post(path: string, handler: (ctx: RouteCtx, next: Next) => Promise<unknown>): unknown;
  get(path: string, handler: (ctx: RouteCtx, next: Next) => Promise<unknown>): unknown;
}

async function readJson(req: NodeJS.ReadableStream, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400, expose: true });
  }
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

/**
 * Rate-limit key for the requesting client. Koa's `app.proxy` stays off, so
 * behind Fly's proxy `ctx.ip` is the proxy for everyone. Fly's proxy (the
 * game server port has an `http` handler in fly.toml) sets `Fly-Client-IP`
 * and overwrites any client-supplied value, so it is trusted only when
 * `trustFly` says this process runs behind it; elsewhere (local runs, other
 * hosts, direct connections) anyone can send the header and the socket
 * address is the key. `X-Forwarded-For` is client-controllable and ignored.
 */
export const clientIp = (ctx: { ip: string; get(field: string): string }, trustFly: boolean) =>
  (trustFly && ctx.get('Fly-Client-IP').trim()) || ctx.ip;

/** Fly sets `FLY_APP_NAME` in every Machine's environment; read once at startup. */
export const runsBehindFlyProxy = (env: Record<string, string | undefined>) => Boolean(env.FLY_APP_NAME);

export const GAME_ENDED_MESSAGE = '這局已經結束 · This game has ended.';

const isSeated = (player: PlayerMetadata | undefined) => Boolean(player?.name);

export function createRematchRules(
  db: MatchStore & HostAwareStore,
  {
    hostGraceMs = DEFAULT_HOST_GRACE_MS, now = () => Date.now(), store, trustFlyClientIp = false,
    onSeatsChanged = () => undefined, matchQueue,
  }: {
    hostGraceMs?: number; now?: () => number; store?: MemberPostgresStore;
    /** Key the seat-link client limit on `Fly-Client-IP` (see {@link clientIp}). */
    trustFlyClientIp?: boolean;
    /**
     * Lobby invalidation for a committed member seat join. Those joins write
     * through `store.saveMemberSeat`, not the `db.setMetadata` that the lobby
     * updates wrap, so they would otherwise publish nothing.
     */
    onSeatsChanged?: () => void;
    /**
     * The socket transport's per-match queue (moves, connection changes). Seat
     * moves run inside it, after {@link serialize}, so they cannot interleave
     * with the writes that share the seat metadata.
     */
    matchQueue?: (matchID: string) => { add<T>(task: () => Promise<T>): Promise<T> };
  } = {},
) {
  const creatingRematch = new AsyncLocalStorage<Rematch>();
  const createMatch = db.createMatch.bind(db);
  db.createMatch = (matchID, options) => {
    const rematch = creatingRematch.getStore();
    if (rematch) (options.metadata as Metadata)[REMATCH] = rematch;
    return createMatch(matchID, options);
  };
  let tail: Promise<unknown> = Promise.resolve();

  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };

  const fetchMetadata = async (matchID: string) =>
    (await db.fetch(matchID, { metadata: true })).metadata as Metadata | undefined;

  const authentic = async (ctx: Ctx, metadata: Metadata, playerID: string, credential: unknown) =>
    typeof credential === 'string' &&
    Boolean(metadata.players[Number(playerID)]?.credentials) &&
    await ctx.app.context.auth.authenticateCredentials({ playerID, credentials: credential, metadata });

  /** Original host declined: the earliest seated joiner (if any) takes the host seat. */
  async function resolveDecline(matchID: string, metadata: Metadata, rematch: Rematch) {
    // A finished match keeps its seats and host (and with the host, its stored result).
    if (rematch.hostResolved || rematch.hostDeclined || metadata.gameover !== undefined) return;
    rematch.hostDeclined = true;
    const first = rematch.joins.find(({ seat, credential }) => metadata.players[Number(seat)]?.credentials === credential);
    if (first) {
      const from = metadata.players[Number(first.seat)];
      metadata.players[Number(REMATCH_HOST_SEAT)] = {
        ...from,
        id: Number(REMATCH_HOST_SEAT),
        // The promoted client uses this marker to request credential verification.
        data: { ...(from.data as object | undefined), promotedFromSeat: first.seat },
      };
      metadata.players[Number(first.seat)] = { id: Number(first.seat) };
      rematch.hostResolved = true;
      rematch.joins = [];
      metadata[REMATCH_HOST_CHANGE] = { userId: first.userId };
    }
    await db.setMetadata(matchID, metadata);
  }

  async function expireGrace(matchID: string, metadata: Metadata, rematch: Rematch) {
    if (now() - rematch.createdAt >= hostGraceMs) await resolveDecline(matchID, metadata, rematch);
  }

  async function playAgain(ctx: Ctx, next: Next, fromMatchID: string) {
    const previous = await fetchMetadata(fromMatchID);
    if (!previous) ctx.throw(404, 'Match ' + fromMatchID + ' not found');
    return hostIdentity.run({ userId: db.hostUserId?.(fromMatchID) }, () => creatingRematch.run({
      fromMatchID,
      createdAt: now(),
      hostDeclined: previous[REMATCH_DECLINED] === true,
      hostResolved: false,
      joins: [],
    }, next));
  }

  function seatError(ctx: Ctx, error: unknown): never {
    if (error instanceof SeatConflictError) ctx.throw(409, error.message);
    ctx.throw(503, '暫時無法儲存座位，請再試一次 · Could not save the seat. Try again.');
  }

  const hashJoinRequest = (id: unknown) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)
    ? createHash('sha256').update(id).digest('hex') : undefined;

  /**
   * The seat a member's committed join proves, for a replay of that join
   * whose response was lost. The link row is this member's (found by user
   * ID) and was written in the same transaction as the seat credential it
   * records the hash of. The in-memory seat is authoritative and can differ
   * from PostgreSQL: the link can be ahead of memory (its transaction
   * committed after the join already failed) or outlive the seat (a later
   * leave or guest join whose write failed). So a credential is returned only
   * when the member, the join request and the seat's CURRENT credential all
   * match the link. Because the proof is persisted, it survives a restart or
   * a reload after a late stale rejection. Links made before credential
   * hashes existed never match; the seat-link route recovers those.
   *
   * `requested` restricts a plain join replay to the seat it asked for. Seat
   * recovery passes none: a rematch may have seated the request elsewhere
   * (after a host decline the next joiner takes the host seat), and the
   * request hash already proves it is that join.
   */
  async function provenSeat(
    ctx: Ctx, matchID: string, metadata: Metadata, member: string,
    { joinRequest, playerName, requested }: { joinRequest?: string; playerName: string; requested?: string },
  ): Promise<{ playerID: string; playerCredentials: string } | 'no-link' | 'refused'> {
    const [link] = await store!.seats.find(matchID, member);
    if (!link) return 'no-link';
    const player = metadata.players[Number(link.player_id)] as PlayerMetadata | undefined;
    const proves = (current: PlayerMetadata | undefined) =>
      Boolean(joinRequest) && joinRequest === link.join_request_hash &&
      (requested === undefined || requested === link.player_id) &&
      current?.name === playerName && Boolean(current.credentials) &&
      Boolean(link.credential_hash) && link.credential_hash === credentialKey(current!.credentials!);
    if (!proves(player)) return 'refused';
    if (!isStoredCredential(player!.credentials)) return { playerID: link.player_id, playerCredentials: player!.credentials! };
    // After a restart only the hash of the credential is left, so the proven
    // member gets a new one. The join request stays valid: the response can
    // be lost again and the same request retried.
    return inMatchQueue(matchID, async () => {
      const latest = (await fetchMetadata(matchID))?.players[Number(link.player_id)] as PlayerMetadata | undefined;
      if (!latest || latest.credentials !== player!.credentials || !proves(latest)) return 'refused' as const;
      const { playerCredentials } = await reissueCredential(ctx, matchID, metadata, link.player_id, latest, member, true);
      return { playerID: link.player_id, playerCredentials };
    });
  }

  /**
   * Replace a seat's credential (seat move, or a re-issue after a restart) and
   * save it with the member's seat link. The replaced credential's sockets go.
   */
  async function reissueCredential(
    ctx: Ctx, matchID: string, metadata: Metadata, playerID: string, player: PlayerMetadata, member: string,
    keepJoinRequest: boolean,
  ) {
    const playerCredentials = await ctx.app.context.auth.generateCredentials(ctx);
    const moved: PlayerMetadata = { ...player, credentials: playerCredentials, seatVersion: seatVersionOf(player) + 1 };
    // A waiting room has no game socket to set this back, and a room where
    // everyone reads `false` looks abandoned: only touch a field that exists.
    if (player.isConnected !== undefined) moved.isConnected = false;
    const staged: Metadata = { ...metadata, players: { ...metadata.players, [Number(playerID)]: moved } };
    const rematch = metadata[REMATCH];
    if (rematch) {
      staged[REMATCH] = {
        ...rematch,
        joins: rematch.joins.map((join) => join.credential === player.credentials
          ? { ...join, credential: playerCredentials } : join),
      };
    }
    await store!.saveMemberSeat(matchID, playerID, member, { metadata: staged, keepJoinRequest });
    onSeatsChanged();
    // The change is committed: whatever happens to the old sockets, the new credential stands.
    try {
      await store!.seatMoved(matchID, playerID);
    } catch {
      console.warn('Member seat move: old sockets not dropped');
    }
    return { playerCredentials, moved };
  }

  async function join(ctx: Ctx, matchID: string, metadata: Metadata, rematch?: Rematch) {
    const body = await readJson(ctx.req);
    const playerName = typeof body.playerName === 'string' ? body.playerName : '';
    if (!playerName) ctx.throw(403, 'playerName is required');
    const open = (seat: string) => String(Number(seat)) === seat &&
      metadata.players[Number(seat)] !== undefined && !isSeated(metadata.players[Number(seat)]);
    const requested = body.playerID === undefined || body.playerID === null ? undefined : String(body.playerID);

    const member = currentHostUserId();
    const joinRequest = hashJoinRequest(body.joinRequestID);
    if (store && member && db.hostUserId?.(matchID)) {
      try {
        const proven = await provenSeat(ctx, matchID, metadata, member, { joinRequest, playerName, requested });
        if (typeof proven === 'object') {
          ctx.body = proven;
          return;
        }
        if (proven === 'refused') throw new SeatConflictError('member-seated');
      } catch (error) {
        seatError(ctx, error);
      }
    }

    let seat: string | undefined;
    if (!rematch) {
      if (requested !== undefined && !Object.prototype.hasOwnProperty.call(metadata.players, requested)) ctx.throw(404, 'Player not found');
      seat = requested ?? Object.keys(metadata.players).find(open);
      if (seat !== undefined && !open(seat)) ctx.throw(409, 'Player not available');
    } else if (rematch.hostDeclined && open(REMATCH_HOST_SEAT)) {
      seat = REMATCH_HOST_SEAT; // first joiner after a decline becomes host
    } else if (requested !== undefined && open(requested)) {
      if (requested === REMATCH_HOST_SEAT) {
        const previous = await fetchMetadata(rematch.fromMatchID);
        if (!previous || !await authentic(ctx, previous, REMATCH_HOST_SEAT, body.rematchCredentials)) {
          ctx.throw(403, 'The rematch host seat is reserved for the original host');
        }
      }
      seat = requested;
    } else {
      const mayTakeHostSeat = rematch.hostDeclined;
      seat = Object.keys(metadata.players).find((id) => (mayTakeHostSeat || id !== REMATCH_HOST_SEAT) && open(id));
    }
    if (seat === undefined) ctx.throw(409, `Match ${matchID} has no seat available`);

    // Stage the join on a copy so failing SQL never exposes an occupied seat.
    metadata = { ...metadata, players: { ...metadata.players } };
    rematch = rematch && { ...rematch, joins: [...rematch.joins] };
    if (rematch) metadata[REMATCH] = rematch;
    const player = { ...metadata.players[Number(seat)] };
    metadata.players[Number(seat)] = player;
    if (body.data !== undefined) player.data = body.data;
    player.name = playerName;
    const playerCredentials = await ctx.app.context.auth.generateCredentials(ctx);
    player.credentials = playerCredentials;
    if (seat === REMATCH_HOST_SEAT && rematch?.hostDeclined) {
      metadata[REMATCH_HOST_CHANGE] = { userId: currentHostUserId() };
    }

    if (rematch && !rematch.hostResolved) {
      if (seat === REMATCH_HOST_SEAT) {
        rematch.hostResolved = true;
        rematch.joins = [];
      } else {
        rematch.joins.push({ seat, credential: playerCredentials, userId: currentHostUserId() });
      }
    }
    const hostChange = metadata[REMATCH_HOST_CHANGE];
    if (store && member && (hostChange ? hostChange.userId : db.hostUserId?.(matchID))) {
      try {
        await inMatchQueue(matchID, async () => {
          await refuseFinished(ctx, matchID);
          await store.saveMemberSeat(matchID, seat!, member, { metadata, joinRequest });
        });
      } catch (error) {
        if ((error as { status?: number }).status === 409 && (error as { message?: string }).message === GAME_ENDED_MESSAGE) throw error;
        seatError(ctx, error);
      }
      // Only after the transaction committed: a refused or rolled-back join
      // changed nothing a lobby client could see.
      onSeatsChanged();
    } else {
      await inMatchQueue(matchID, async () => {
        await refuseFinished(ctx, matchID);
        await db.setMetadata(matchID, metadata);
      });
    }
    ctx.body = { playerID: seat, playerCredentials };
  }

  /** Per-route, per-minute attempt counters: every IP, and every verified member when there is one. */
  const limits = new Map<string, { minute: number; member: Map<string, number>; ip: Map<string, number> }>();

  /** True (and Retry-After set) when this request is over the route's per-minute limit; else counts it. */
  function rateLimited(ctx: RouteCtx, route: string, member?: string): boolean {
    const seconds = Math.floor(now() / 1000);
    const minute = Math.floor(seconds / 60);
    let bucket = limits.get(route);
    if (!bucket || bucket.minute !== minute) {
      bucket = { minute, member: new Map(), ip: new Map() };
      limits.set(route, bucket);
    }
    const client = clientIp(ctx, trustFlyClientIp);
    const memberCount = member ? bucket.member.get(member) ?? 0 : 0;
    const ipCount = bucket.ip.get(client) ?? 0;
    if (memberCount >= 10 || ipCount >= 30) {
      ctx.set('Retry-After', String(60 - seconds % 60));
      return true;
    }
    if (member) bucket.member.set(member, memberCount + 1);
    bucket.ip.set(client, ipCount + 1);
    return false;
  }

  async function linkSeat(ctx: RouteCtx, gameName: string, matchID: string, playerID: string) {
    ctx.set('Cache-Control', 'no-store');
    const reject = (status: number, reason: string) => {
      console.info('Member seat link', { outcome: reason });
      ctx.status = status;
      ctx.body = reason;
    };
    const member = currentHostUserId();
    if (!member) return reject(401, 'Member sign-in required');
    if (!store) return reject(503, 'Member features are unavailable');
    if (rateLimited(ctx, 'link', member)) return reject(429, 'Too many seat link requests');

    let credentials: unknown;
    try {
      ({ credentials } = await readJson(ctx.req));
    } catch (error) {
      if ((error as { status?: number }).status === 413) return reject(413, 'Request body too large');
      return reject(400, 'Invalid seat proof request');
    }
    return serialize(async () => {
      const metadata = await fetchMetadata(matchID);
      if (!metadata || metadata.gameName !== gameName) return reject(404, 'Match not found');
      if (!db.hostUserId?.(matchID)) return reject(409, 'This match is hosted in memory only');
      if (String(Number(playerID)) !== playerID || !await authentic(ctx, metadata, playerID, credentials)) {
        return reject(403, 'Seat credential required');
      }
      try {
        await store.saveMemberSeat(matchID, playerID, member);
      } catch (error) {
        if (error instanceof SeatConflictError) return reject(409, error.message);
        return reject(503, 'Could not link the seat. Try again.');
      }
      console.info('Member seat link', { outcome: 'linked' });
      ctx.body = { linked: true };
    });
  }

  // ---- moving a seat to another device ------------------------------------

  type SeatCode = 'NO_SEAT' | 'SEAT_CHANGED' | 'SEAT_CONNECTED' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'UNAUTHENTICATED' | 'BAD_REQUEST';
  const seatVersionOf = (player: PlayerMetadata | undefined) =>
    typeof player?.seatVersion === 'number' ? player.seatVersion : 0;

  /** True while a socket holds this seat's current credential. `isConnected` is not used: two tabs share one credential. */
  const seatConnected = (matchID: string, playerID: string, player: PlayerMetadata) =>
    Boolean(store) && store!.liveSeats(matchID).some((seat) =>
      seat.playerID === playerID && credentialMatches(seat.credentials, player.credentials));

  function seatReply(ctx: RouteCtx, route: string, status: number, code: SeatCode) {
    console.info('Member seat ' + route, { outcome: code });
    ctx.status = status;
    ctx.body = { code };
  }

  /**
   * The member's own seat of the match, if one is usable: a link row of this
   * member whose credential hash equals the seat's CURRENT credential hash.
   * Anything else (guest room, another member's seat, a left seat, a link
   * from before credential hashes) is no seat.
   */
  async function ownSeat(gameName: string, matchID: string, member: string, playerID?: string) {
    const metadata = await fetchMetadata(matchID);
    if (!metadata || metadata.gameName !== gameName || !db.hostUserId?.(matchID)) return undefined;
    const [link] = await store!.seats.find(matchID, member);
    if (!link || (playerID !== undefined && link.player_id !== playerID)) return undefined;
    const player = metadata.players[Number(link.player_id)] as PlayerMetadata | undefined;
    if (!player?.name || !player.credentials || !link.credential_hash ||
        link.credential_hash !== credentialKey(player.credentials)) return undefined;
    return { metadata, playerID: link.player_id, player };
  }

  /**
   * Refuse a join once the game is over. The metadata's `gameover` decides the
   * first time; inside the match queue (where the moves run) the state decides
   * again, so a join that waited for the last move cannot seat anyone. Any
   * value counts, `null` and `false` too.
   */
  const refuseFinished = async (ctx: Ctx, matchID: string) => {
    const { state } = await db.fetch(matchID, { state: true });
    if (state && state.ctx.gameover !== undefined) ctx.throw(409, GAME_ENDED_MESSAGE);
  };

  const inMatchQueue = <T>(matchID: string, run: () => Promise<T>) =>
    matchQueue ? matchQueue(matchID).add(run) : run();

  /** Shared guard of the member routes: 401, 503 and the rate limit. Returns the member, or undefined once it has answered. */
  function refuseMember(ctx: RouteCtx, route: string): string | undefined {
    ctx.set('Cache-Control', 'no-store');
    const member = currentHostUserId();
    if (!member) {
      seatReply(ctx, route, 401, 'UNAUTHENTICATED');
      return undefined;
    }
    if (!store) {
      seatReply(ctx, route, 503, 'UNAVAILABLE');
      return undefined;
    }
    if (rateLimited(ctx, route, member)) {
      seatReply(ctx, route, 429, 'RATE_LIMITED');
      return undefined;
    }
    return member;
  }

  async function mySeat(ctx: RouteCtx, gameName: string, matchID: string) {
    const member = refuseMember(ctx, 'lookup');
    if (!member) return;
    return serialize(async () => {
      try {
        const seat = await ownSeat(gameName, matchID, member);
        if (!seat) return seatReply(ctx, 'lookup', 404, 'NO_SEAT');
        ctx.body = {
          playerID: seat.playerID,
          playerName: seat.player.name,
          connected: seatConnected(matchID, seat.playerID, seat.player),
          seatVersion: seatVersionOf(seat.player),
        };
      } catch {
        seatReply(ctx, 'lookup', 503, 'UNAVAILABLE');
      }
    });
  }

  async function checkSeat(ctx: RouteCtx, gameName: string, matchID: string, playerID: string) {
    ctx.set('Cache-Control', 'no-store');
    if (rateLimited(ctx, 'check')) return seatReply(ctx, 'check', 429, 'RATE_LIMITED');
    let credentials: unknown;
    try {
      ({ credentials } = await readJson(ctx.req));
    } catch {
      return seatReply(ctx, 'check', 400, 'BAD_REQUEST');
    }
    return serialize(async () => {
      let metadata: Metadata | undefined;
      try {
        metadata = await fetchMetadata(matchID);
      } catch {
        return seatReply(ctx, 'check', 503, 'UNAVAILABLE');
      }
      if (!metadata || metadata.gameName !== gameName) return seatReply(ctx, 'check', 404, 'NO_SEAT');
      const player = metadata.players[Number(playerID)] as PlayerMetadata | undefined;
      const current = String(Number(playerID)) === playerID && isSeated(player) &&
        typeof credentials === 'string' && credentials !== '' &&
        await authentic(ctx, metadata, playerID, credentials);
      ctx.body = { current, seatVersion: seatVersionOf(player) };
    });
  }

  async function moveSeat(ctx: RouteCtx, gameName: string, matchID: string, playerID: string) {
    const member = refuseMember(ctx, 'move');
    if (!member) return;
    let body: Record<string, unknown>;
    try {
      body = await readJson(ctx.req);
    } catch {
      return seatReply(ctx, 'move', 400, 'BAD_REQUEST');
    }
    const { confirm, expectedSeatVersion } = body;
    if (typeof confirm !== 'boolean' || typeof expectedSeatVersion !== 'number' || !Number.isInteger(expectedSeatVersion)) {
      return seatReply(ctx, 'move', 400, 'BAD_REQUEST');
    }
    // serialize first, then the match queue (always this order): everything
    // that reads or writes this seat's metadata runs before or after the move.
    return serialize(() => inMatchQueue(matchID, async () => {
      try {
        // Checked again here, inside the queue, against the current state.
        const seat = await ownSeat(gameName, matchID, member, playerID);
        if (!seat) return seatReply(ctx, 'move', 404, 'NO_SEAT');
        const { metadata, player } = seat;
        if (expectedSeatVersion !== seatVersionOf(player)) return seatReply(ctx, 'move', 409, 'SEAT_CHANGED');
        if (confirm !== true && seatConnected(matchID, playerID, player)) {
          return seatReply(ctx, 'move', 409, 'SEAT_CONNECTED');
        }

        let reissued;
        try {
          reissued = await reissueCredential(ctx, matchID, metadata, playerID, player, member, false);
        } catch {
          return seatReply(ctx, 'move', 503, 'UNAVAILABLE');
        }
        const { playerCredentials, moved } = reissued;
        console.info('Member seat move', { outcome: 'moved' });
        ctx.body = { playerID, playerCredentials, playerName: moved.name, seatVersion: moved.seatVersion };
      } catch {
        seatReply(ctx, 'move', 503, 'UNAVAILABLE');
      }
    }));
  }

  async function decline(ctx: Ctx, fromMatchID: string) {
    const body = await readJson(ctx.req);
    const playerID = body.playerID === undefined ? undefined : String(body.playerID);
    const metadata = await fetchMetadata(fromMatchID);
    if (!metadata) ctx.throw(404, 'Match ' + fromMatchID + ' not found');
    if (playerID === undefined || !metadata.players[Number(playerID)]) ctx.throw(404, 'Player not found');
    if (!await authentic(ctx, metadata, playerID, body.credentials)) ctx.throw(403, 'Invalid credentials');
    if (playerID === REMATCH_HOST_SEAT) {
      const nextMatchID = metadata.nextMatchID;
      if (nextMatchID) {
        const next = await fetchMetadata(nextMatchID);
        const rematch = next?.[REMATCH];
        if (next && rematch) await resolveDecline(nextMatchID, next, rematch);
      } else {
        metadata[REMATCH_DECLINED] = true;
        await db.setMetadata(fromMatchID, metadata);
      }
    }
    ctx.status = 200;
    ctx.body = {};
  }

  /**
   * "Recover seat": replay a member join the browser cannot prove committed
   * (its response was lost, maybe to a network error or a 503 that rolled it
   * back). It only ever returns the seat the member's link proves and never
   * takes a seat, which would bypass the room's own rules (host seated, game
   * not started). A route of its own, not a flag on the join: a game server
   * without it answers 404 with no `code` instead of running a stock join, so
   * a mixed old/new deploy fails closed. Refusals carry a JSON `code` so the
   * browser can tell a definitive answer from a missing route.
   */
  async function recoverJoin(ctx: Ctx, gameName: string, matchID: string) {
    const refuse = (status: 404 | 409, code: SeatRecoveryCode, message: string) => {
      ctx.status = status;
      ctx.body = { code, message };
    };
    const noJoin = () => refuse(404, 'NO_JOIN_TO_RECOVER', '沒有可取回的座位 · No join to recover');
    const metadata = await fetchMetadata(matchID);
    if (!metadata || metadata.gameName !== gameName) return noJoin();
    const member = currentHostUserId();
    if (!member) return ctx.throw(401, '無法驗證會員身分，請再試一次 · Could not verify member sign-in. Try again.');
    // Only member-hosted rooms write links. Elsewhere (a guest-hosted or
    // memory-only room) a member's join may have committed without one, so
    // the absence of a link proves nothing: answer "cannot verify", never the
    // definitive no-join, which would let the browser join afresh and seat
    // this member a second time.
    if (!store || !db.hostUserId?.(matchID)) {
      return refuse(409, 'CANNOT_VERIFY_JOIN',
        '這個房間無法確認你剛才是否已入座，請重新整理並查看座位列表 · This room cannot confirm whether your join went through. Refresh and check the seat list.');
    }
    const body = await readJson(ctx.req);
    const playerName = typeof body.playerName === 'string' ? body.playerName : '';
    const joinRequest = hashJoinRequest(body.joinRequestID);
    if (!playerName || !joinRequest) return noJoin();
    let proven: Awaited<ReturnType<typeof provenSeat>>;
    try {
      proven = await provenSeat(ctx, matchID, metadata, member, { joinRequest, playerName });
    } catch (error) {
      return seatError(ctx, error);
    }
    if (proven === 'no-link') return noJoin();
    if (proven === 'refused') return refuse(409, 'MEMBER_SEATED', '這個帳號已有座位 · This account already holds a seat.');
    ctx.body = proven;
  }

  async function recoverPromotedSeat(ctx: Ctx, matchID: string) {
    const { playerID, credentials } = await readJson(ctx.req);
    const metadata = await fetchMetadata(matchID);
    const host = metadata?.players[Number(REMATCH_HOST_SEAT)];
    if (metadata?.[REMATCH] && host?.data?.promotedFromSeat === playerID &&
        typeof playerID === 'string' && await authentic(ctx, metadata, REMATCH_HOST_SEAT, credentials)) {
      ctx.body = { playerID: REMATCH_HOST_SEAT };
    } else {
      ctx.throw(403, 'No matching rematch promotion');
    }
  }

  return {
    /**
     * Mount on the lobby router before boardgame.io adds its routes (they are
     * added in `server.run()`), so these run first and behind its CORS layer.
     */
    register(router: Router) {
      router.post('/games/:name/:id/playAgain', (ctx, next) => serialize(() => playAgain(ctx, next, ctx.params.id)));
      router.post('/games/:name/:id/declineRematch', (ctx) => serialize(() => decline(ctx, ctx.params.id)));
      router.post('/games/:name/:id/rematchSeat', (ctx) => recoverPromotedSeat(ctx, ctx.params.id));
      // Serialized with joins: a lost join still running finishes first.
      router.post('/games/:name/:id/recoverSeat', (ctx) =>
        serialize(() => recoverJoin(ctx, ctx.params.name, ctx.params.id)));
      router.post('/games/:name/:id/join', (ctx, next) => serialize(async () => {
        // A tab still running the previous client sends its "Recover seat"
        // replay here with this header. Handled as an ordinary join it could
        // take an open seat, so it gets the recovery-only handler (same
        // response shapes the old server gave it), before either join path.
        if (ctx.get('X-OSV-Seat-Recovery') === '1') return recoverJoin(ctx, ctx.params.name, ctx.params.id);
        const metadata = await fetchMetadata(ctx.params.id);
        if (!metadata) return next();
        if (metadata.gameName !== ctx.params.name) return ctx.throw(404, 'Match not found');
        if (metadata.gameover !== undefined) return ctx.throw(409, GAME_ENDED_MESSAGE);
        const rematch = metadata[REMATCH];
        if (rematch) await expireGrace(ctx.params.id, metadata, rematch);
        const member = currentHostUserId();
        const memberHosted = Boolean(store && db.hostUserId?.(ctx.params.id));
        // Check at join time, while seat and rematch ownership changes are serialized.
        if (!member && memberHosted && (ctx.get('authorization') || ctx.get('X-OSV-Guest-Join') === '1')) {
          return ctx.throw(401, '無法驗證會員身分，請再試一次 · Could not verify member sign-in. Try again.');
        }
        if (rematch || (memberHosted && member)) return join(ctx, ctx.params.id, metadata, rematch);
        return inMatchQueue(ctx.params.id, async () => {
          await refuseFinished(ctx, ctx.params.id);
          return next();
        });
      }));
      router.post('/games/:name/:id/leave', (_ctx, next) => serialize(next));
      // These read and write the same seat metadata as a seat move.
      router.post('/games/:name/:id/update', (_ctx, next) => serialize(next));
      router.post('/games/:name/:id/rename', (_ctx, next) => serialize(next));
      router.get('/games/:name/:id/seats/mine', (ctx) => mySeat(ctx, ctx.params.name, ctx.params.id));
      router.post('/games/:name/:id/seats/:playerID/move', (ctx) =>
        moveSeat(ctx, ctx.params.name, ctx.params.id, ctx.params.playerID));
      router.post('/games/:name/:id/seats/:playerID/check', (ctx) =>
        checkSeat(ctx, ctx.params.name, ctx.params.id, ctx.params.playerID));
      router.post('/games/:name/:id/seats/:playerID/link', (ctx) =>
        linkSeat(ctx, ctx.params.name, ctx.params.id, ctx.params.playerID));
      router.get('/games/:name/:id/member-status', async (ctx) => {
        ctx.set('Cache-Control', 'no-store');
        const metadata = await fetchMetadata(ctx.params.id);
        if (!metadata || metadata.gameName !== ctx.params.name) return ctx.throw(404, 'Match not found');
        ctx.body = { memberHosted: store?.hasMemberSnapshot(ctx.params.id) ?? false, ongoing: metadata.gameover === undefined };
      });
      // Lobby polling of a rematch room settles an expired host grace period.
      router.get('/games/:name/:id', async (ctx, next) => {
        const metadata = await fetchMetadata(ctx.params.id);
        if (!metadata) {
          ctx.throw(404, 'Match ' + ctx.params.id + ' not found');
          return;
        }
        const rematch = metadata[REMATCH];
        if (rematch && !rematch.hostResolved && !rematch.hostDeclined) {
          await serialize(async () => {
            const current = await fetchMetadata(ctx.params.id);
            if (current?.[REMATCH]) await expireGrace(ctx.params.id, current, current[REMATCH]);
          });
        }
        return next();
      });
    },
  };
}
