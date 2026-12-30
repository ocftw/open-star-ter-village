import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { GameMemberProvider } from '@/components/members/GameMemberContext';
import { memberCallback, memberEntry } from '@/lib/memberCallback';
import { currentMember, leaveMemberSessionTo } from '@/server/members/auth';
import { memberSignInOptions } from '@/server/members/providers';

export default async function GameLayout({ children, params }: {
  children: ReactNode;
  params: { matchID: string };
}) {
  // A failed session lookup (the member database is waking) is not "signed
  // out": treating it as a guest would let a signed-in visitor take a seat
  // with no member link. The page holds seat-taking until a reload succeeds.
  let sessionUnavailable = false;
  const member = await currentMember().catch(() => {
    sessionUnavailable = true;
    return undefined;
  });
  const destination = memberCallback(`/game/${params.matchID}`);
  if (member && !member.nickname) {
    redirect(memberEntry('/onboarding', destination));
  }
  const { authEnabled, providers, showTestLogin } = memberSignInOptions();
  const nickname = member?.nickname ?? undefined;
  return (
    <GameMemberProvider value={{
      available: !sessionUnavailable && (Boolean(nickname) || providers.length > 0 || showTestLogin),
      nickname,
      sessionUnavailable,
      notice: authEnabled && !sessionUnavailable ? 'coming-soon' : 'unavailable',
      signInHref: memberEntry('/sign-in', destination),
      signOut: leaveMemberSessionTo.bind(null, destination),
    }}>
      {children}
    </GameMemberProvider>
  );
}
