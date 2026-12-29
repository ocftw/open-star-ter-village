import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { AuthError } from 'next-auth';
import { AppHeader, PaperCard, StickerButton } from '@/components/design';
import { MEMBER_NOTICE_COPY } from '@/components/lobby/LobbyNav';
import { memberCallback, memberEntry } from '@/lib/memberCallback';
import { currentMember, signIn, signOut } from '@/server/members/auth';
import { MemberDatabaseWakingError } from '@/server/members/database';
import { memberSignInOptions } from '@/server/members/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RETURN_COOKIE = 'osv.sign-in-return';

export default async function SignInPage({
  searchParams,
}: { searchParams: { error?: string; callbackUrl?: string; reauth?: string } }) {
  const { authEnabled, providers, showTestLogin } = memberSignInOptions();
  const destination = memberCallback(searchParams.callbackUrl ??
    (searchParams.error ? cookies().get(RETURN_COOKIE)?.value : undefined));
  let member;
  // A failed lookup is not "signed out": offering providers then would send a
  // signed-in member through OAuth only to be refused at the callback.
  let lookupFailure: 'waking' | 'unavailable' | undefined;
  try {
    member = await currentMember();
  } catch (error) {
    lookupFailure = error instanceof MemberDatabaseWakingError ? 'waking' : 'unavailable';
  }
  const alreadySignedIn = Boolean(member && searchParams.error === 'signed-in');
  const reauthenticating = Boolean(member && searchParams.reauth === '1');
  const memberHome = member && !member.nickname ? memberEntry('/onboarding', destination) : destination;
  if (member && !alreadySignedIn && !reauthenticating) redirect(memberHome);
  const canSignIn = !member && !lookupFailure;

  const providerButtons = providers.map((provider) => typeof provider === 'function' ? provider() : provider);

  async function signInWithProvider(formData: FormData) {
    'use server';
    const provider = formData.get('provider');
    const available = memberSignInOptions().providers.map((option) => typeof option === 'function' ? option() : option);
    if (typeof provider !== 'string' || !available.some(({ id }) => id === provider)) {
      redirect(memberEntry('/sign-in', destination, 'retry'));
    }
    // This tab may be older than a sign-in made in another one.
    let signedIn;
    try {
      signedIn = await currentMember();
    } catch (error) {
      redirect(memberEntry('/sign-in', destination, error instanceof MemberDatabaseWakingError ? 'waking' : 'retry'));
    }
    if (signedIn) redirect(memberEntry('/sign-in', destination, 'signed-in'));
    // Auth.js's error redirect carries only an error code. Keep the safe return
    // path in a short-lived cookie for that redirect.
    cookies().set(RETURN_COOKIE, destination, { path: '/sign-in', httpOnly: true, sameSite: 'lax', maxAge: 30 * 60 });
    try {
      await signIn(provider, { redirectTo: memberEntry('/onboarding', destination) });
    } catch (error) {
      // Auth.js loads its configuration, which opens the member database,
      // before it starts OAuth. On a fresh process during a wake that gives
      // up after the checkout wait; ask for a retry in a few seconds. Every
      // other error, including Next.js's own NEXT_REDIRECT, is rethrown.
      if (error instanceof MemberDatabaseWakingError) redirect(memberEntry('/sign-in', destination, 'waking'));
      if (error instanceof AuthError) redirect(memberEntry('/sign-in', destination, 'retry'));
      throw error;
    }
  }

  async function restartSignIn() {
    'use server';
    if (memberSignInOptions().authEnabled) {
      await signOut({ redirectTo: memberEntry('/sign-in', destination) });
    }
    redirect(destination);
  }

  return (
    <main>
      <AppHeader />
      <PaperCard className="member-card" padding={28}>
        <h1>會員登入 <span className="en-cap">Sign in</span></h1>
        {alreadySignedIn ? (
          <p className="member-error" role="alert">
            你已經登入，要換帳號請先登出。 You are already signed in. To switch accounts, sign out first.
          </p>
        ) : lookupFailure === 'waking' || (!lookupFailure && searchParams.error === 'waking') ? (
          <p className="member-error" role="alert">
            會員資料庫正在啟動，請幾秒後再試一次。 The member database is waking up. Try again in a few seconds.
          </p>
        ) : lookupFailure ? (
          <p className="member-error" role="alert">{MEMBER_NOTICE_COPY.unavailable.full}</p>
        ) : searchParams.error && searchParams.error !== 'signed-in' && (
          <p className="member-error" role="alert">
            登入未完成，請再試一次。 Sign-in did not complete. Try again.
          </p>
        )}
        {!authEnabled && <p>{MEMBER_NOTICE_COPY.unavailable.full}</p>}
        {authEnabled && providerButtons.length === 0 && !showTestLogin && (
          <p>{MEMBER_NOTICE_COPY['coming-soon'].full}</p>
        )}
        {(alreadySignedIn || reauthenticating) && (
          <form action={restartSignIn}>
            <StickerButton type="submit">
              {alreadySignedIn ? '登出並換帳號 · Sign out and switch' : '重新登入 · Sign in again'}
            </StickerButton>
          </form>
        )}
        {lookupFailure && (
          <form action="/sign-in" method="get">
            <input type="hidden" name="callbackUrl" value={destination} />
            <StickerButton type="submit">再試一次 · Try again</StickerButton>
          </form>
        )}
        {canSignIn && providerButtons.length > 0 && (
          <form action={signInWithProvider} className="member-card-actions">
            {providerButtons.map(({ id, name }) => (
              <StickerButton key={id} type="submit" name="provider" value={id}>
                {searchParams.error ? '重試' : '登入'} {name} · {searchParams.error ? 'Retry' : 'Sign in with'} {name}
              </StickerButton>
            ))}
          </form>
        )}
        {canSignIn && showTestLogin && (
          <form action="/api/test-login" method="post">
            <input type="hidden" name="callbackUrl" value={destination} />
            <StickerButton type="submit">
              {searchParams.error ? '重試測試登入 · Retry test sign in' : '測試登入 · Test sign in'}
            </StickerButton>
          </form>
        )}
        {alreadySignedIn
          ? <Link href={memberHome}>以目前帳號繼續 · Continue with this account</Link>
          : <Link href={destination}>以訪客身分繼續 · Continue as guest</Link>}
      </PaperCard>
    </main>
  );
}
