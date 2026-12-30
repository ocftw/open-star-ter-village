'use client';

import type { MemberNotice } from '@/components/lobby/LobbyNav';
import { createContext, useContext, type ReactNode } from 'react';

interface GameMember {
  available: boolean;
  nickname?: string;
  /**
   * The session lookup failed (the member database is waking). The visitor
   * may well be signed in, so seat-taking actions wait instead of joining as
   * a guest without the member link their sign-in was meant to give.
   */
  sessionUnavailable?: boolean;
  /** Header entry: which notice to show when member features are not available. */
  notice?: MemberNotice;
  /** Sign-in (or onboarding) link that returns to this game room. */
  signInHref?: string;
  /** Signs out and returns to this game room. */
  signOut?: () => Promise<void>;
}

export const SESSION_UNAVAILABLE_COPY =
  '暫時無法確認你的登入，請稍後重新整理 · We could not check your sign-in. Reload in a few seconds.';

const GameMemberContext = createContext<GameMember>({ available: false });

export function GameMemberProvider({ value, children }: { value: GameMember; children: ReactNode }) {
  return <GameMemberContext.Provider value={value}>{children}</GameMemberContext.Provider>;
}

export function useGameMember() {
  return useContext(GameMemberContext);
}
