import Link from 'next/link';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { PaperCard } from '@/components/design';
import LobbyNav, { MEMBER_NOTICE_COPY } from '@/components/lobby/LobbyNav';
import NicknameForm, { type NicknameError } from '@/components/members/NicknameForm';
import ContactPreferenceForm, { type ContactPreferenceError } from '@/components/members/ContactPreferenceForm';
import SavedStatus from '@/components/members/SavedStatus';
import { CONSENT_VERSION, privacyNoticeURL } from '@/lib/memberConsent';
import { isValidPlayerName } from '@/lib/playerName';
import { currentMember, leaveMemberSession } from '@/server/members/auth';
import { memberDatabase } from '@/server/members/database';
import { resolveHeaderMember } from '@/server/members/headerMember';
import { memberSignInOptions } from '@/server/members/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function AccountPage() {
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

  async function saveContactPreference(
    _previous: ContactPreferenceError, formData: FormData,
  ): Promise<ContactPreferenceError> {
    'use server';
    const wanted = formData.get('contactOptIn');
    if (wanted !== 'on' && wanted !== 'off') return 'save';
    try {
      const member = await currentMember();
      if (!member?.nickname) return 'save';
      const db = await memberDatabase();
      const result = wanted === 'on'
        ? await db.query(
          'update users set marketing_opt_in = true, consent_version = $1, opt_in_at = now() where id = $2',
          [CONSENT_VERSION, member.id],
        )
        : await db.query('update users set marketing_opt_in = false where id = $1', [member.id]);
      if (!result.rowCount) return 'save';
    } catch {
      return 'save';
    }
    revalidatePath('/account');
    redirect(wanted === 'on' ? '/account?saved=contact-in' : '/account?saved=contact-out');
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
            <SavedStatus value="1">暱稱已儲存 · Nickname saved</SavedStatus>
            {/* Tied to the stored choice, so an old link cannot claim the opposite one. */}
            <SavedStatus value={contactOptIn ? 'contact-in' : 'contact-out'}>
              {contactOptIn ? '訂閱設定已儲存：已訂閱 · Preference saved: opted in' :
                '訂閱設定已儲存：未訂閱 · Preference saved: opted out'}
            </SavedStatus>
            <NicknameForm action={saveNickname} initialNickname={nickname} />
            <ContactPreferenceForm
              action={saveContactPreference}
              optedIn={contactOptIn}
              privacyURL={privacyNoticeURL(process.env.PRIVACY_NOTICE_URL)}
            />
          </>
        ) : <p>{MEMBER_NOTICE_COPY.unavailable.full}</p>}
        <Link href="/lobby">返回大廳 · Back to lobby</Link>
      </PaperCard>
    </main>
  );
}
