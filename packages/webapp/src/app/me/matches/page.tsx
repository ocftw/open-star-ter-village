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

/** A positive integer, else the first page. */
function pageNumber(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}$/.test(value)) return 1;
  return Number(value);
}

const pageHref = (page: number) => (page <= 1 ? DESTINATION : `${DESTINATION}?page=${page}`);

/** No page in that direction: the same button, greyed out and not a link. */
function PageLink({ page, children }: { page?: number; children: string }) {
  if (page === undefined) return <span className="btn-sticker ghost sm" aria-disabled="true">{children}</span>;
  return <Link className="btn-sticker ghost sm" href={pageHref(page)}>{children}</Link>;
}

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
      <div className="page-pad match-history">
        <h1>對戰紀錄 <span className="en-cap">My matches</span></h1>
        <p className="match-history-note">
          只列出會員開的房間。訪客開的房間不會保存。
          <span className="en-cap">Only member-hosted games are saved.</span>
        </p>
        {history.entries.length === 0 ? (
          <div data-testid="match-history-empty">
            <p>
              {page > 1 ? '這一頁沒有紀錄。' : '還沒有對戰紀錄。登入後開房或加入會員開的房間，就會出現在這裡。'}
              <span className="en-cap"> {page > 1 ? 'No games on this page.' : 'No saved games yet.'}</span>
            </p>
            {page === 1 && <Link className="btn-sticker sm" href="/lobby">開始遊戲 · Play</Link>}
          </div>
        ) : (
          <ul className="match-history-list">
            {history.entries.map((entry) => <MatchHistoryRow key={entry.matchID} entry={entry} />)}
          </ul>
        )}
        {(page > 1 || history.hasNext) && (
          <nav className="match-history-pages" aria-label="分頁 Pages">
            <PageLink page={page > 1 ? page - 1 : undefined}>較新 · Newer</PageLink>
            <PageLink page={history.hasNext ? page + 1 : undefined}>較舊 · Older</PageLink>
          </nav>
        )}
      </div>
    </main>
  );
}
