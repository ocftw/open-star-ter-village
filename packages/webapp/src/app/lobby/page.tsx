import { redirect } from 'next/navigation';
import { leaveMemberSession } from '@/server/members/auth';
import { resolveHeaderMemberWithId } from '@/server/members/headerMember';
import { listOngoingSeats } from '@/server/members/memberMatches';
import { memberCallback, memberEntry } from '@/lib/memberCallback';
import Lobby from './Lobby';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function LobbyPage({ searchParams }: {
  searchParams?: { intent?: string; room?: string };
}) {
  const params = new URLSearchParams();
  if (typeof searchParams?.intent === 'string') params.set('intent', searchParams.intent);
  if (typeof searchParams?.room === 'string') params.set('room', searchParams.room);
  const destination = memberCallback(`/lobby?${params}`);
  const pendingRoom = new URL(destination, 'https://member.invalid').searchParams.get('room') ?? undefined;
  const { header: member, userId } = await resolveHeaderMemberWithId(destination);
  if (member.needsNickname) redirect(memberEntry('/onboarding', destination));
  const { available: memberAvailable, notice: memberNotice, sessionUnavailable } = member;

  // Signed in with a nickname only; a failed lookup must not take the lobby down.
  let ongoingGames: Awaited<ReturnType<typeof listOngoingSeats>> | null | undefined;
  if (userId && member.nickname && !sessionUnavailable) {
    ongoingGames = await listOngoingSeats(userId).catch(() => {
      console.warn('Ongoing games lookup failed');
      return null;
    });
  }

  return <Lobby memberAvailable={memberAvailable} memberNotice={memberNotice} nickname={member.nickname} signOut={leaveMemberSession} destination={destination} pendingRoom={pendingRoom} sessionUnavailable={sessionUnavailable} ongoingGames={ongoingGames} />;
}
