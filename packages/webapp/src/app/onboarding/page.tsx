import { redirect } from 'next/navigation';
import { AppHeader, PaperCard, StickerButton } from '@/components/design';
import NicknameForm, { type NicknameError } from '@/components/members/NicknameForm';
import { memberCallback, memberEntry } from '@/lib/memberCallback';
import { isValidPlayerName } from '@/lib/playerName';
import { currentMember, signOut } from '@/server/members/auth';
import { memberDatabase, memberFeaturesEnabled } from '@/server/members/database';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CONSENT_VERSION = '2026-11-ocf-contact-v1';

function privacyNoticeURL(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

export default async function Onboarding({ searchParams }: { searchParams: { callbackUrl?: string } }) {
  const destination = memberCallback(searchParams.callbackUrl);
  if (!memberFeaturesEnabled()) redirect(destination);
  const member = await currentMember().catch(() => undefined);
  if (!member) redirect(memberEntry('/sign-in', destination));
  if (member.nickname) redirect(destination);

  async function completeOnboarding(_previous: NicknameError, formData: FormData): Promise<NicknameError> {
    'use server';
    try {
      const member = await currentMember();
      if (!member) return 'save';
      if (!member.nickname) {
        const nickname = formData.get('nickname');
        if (typeof nickname !== 'string' || !isValidPlayerName(nickname)) return 'nickname';
        const db = await memberDatabase();
        await db.query(
          `update users set nickname = $1, marketing_opt_in = $2, consent_version = $3, opt_in_at = now()
           where id = $4 and nickname is null`,
          [nickname.trim(), formData.get('contactOptIn') === 'on', CONSENT_VERSION, member.id],
        );
      }
    } catch {
      return 'save';
    }
    redirect(destination);
  }

  async function leaveMemberSession() {
    'use server';
    if (memberFeaturesEnabled() && process.env.AUTH_SECRET) await signOut({ redirectTo: destination });
  }

  return (
    <main>
      <AppHeader />
      <PaperCard className="member-card" padding={28}>
        <h1>設定暱稱 <span className="en-cap">Choose a nickname</span></h1>
        <NicknameForm
          action={completeOnboarding}
          contactDefault={process.env.CONTACT_OPT_IN_DEFAULT === 'true'}
          privacyURL={privacyNoticeURL(process.env.PRIVACY_NOTICE_URL)}
        />
        <form action={leaveMemberSession}>
          <StickerButton type="submit" variant="ghost" size="sm">登出 · Sign out</StickerButton>
        </form>
      </PaperCard>
    </main>
  );
}
