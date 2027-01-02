import Link from 'next/link';
import { redirect } from 'next/navigation';
import { PaperCard } from '@/components/design';
import LobbyNav, { MEMBER_NOTICE_COPY, type MemberNotice } from '@/components/lobby/LobbyNav';
import MatchHistoryRow from '@/components/members/MatchHistoryRow';
import { leaveMemberSession } from '@/server/members/auth';
import { resolveHeaderMemberWithId } from '@/server/members/headerMember';
import { listMemberMatches } from '@/server/members/memberMatches';
import { memberEntry } from '@/lib/memberCallback';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DESTINATION = '/me/matches';
const GUEST_NOTE = '訪客開的房間不列入。 · Rooms opened by guests are not listed.';

/** A positive integer, else the first page. */
function pageNumber(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}$/.test(value)) return 1;
  return Number(value);
}

const pageHref = (page: number) => (page <= 1 ? DESTINATION : `${DESTINATION}?page=${page}`);

export default async function MyMatchesPage({ searchParams }: { searchParams?: { page?: string | string[] } }) {
  const { header, userId } = await resolveHeaderMemberWithId(DESTINATION);
  if (header.needsNickname) redirect(memberEntry('/onboarding', DESTINATION));
  if (!userId && !header.sessionUnavailable && header.available) redirect(memberEntry('/sign-in', DESTINATION));

  const nav = (
    <LobbyNav
      member={{ available: header.available, notice: header.notice, nickname: header.nickname, signInHref: header.signInHref, signOut: leaveMemberSession }}
    />
  );
  const notice = (kind: MemberNotice = header.notice) => (
    <main>
      {nav}
      <PaperCard className="member-card" padding={28}>
        <h1>對戰紀錄 <span className="en-cap">My matches</span></h1>
        <p data-testid="match-history-notice">{MEMBER_NOTICE_COPY[kind].full}</p>
        <Link href="/lobby">返回大廳 · Back to lobby</Link>
      </PaperCard>
    </main>
  );
  if (!userId || !header.nickname || header.sessionUnavailable) return notice();

  const page = pageNumber(Array.isArray(searchParams?.page) ? undefined : searchParams?.page);
  let history;
  try {
    history = await listMemberMatches(userId, page);
  } catch {
    console.warn('Match history lookup failed');
    return notice('unavailable');
  }

  return (
    <main>
      {nav}
      <PaperCard className="member-card" padding={28}>
        <h1>對戰紀錄 <span className="en-cap">My matches</span></h1>
        <p style={{ fontSize: 13, color: 'var(--ink-soft)' }}>{GUEST_NOTE}</p>
        {history.entries.length === 0 ? (
          <div data-testid="match-history-empty">
            <p>
              {page > 1 ? '這一頁沒有紀錄。' : '還沒有對戰紀錄。登入後開房或加入會員開的房間，就會出現在這裡。'}
              <span className="en-cap"> {page > 1 ? 'No games on this page.' : 'No saved games yet.'}</span>
            </p>
            {page === 1 && <Link className="btn-sticker sm" href="/lobby">開始遊戲 · Play</Link>}
          </div>
        ) : (
          <ul style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {history.entries.map((entry) => <MatchHistoryRow key={entry.matchID} entry={entry} />)}
          </ul>
        )}
        {(page > 1 || history.hasNext) && (
          <nav aria-label="分頁" style={{ display: 'flex', gap: 16, marginTop: 16 }}>
            {page > 1 && <Link href={pageHref(page - 1)}>較新 · Newer</Link>}
            {history.hasNext && <Link href={pageHref(page + 1)}>較舊 · Older</Link>}
          </nav>
        )}
        <Link href="/lobby">返回大廳 · Back to lobby</Link>
      </PaperCard>
    </main>
  );
}
