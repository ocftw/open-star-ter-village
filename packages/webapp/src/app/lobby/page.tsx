import { redirect } from 'next/navigation';
import { leaveMemberSession } from '@/server/members/auth';
import { resolveHeaderMember } from '@/server/members/headerMember';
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
  const member = await resolveHeaderMember(destination);
  if (member.needsNickname) redirect(memberEntry('/onboarding', destination));
  const { available: memberAvailable, notice: memberNotice, sessionUnavailable } = member;

  return <Lobby memberAvailable={memberAvailable} memberNotice={memberNotice} nickname={member.nickname} signOut={leaveMemberSession} destination={destination} pendingRoom={pendingRoom} sessionUnavailable={sessionUnavailable} />;
}
