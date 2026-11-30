import { redirect } from 'next/navigation';
import { currentMember, leaveMemberSession } from '@/server/members/auth';
import { memberCallback, memberEntry } from '@/lib/memberCallback';
import { memberSignInOptions } from '@/server/members/providers';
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
  const member = await currentMember().catch(() => undefined);
  if (member && !member.nickname) redirect(memberEntry('/onboarding', destination));
  const { authEnabled, providers, showTestLogin } = memberSignInOptions();
  const memberAvailable = Boolean(member?.nickname) || providers.length > 0 || showTestLogin;
  // Same wording as /sign-in: off/unconfigured persistence is "temporarily unavailable";
  // persistence on but no sign-in provider yet is "coming soon".
  const memberNotice = authEnabled ? 'coming-soon' : 'unavailable';

  return <Lobby memberAvailable={memberAvailable} memberNotice={memberNotice} nickname={member?.nickname ?? undefined} signOut={leaveMemberSession} destination={destination} pendingRoom={pendingRoom} />;
}
