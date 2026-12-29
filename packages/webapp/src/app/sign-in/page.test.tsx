import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { currentMember, signIn } from '@/server/members/auth';
import { MemberDatabaseWakingError } from '@/server/members/database';
import SignInPage from './page';

jest.mock('next/headers', () => ({ cookies: jest.fn() }));
jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
jest.mock('next-auth', () => ({ AuthError: class AuthError extends Error {} }));
jest.mock('@/server/members/auth', () => ({ currentMember: jest.fn(), signIn: jest.fn(), signOut: jest.fn() }));
jest.mock('@/server/members/providers', () => ({
  memberSignInOptions: () => ({ authEnabled: true, providers: [{ id: 'google', name: 'Google' }], showTestLogin: false }),
}));

const member = { id: 'member-1', nickname: '村民' };
const setCookie = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(currentMember).mockReset().mockResolvedValue(undefined);
  // Next.js's redirect() throws to stop rendering or the server action.
  jest.mocked(redirect).mockImplementation((url) => { throw new Error(`redirect ${url}`); });
  jest.mocked(cookies).mockReturnValue({
    get: () => ({ name: 'osv.sign-in-return', value: '/game/match-1' }), set: setCookie,
  } as unknown as ReturnType<typeof cookies>);
});

const render = async (searchParams: Parameters<typeof SignInPage>[0]['searchParams']) =>
  renderToStaticMarkup(await SignInPage({ searchParams }));

/** The provider form's server action, found in the rendered element tree. */
function providerAction(node: ReactNode): ((form: FormData) => Promise<void>) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const { props, type } = child as ReactElement<{ action?: unknown; children?: ReactNode }>;
    if (type === 'form' && typeof props.action === 'function') return props.action as (form: FormData) => Promise<void>;
    const found = providerAction(props.children);
    if (found) return found;
  }
}

test('a signed-in member sent back from a provider sees why, and can continue or sign out', async () => {
  jest.mocked(currentMember).mockResolvedValue(member);
  const markup = await render({ error: 'signed-in' });

  expect(markup).toContain('你已經登入，要換帳號請先登出');
  expect(markup).toContain('Sign out and switch');
  expect(markup).toContain('href="/game/match-1"');
  expect(markup).not.toContain('value="google"');
  expect(markup).not.toContain('Continue as guest');
});

test('a signed-in member who opens sign-in normally still goes straight to their destination', async () => {
  jest.mocked(currentMember).mockResolvedValue(member);
  await expect(render({ callbackUrl: '/game/match-1' })).rejects.toThrow('redirect /game/match-1');
});

test('after signing out, a leftover signed-in code shows the providers without an error', async () => {
  const markup = await render({ error: 'signed-in' });
  expect(markup).toContain('value="google"');
  expect(markup).not.toContain('role="alert"');
});

test.each([
  [new MemberDatabaseWakingError(), 'The member database is waking up'],
  [new Error('private detail'), 'Member features are temporarily unavailable'],
])('a failed session lookup (%s) offers a retry instead of the providers', async (error, notice) => {
  jest.mocked(currentMember).mockRejectedValue(error);
  const markup = await render({ callbackUrl: '/game/match-1' });

  expect(markup).toContain(notice);
  expect(markup).toContain('Try again</button>');
  expect(markup).toContain('name="callbackUrl" value="/game/match-1"');
  expect(markup).not.toContain('value="google"');
});

test.each([
  ['signed in from another tab', () => jest.mocked(currentMember).mockResolvedValue(member), 'signed-in'],
  ['lookup fails during a wake', () => jest.mocked(currentMember).mockRejectedValue(new MemberDatabaseWakingError()), 'waking'],
])('a provider button on a stale page does not start OAuth: %s', async (_name, change, code) => {
  const action = providerAction(await SignInPage({ searchParams: { callbackUrl: '/game/match-1' } }))!;
  change();
  const form = new FormData();
  form.set('provider', 'google');

  await expect(action(form)).rejects.toThrow(`redirect /sign-in?callbackUrl=%2Fgame%2Fmatch-1&error=${code}`);
  expect(signIn).not.toHaveBeenCalled();
});

test('a provider button starts OAuth for a signed-out visitor', async () => {
  const action = providerAction(await SignInPage({ searchParams: { callbackUrl: '/game/match-1' } }))!;
  const form = new FormData();
  form.set('provider', 'google');
  await action(form);

  expect(signIn).toHaveBeenCalledWith('google', { redirectTo: '/onboarding?callbackUrl=%2Fgame%2Fmatch-1' });
});
