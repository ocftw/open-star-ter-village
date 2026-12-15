import { LobbyClientError } from 'boardgame.io/client';
import { GAME_NAME, GAME_SERVER_URL, lobbyClient } from '@/lib/lobbyClient';
import { hostTokenInit } from '@/lib/getHostToken';
import type { MatchCredentials } from '@/lib/matchCredentials';

export type LobbyMatch = Awaited<ReturnType<typeof lobbyClient.getMatch>>;
export type LobbyStatus = 'Waiting' | 'Full' | 'In Progress' | 'Finished' | 'Abandoned';

export interface VisibleMatch {
  match: LobbyMatch;
  openSeatID: string | null;
  seatsFilled: number;
  status: LobbyStatus;
  totalSeats: number;
}

export type LobbyErrorCode = 'MATCH_FULL';

export class LobbyError extends Error {
  code: LobbyErrorCode;

  constructor(code: LobbyErrorCode) {
    super(code);
    this.name = 'LobbyError';
    this.code = code;
  }
}

type LobbyPlayer = LobbyMatch['players'][number];

function compareSeatOrder(left: LobbyPlayer, right: LobbyPlayer): number {
  return left.id - right.id;
}

export function hasPlayerName(player: { name?: string }): boolean {
  return typeof player.name === 'string' && player.name.trim().length > 0;
}

export function getOpenSeatID(match: Pick<LobbyMatch, 'players'>): string | null {
  const openSeat = [...match.players]
    .sort(compareSeatOrder)
    .find((player) => !hasPlayerName(player));

  return openSeat ? String(openSeat.id) : null;
}

export function getFilledSeatCount(match: Pick<LobbyMatch, 'players'>): number {
  return match.players.filter(hasPlayerName).length;
}

/**
 * After the original host declines a rematch, the server moves the earliest
 * joiner to the host seat (0) and marks it with `promotedFromSeat` (#445
 * DB-P4). Returns the credentials re-pointed at seat 0 when that happened to
 * this player, otherwise null.
 */
export async function getPromotedCredentials(
  match: Pick<LobbyMatch, 'players'>,
  credentials: MatchCredentials,
): Promise<MatchCredentials | null> {
  if (credentials.playerID === '0') return null;
  const host = match.players.find((player) => player.id === 0);
  if (!host?.name || host.data?.promotedFromSeat !== credentials.playerID) return null;
  const matchID = encodeURIComponent(credentials.matchID);
  const response = await fetch(`${GAME_SERVER_URL}/games/${GAME_NAME}/${matchID}/rematchSeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerID: credentials.playerID, credentials: credentials.credential }),
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error('Unable to verify the rematch seat.');
  return { ...credentials, playerID: '0', playerName: host.name };
}

export function hasHostStarted(match: Pick<LobbyMatch, 'players'>): boolean {
  const host = match.players.find((player) => player.id === 0);
  if (!host || typeof host.data !== 'object' || host.data === null) {
    return false;
  }

  return (
    typeof host.data === 'object' &&
    host.data !== null &&
    'started' in host.data &&
    (host.data as Record<string, unknown>)['started'] === true
  );
}

function isAbandonedMatch(players: LobbyMatch['players']): boolean {
  // A match is abandoned if every player either has no name or is disconnected.
  return players.length > 0 && players.every((player) => !player.name?.trim() || player.isConnected === false);
}

export function getLobbyStatus(match: LobbyMatch): LobbyStatus {
  const seatsFilled = getFilledSeatCount(match);
  const totalSeats = match.players.length;

  if (match.gameover !== undefined) {
    return 'Finished';
  }

  if (isAbandonedMatch(match.players)) {
    return 'Abandoned';
  }

  const started = hasHostStarted(match);

  // A started match with a vacated seat was terminated by a mid-game leave
  // (#420): hide it from the lobby instead of offering it as joinable.
  if (started && match.players.some((player) => !hasPlayerName(player))) {
    return 'Abandoned';
  }

  if (seatsFilled < totalSeats) {
    return 'Waiting';
  }

  if (!started) {
    return 'Full';
  }

  return 'In Progress';
}

export function toVisibleMatch(match: LobbyMatch): VisibleMatch | null {
  const status = getLobbyStatus(match);
  if (status === 'Finished' || status === 'Abandoned') {
    return null;
  }

  return {
    match,
    openSeatID: getOpenSeatID(match),
    seatsFilled: getFilledSeatCount(match),
    status,
    totalSeats: match.players.length,
  };
}

export async function listPublicMatches(): Promise<VisibleMatch[]> {
  const response = await lobbyClient.listMatches(GAME_NAME);

  return response.matches
    .map(toVisibleMatch)
    .filter((match): match is VisibleMatch => match !== null)
    .sort((left, right) => right.match.updatedAt - left.match.updatedAt);
}

export async function getMatch(matchID: string): Promise<LobbyMatch> {
  return lobbyClient.getMatch(GAME_NAME, matchID);
}

export class CreatedRoomJoinError extends Error {
  constructor(readonly matchID: string, cause: unknown) {
    super(getLobbyErrorMessage(cause, '無法入座，請再試一次 · Could not take your seat. Try again.'));
  }
}

const guestJoinInit = { headers: { 'X-OSV-Guest-Join': '1' } };

export async function createRoom(
  playerName: string, numPlayers: number, signedIn = false, existingMatchID?: string,
): Promise<MatchCredentials> {
  const tokenInit = await hostTokenInit(signedIn);
  const matchID = existingMatchID ?? (await lobbyClient.createMatch(GAME_NAME, { numPlayers }, tokenInit)).matchID;
  try {
    const seat = await joinWithToken(matchID, playerName, '0', undefined, tokenInit, signedIn);
    return signedIn ? { ...seat, memberCreate: true } : seat;
  } catch (error) {
    if (isMatchNotFoundError(error)) throw error;
    throw new CreatedRoomJoinError(matchID, error);
  }
}

export async function joinRoom(
  matchID: string,
  playerName: string,
  preferredSeatID?: string,
  rematchCredentials?: string,
  signedIn = false,
): Promise<MatchCredentials> {
  const tokenInit = await hostTokenInit(signedIn);
  return joinWithToken(matchID, playerName, preferredSeatID, rematchCredentials, tokenInit, signedIn);
}

/**
 * "Recover seat": replay this browser's pending member join for `seatID`.
 * The request may never have committed (its response was lost to a network
 * error or a 503), so it is sent as recovery only: the server returns just
 * the seat a committed join proved and refuses anything else (404/409, which
 * drops the request); it never takes a new seat.
 */
export async function recoverSeat(matchID: string, seatID: string): Promise<MatchCredentials> {
  if (!hasPendingJoin(matchID, seatID)) throw new Error('No pending join to recover');
  const tokenInit = await hostTokenInit(true);
  // The stored request carries the name it was sent with.
  return joinWithToken(matchID, '', seatID, undefined, tokenInit, true, true);
}

function joinRequestKey(matchID: string, preferredSeatID?: string): string {
  return `open-star-ter-village.join-request.${matchID}.${preferredSeatID ?? 'open'}`;
}

export function hasPendingJoin(matchID: string, preferredSeatID?: string): boolean {
  return sessionStorage.getItem(joinRequestKey(matchID, preferredSeatID)) !== null;
}

/** Give up on a pending join (its replay would only ever be refused). */
export function forgetPendingJoin(matchID: string, preferredSeatID?: string): void {
  const requestKey = joinRequestKey(matchID, preferredSeatID);
  sessionStorage.removeItem(requestKey);
  sessionStorage.removeItem(`${requestKey}.name`);
}

async function joinWithToken(
  matchID: string, playerName: string, preferredSeatID?: string, rematchCredentials?: string,
  tokenInit?: Awaited<ReturnType<typeof hostTokenInit>>,
  signedIn = false,
  recovery = false,
): Promise<MatchCredentials> {
  const requestKey = joinRequestKey(matchID, preferredSeatID);
  const nameKey = `${requestKey}.name`;
  const joinRequestID = tokenInit ? sessionStorage.getItem(requestKey) ?? crypto.randomUUID() : undefined;
  if (signedIn) playerName = sessionStorage.getItem(nameKey) ?? playerName;
  if (joinRequestID) {
    sessionStorage.setItem(requestKey, joinRequestID);
    sessionStorage.setItem(nameKey, playerName);
  }
  const clearRequest = () => {
    if (signedIn) forgetPendingJoin(matchID, preferredSeatID);
  };
  const options = {
    playerID: preferredSeatID,
    playerName,
    data: { displayName: playerName },
    rematchCredentials,
    joinRequestID,
  };
  const init = tokenInit ?? (signedIn ? guestJoinInit : undefined);
  const joinedMatch = await lobbyClient.joinMatch(
    GAME_NAME, matchID, options,
    recovery ? { headers: { ...init?.headers, 'X-OSV-Seat-Recovery': '1' } } : init,
  ).catch((error: unknown) => {
    // Keep the replay payload if the request may have committed.
    if (error instanceof LobbyClientError && /\b(403|404|409)\b/.test(error.message)) clearRequest();
    throw error;
  });
  clearRequest();

  return {
    matchID,
    playerID: joinedMatch.playerID,
    credential: joinedMatch.playerCredentials,
    playerName,
  };
}

export async function joinPublicMatch(
  matchID: string,
  playerName: string,
  signedIn = false,
): Promise<MatchCredentials> {
  const match = await getMatch(matchID);
  if (!getOpenSeatID(match) && !signedIn) {
    throw new LobbyError('MATCH_FULL');
  }
  return joinRoom(matchID, playerName, undefined, undefined, signedIn);
}

export async function leaveRoom(matchID: string, playerID: string, credential: string): Promise<void> {
  await lobbyClient.leaveMatch(GAME_NAME, matchID, {
    playerID,
    credentials: credential,
  });
}

export async function startRoom(matchID: string, playerID: string, credential: string): Promise<void> {
  const player = (await lobbyClient.getMatch(GAME_NAME, matchID)).players.find((seat) => String(seat.id) === playerID);
  await lobbyClient.updatePlayer(GAME_NAME, matchID, {
    playerID,
    credentials: credential,
    data: {
      started: true,
      displayName: player?.data?.displayName,
      promotedFromSeat: player?.data?.promotedFromSeat,
    },
  });
}

/** True when the server says the match does not exist (deleted, expired, or never created). */
export function isMatchNotFoundError(error: unknown): boolean {
  return error instanceof LobbyClientError && /\b404\b/.test(error.message);
}

export function getLobbyErrorMessage(error: unknown, defaultMessage: string): string {
  if (error instanceof LobbyClientError) {
    if (typeof error.details === 'string' && error.details.includes('·')) return error.details;

    if (error.message.includes('409')) {
      return 'That seat was taken just now. Refresh the lobby and try again.';
    }

    if (typeof error.details === 'string' && error.details.length > 0) {
      return error.details;
    }

    if (error.message) {
      return error.message;
    }
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return defaultMessage;
}
