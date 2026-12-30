'use client';

import Link from 'next/link';
import { StickerButton } from '@/components/design';
import { MEMBER_NOTICE_COPY } from '@/components/lobby/LobbyNav';
import { useGameMember } from './GameMemberContext';

/**
 * The member entry for the game-room header: the same markup and copy as
 * `LobbyNav`. 帳號 opens in a new tab so the match keeps running.
 */
export default function HeaderMember({ compact = false }: { compact?: boolean }) {
  const { available, nickname, notice = 'unavailable', signInHref = '/sign-in', signOut } = useGameMember();

  if (!available) {
    const copy = MEMBER_NOTICE_COPY[notice];
    return (
      <small className="lobby-member-notice" title={copy.full} data-testid="header-member">
        <span style={compact ? { whiteSpace: "nowrap" } : undefined}>{compact ? copy.compact : copy.full}</span>
      </small>
    );
  }
  if (nickname && signOut) {
    return (
      <details className="lobby-member game-header-member" data-testid="header-member">
        <summary className="lobby-nickname game-header-nickname">{nickname}</summary>
        <form className="lobby-member-menu" action={signOut}>
          <Link href="/account" target="_blank" rel="noreferrer">帳號 · Account ↗</Link>
          <StickerButton type="submit" variant="ghost" size="sm">登出 · Sign out</StickerButton>
        </form>
      </details>
    );
  }
  return (
    <Link className="btn-sticker sm game-header-signin" href={signInHref} data-testid="header-member">
      {compact ? '登入' : '登入 · Sign in'}
    </Link>
  );
}
