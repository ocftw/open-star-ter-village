'use client';

const STORAGE_KEY_PREFIX = 'open-star-ter-village.match-credentials';

export interface MatchCredentials {
  matchID: string;
  playerID: string;
  credential: string;
  playerName?: string;
  memberCreate?: boolean;
  /** Version of the seat's credential; absent means 0. Bumped by each seat move. */
  seatVersion?: number;
}

function getStorageKey(matchID: string): string {
  return `${STORAGE_KEY_PREFIX}.${matchID}`;
}

function isMatchCredentials(value: unknown): value is MatchCredentials {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Partial<MatchCredentials>;
  return typeof candidate.matchID === 'string'
    && typeof candidate.playerID === 'string'
    && typeof candidate.credential === 'string'
    && (candidate.playerName === undefined || typeof candidate.playerName === 'string')
    && (candidate.seatVersion === undefined || typeof candidate.seatVersion === 'number');
}

export function saveCredentials(credentials: MatchCredentials): void {
  // A seat taken on purpose ends any "moved to another device" memory of this match.
  clearSeatMovedAway(credentials.matchID);
  localStorage.setItem(getStorageKey(credentials.matchID), JSON.stringify(credentials));
}

export function loadCredentials(matchID: string): MatchCredentials | null {
  const storedValue = localStorage.getItem(getStorageKey(matchID));

  if (!storedValue) {
    return null;
  }

  try {
    const parsedValue: unknown = JSON.parse(storedValue);
    if (isMatchCredentials(parsedValue) && parsedValue.matchID === matchID) {
      return parsedValue;
    }
  } catch {
    localStorage.removeItem(getStorageKey(matchID));
  }

  return null;
}

export function clearCredentials(matchID: string): void {
  localStorage.removeItem(getStorageKey(matchID));
}

export function listSavedSeats(): MatchCredentials[] {
  const prefix = `${STORAGE_KEY_PREFIX}.`;
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  return keys.flatMap((key) => {
    if (!key?.startsWith(prefix)) return [];
    const seat = loadCredentials(key.slice(prefix.length));
    return seat ? [seat] : [];
  });
}

const MOVED_AWAY_PREFIX = 'open-star-ter-village.seat-moved';

/**
 * "This seat moved to another device" is remembered per match in
 * localStorage, shared by every tab of this browser like the credential, so a
 * reload never takes the seat back on its own. Only an explicit return clears it.
 */
export function markSeatMovedAway(matchID: string): void {
  localStorage.setItem(`${MOVED_AWAY_PREFIX}.${matchID}`, '1');
}

export function isSeatMovedAway(matchID: string): boolean {
  return localStorage.getItem(`${MOVED_AWAY_PREFIX}.${matchID}`) === '1';
}

export function clearSeatMovedAway(matchID: string): void {
  localStorage.removeItem(`${MOVED_AWAY_PREFIX}.${matchID}`);
}
