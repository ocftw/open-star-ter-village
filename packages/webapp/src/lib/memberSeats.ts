import { hostTokenInit } from '@/lib/getHostToken';
import { GAME_NAME, GAME_SERVER_URL } from '@/lib/lobbyClient';
import type { MatchCredentials } from '@/lib/matchCredentials';

const matchURL = (matchID: string) => `${GAME_SERVER_URL}/games/${GAME_NAME}/${encodeURIComponent(matchID)}`;

export async function getMemberMatchStatus(matchID: string) {
  const response = await fetch(`${matchURL(matchID)}/member-status`, {
    cache: 'no-store', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) return undefined;
  const { memberHosted, ongoing } = await response.json();
  return { memberHosted: memberHosted === true, ongoing: ongoing === true };
}

export async function linkMemberSeat(seat: MatchCredentials): Promise<void> {
  const token = await hostTokenInit(true);
  if (!token) throw new Error('Member sign-in unavailable');
  const response = await fetch(`${matchURL(seat.matchID)}/seats/${encodeURIComponent(seat.playerID)}/link`, {
    method: 'POST',
    headers: { ...token.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ credentials: seat.credential }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Could not link seat');
}
