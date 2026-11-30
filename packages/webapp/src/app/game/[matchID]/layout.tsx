import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { GameMemberProvider } from '@/components/members/GameMemberContext';
import { memberCallback, memberEntry } from '@/lib/memberCallback';
import { currentMember } from '@/server/members/auth';
import { memberSignInOptions } from '@/server/members/providers';

export default async function GameLayout({ children, params }: {
  children: ReactNode;
  params: { matchID: string };
}) {
  const member = await currentMember().catch(() => undefined);
  if (member && !member.nickname) {
    redirect(memberEntry('/onboarding', memberCallback(`/game/${params.matchID}`)));
  }
  const { providers, showTestLogin } = memberSignInOptions();
  const nickname = member?.nickname ?? undefined;
  return (
    <GameMemberProvider value={{ available: Boolean(nickname) || providers.length > 0 || showTestLogin, nickname }}>
      {children}
    </GameMemberProvider>
  );
}
