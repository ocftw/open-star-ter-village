import { memberEntry } from '@/lib/memberCallback';
import { currentMember } from './auth';
import { memberSignInOptions } from './providers';
import type { MemberNotice } from '@/components/lobby/LobbyNav';

export interface HeaderMember {
  available: boolean;
  notice: MemberNotice;
  nickname?: string;
  /** Verified member ID, for server-side lookups only; never passed to a client component. */
  userId?: string;
  signInHref: string;
  /** The session lookup failed: the visitor may be signed in, so this is not "signed out". */
  sessionUnavailable: boolean;
  /** A member session exists but the member has not chosen a nickname yet. */
  needsNickname: boolean;
}

/**
 * Resolves the member state shared by every header. `destination` is a
 * `memberCallback` value: where sign-in / onboarding returns to.
 */
export async function resolveHeaderMember(destination: string): Promise<HeaderMember> {
  let sessionUnavailable = false;
  const member = await currentMember().catch(() => {
    sessionUnavailable = true;
    return undefined;
  });
  const { authEnabled, providers, showTestLogin } = memberSignInOptions();
  const nickname = member?.nickname ?? undefined;
  const needsNickname = Boolean(member) && !nickname;
  return {
    available: !sessionUnavailable && (Boolean(nickname) || providers.length > 0 || showTestLogin),
    // Off/unconfigured persistence is "temporarily unavailable"; persistence on
    // but no sign-in provider yet is "coming soon".
    notice: authEnabled && !sessionUnavailable ? 'coming-soon' : 'unavailable',
    nickname,
    userId: member?.id,
    signInHref: memberEntry(needsNickname ? '/onboarding' : '/sign-in', destination),
    sessionUnavailable,
    needsNickname,
  };
}
