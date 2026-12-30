import Link from 'next/link';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { PaperCard } from '@/components/design';
import LobbyNav, { MEMBER_NOTICE_COPY } from '@/components/lobby/LobbyNav';
import NicknameForm, { type NicknameError } from '@/components/members/NicknameForm';
import { isValidPlayerName } from '@/lib/playerName';
import { currentMember, leaveMemberSession } from '@/server/members/auth';
import { memberDatabase } from '@/server/members/database';
import { resolveHeaderMember } from '@/server/members/headerMember';
import { memberSignInOptions } from '@/server/members/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function AccountPage({ searchParams }: { searchParams: { saved?: string } }) {
  const { authEnabled } = memberSignInOptions();
  let member;
  let contactOptIn: boolean | undefined;
  if (authEnabled) {
    member = await currentMember().catch(() => null);
    if (member === undefined) redirect('/sign-in');
    if (member && !member.nickname) redirect('/onboarding');
    if (member?.nickname) {
      try {
        const db = await memberDatabase();
        const { rows } = await db.query<{ marketing_opt_in: boolean }>(
          'select marketing_opt_in from users where id = $1', [member.id],
        );
        contactOptIn = rows[0]?.marketing_opt_in;
      } catch {
        // Render the unavailable notice when the account database cannot be read.
      }
    }
  }

  async function saveNickname(_previous: NicknameError, formData: FormData): Promise<NicknameError> {
    'use server';
    const nickname = formData.get('nickname');
    if (typeof nickname !== 'string' || !isValidPlayerName(nickname)) return 'nickname';
    try {
      const member = await currentMember();
      if (!member?.nickname) return 'save';
      const db = await memberDatabase();
      const result = await db.query('update users set nickname = $1 where id = $2', [nickname.trim(), member.id]);
      if (!result.rowCount) return 'save';
    } catch {
      return 'save';
    }
    revalidatePath('/lobby');
    redirect('/account?saved=1');
  }

  const nickname = member?.nickname;
  const headerMember = nickname ? await resolveHeaderMember('/lobby') : undefined;
  return (
    <main>
      <LobbyNav member={headerMember?.nickname ? { ...headerMember, signOut: leaveMemberSession } : undefined} />
      <PaperCard className="member-card" padding={28}>
        <h1>帳號 <span className="en-cap">Account</span></h1>
        {nickname && contactOptIn !== undefined ? (
          <>
            {searchParams.saved === '1' && <p role="status">暱稱已儲存 · Nickname saved</p>}
            <NicknameForm action={saveNickname} initialNickname={nickname} />
            <p>OCF 最新消息與教學素材 · OCF news and teaching materials<br />
              {contactOptIn ? '已訂閱 · Opted in' : '未訂閱 · Opted out'}
            </p>
          </>
        ) : <p>{MEMBER_NOTICE_COPY.unavailable.full}</p>}
        <Link href="/lobby">返回大廳 · Back to lobby</Link>
      </PaperCard>
    </main>
  );
}
