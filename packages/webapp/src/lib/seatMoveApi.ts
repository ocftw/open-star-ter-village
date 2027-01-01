import { GAME_NAME, GAME_SERVER_URL } from '@/lib/lobbyClient';
import { hostTokenInit } from '@/lib/getHostToken';

export interface MySeat {
  playerID: string;
  playerName: string;
  connected: boolean;
  seatVersion: number;
}

export interface MovedSeat {
  playerID: string;
  playerCredentials: string;
  playerName: string;
  seatVersion: number;
}

/**
 * Why a seat call gave no result. `unsupported` is a bare 404 (a game server
 * from before seat moves); the rest follow the server's status and `code`.
 */
export type SeatCallFailure =
  | 'no-seat' | 'connected' | 'changed' | 'unsupported' | 'unauthorized' | 'limited' | 'unavailable' | 'failed';

export type SeatCall<T> = { ok: true; value: T } | { ok: false; reason: SeatCallFailure };

const seatsUrl = (matchID: string, path: string) =>
  `${GAME_SERVER_URL}/games/${GAME_NAME}/${encodeURIComponent(matchID)}/seats/${path}`;

async function call<T>(url: string, init: RequestInit, valid: (body: Record<string, unknown>) => boolean): Promise<SeatCall<T>> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, cache: 'no-store' });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  if (response.ok) return body && valid(body) ? { ok: true, value: body as T } : { ok: false, reason: 'failed' };
  const code = body?.code;
  if (response.status === 404) return { ok: false, reason: code === 'NO_SEAT' ? 'no-seat' : 'unsupported' };
  if (response.status === 409 && code === 'SEAT_CONNECTED') return { ok: false, reason: 'connected' };
  if (response.status === 409 && code === 'SEAT_CHANGED') return { ok: false, reason: 'changed' };
  if (response.status === 401) return { ok: false, reason: 'unauthorized' };
  if (response.status === 429) return { ok: false, reason: 'limited' };
  if (response.status === 503) return { ok: false, reason: 'unavailable' };
  return { ok: false, reason: 'failed' };
}

/** The signed-in member's own seat in this match, and whether another device holds it. */
export async function fetchMySeat(matchID: string): Promise<SeatCall<MySeat>> {
  const init = await hostTokenInit(true);
  if (!init) return { ok: false, reason: 'unauthorized' };
  return call<MySeat>(seatsUrl(matchID, 'mine'), { headers: init.headers }, (body) =>
    typeof body.playerID === 'string' && typeof body.playerName === 'string' &&
    typeof body.connected === 'boolean' && typeof body.seatVersion === 'number');
}

/** Take the seat over. `confirm` must be true to move a seat another device is using. */
export async function moveSeat(
  matchID: string, playerID: string, expectedSeatVersion: number, confirm: boolean,
): Promise<SeatCall<MovedSeat>> {
  const init = await hostTokenInit(true);
  if (!init) return { ok: false, reason: 'unauthorized' };
  return call<MovedSeat>(seatsUrl(matchID, `${encodeURIComponent(playerID)}/move`), {
    method: 'POST',
    headers: { ...init.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm, expectedSeatVersion }),
  }, (body) => typeof body.playerID === 'string' && typeof body.playerCredentials === 'string' &&
    typeof body.playerName === 'string' && typeof body.seatVersion === 'number');
}

/** Whether this browser's credential is still the seat's current one. No sign-in needed. */
export async function checkSeat(
  matchID: string, playerID: string, credentials: string,
): Promise<SeatCall<{ current: boolean; seatVersion: number }>> {
  return call(seatsUrl(matchID, `${encodeURIComponent(playerID)}/check`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credentials }),
  }, (body) => typeof body.current === 'boolean' && typeof body.seatVersion === 'number');
}
