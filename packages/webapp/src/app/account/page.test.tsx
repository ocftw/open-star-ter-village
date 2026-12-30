import { renderToStaticMarkup } from 'react-dom/server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import NicknameForm from '@/components/members/NicknameForm';
import ContactPreferenceForm from '@/components/members/ContactPreferenceForm';
import { CONSENT_VERSION } from '@/lib/memberConsent';
import { currentMember } from '@/server/members/auth';
import { memberDatabase } from '@/server/members/database';
import AccountPage from './page';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
jest.mock('@/server/members/auth', () => ({ currentMember: jest.fn(), leaveMemberSession: jest.fn() }));
jest.mock('@/server/members/database', () => ({
  ...jest.requireActual('@/server/members/database'), memberDatabase: jest.fn(),
}));
jest.mock('next-auth/providers/google', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('next-auth/providers/github', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/components/members/ContactPreferenceForm', () => ({
  __esModule: true,
  default: jest.fn(({ optedIn }: { optedIn: boolean }) => <button>{optedIn ? '取消訂閱 · Opt out' : '訂閱 · Opt in'}</button>),
}));
jest.mock('@/components/members/NicknameForm', () => ({
  __esModule: true,
  default: jest.fn(({ initialNickname }: { initialNickname: string }) =>
    <input aria-label="Nickname" defaultValue={initialNickname} />),
}));

beforeEach(() => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', DATABASE_URL: 'configured', AUTH_SECRET: 'configured' });
  jest.clearAllMocks();
});

afterEach(() => jest.restoreAllMocks());

test('shows the member nickname, account menu and saved contact choice', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  const query = jest.fn().mockResolvedValue({ rows: [{ marketing_opt_in: true }] });
  jest.mocked(memberDatabase).mockResolvedValue({ query } as never);
  const markup = renderToStaticMarkup(await AccountPage({ searchParams: { saved: '1' } }));

  expect(query).toHaveBeenCalledWith(expect.stringContaining('where id = $1'), ['member-1']);
  expect(markup).toContain('Nickname saved');
  expect(markup).toContain('value="村民"');
  expect(markup).toContain('Opt out');
  expect(markup).toContain('Sign out');
  expect(markup).not.toContain('My matches');
});

test('shows the unavailable notice without looking up a session or touching SQL in off mode', async () => {
  process.env.MATCH_PERSISTENCE = 'off';
  const markup = renderToStaticMarkup(await AccountPage({ searchParams: {} }));
  expect(markup).toContain('Member features are temporarily unavailable');
  expect(markup).not.toContain('Sign out');
  expect(currentMember).not.toHaveBeenCalled();
  expect(memberDatabase).not.toHaveBeenCalled();
});

test('validates nickname edits and refreshes the lobby after saving for the signed-in member', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  const query = jest.fn().mockResolvedValueOnce({ rows: [{ marketing_opt_in: false }] })
    .mockResolvedValueOnce({ rowCount: 1 });
  jest.mocked(memberDatabase).mockResolvedValue({ query } as never);
  renderToStaticMarkup(await AccountPage({ searchParams: {} }));
  const { action } = jest.mocked(NicknameForm).mock.calls[0][0];

  const form = new FormData();
  for (const invalid of ['   ', 'x'.repeat(21)]) {
    form.set('nickname', invalid);
    await expect(action(null, form)).resolves.toBe('nickname');
  }
  expect(query).toHaveBeenCalledTimes(1);

  const valid = '星'.repeat(20);
  form.set('nickname', ` ${valid} `);
  form.set('userId', 'untrusted-other-member');
  await action(null, form);
  expect(query).toHaveBeenLastCalledWith('update users set nickname = $1 where id = $2', [valid, 'member-1']);
  expect(revalidatePath).toHaveBeenCalledWith('/lobby');
  expect(redirect).toHaveBeenCalledWith('/account?saved=1');
});

test('a failed session lookup (database waking) shows the unavailable notice, not the sign-in redirect', async () => {
  jest.mocked(currentMember).mockRejectedValue(new Error('The member database is waking up.'));
  const markup = renderToStaticMarkup(await AccountPage({ searchParams: {} }));
  expect(redirect).not.toHaveBeenCalled();
  expect(markup).toContain('Member features are temporarily unavailable');
});

async function contactAction(optedIn: boolean, query: jest.Mock) {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  jest.mocked(memberDatabase).mockResolvedValue({ query } as never);
  const markup = renderToStaticMarkup(await AccountPage({ searchParams: {} }));
  const { action } = jest.mocked(ContactPreferenceForm).mock.calls[0][0];
  return { markup, action };
}

test('shows the opt out button for an opted-in member and opt in for an opted-out member', async () => {
  const optedIn = await contactAction(true, jest.fn().mockResolvedValue({ rows: [{ marketing_opt_in: true }] }));
  expect(jest.mocked(ContactPreferenceForm).mock.calls[0][0].optedIn).toBe(true);
  expect(optedIn.markup).toContain('取消訂閱 · Opt out');
  jest.mocked(ContactPreferenceForm).mockClear();
  const out = await contactAction(false, jest.fn().mockResolvedValue({ rows: [{ marketing_opt_in: false }] }));
  expect(jest.mocked(ContactPreferenceForm).mock.calls[0][0].optedIn).toBe(false);
  expect(out.markup).toContain('訂閱 · Opt in');
});

test('renders the contact saved status lines', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  jest.mocked(memberDatabase).mockResolvedValue({
    query: jest.fn().mockResolvedValue({ rows: [{ marketing_opt_in: true }] }),
  } as never);
  const inMarkup = renderToStaticMarkup(await AccountPage({ searchParams: { saved: 'contact-in' } }));
  expect(inMarkup).toContain('Preference saved: opted in');
  const outMarkup = renderToStaticMarkup(await AccountPage({ searchParams: { saved: 'contact-out' } }));
  expect(outMarkup).toContain('Preference saved: opted out');
});

test('shows the unavailable notice and no form when the member query fails', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  jest.mocked(memberDatabase).mockResolvedValue({ query: jest.fn().mockRejectedValue(new Error('down')) } as never);
  const markup = renderToStaticMarkup(await AccountPage({ searchParams: {} }));
  expect(markup).toContain('Member features are temporarily unavailable');
  expect(ContactPreferenceForm).not.toHaveBeenCalled();
});

describe('saveContactPreference', () => {
  const lookup = { rows: [{ marketing_opt_in: false }] };
  const post = (value: string) => { const f = new FormData(); f.set('contactOptIn', value); return f; };

  test('opt in writes the three columns with the shared version', async () => {
    const query = jest.fn().mockResolvedValueOnce(lookup).mockResolvedValueOnce({ rowCount: 1 });
    const { action } = await contactAction(false, query);
    await action(null, post('on'));
    expect(query).toHaveBeenLastCalledWith(
      'update users set marketing_opt_in = true, consent_version = $1, opt_in_at = now() where id = $2',
      [CONSENT_VERSION, 'member-1'],
    );
    expect(revalidatePath).toHaveBeenCalledWith('/account');
    expect(redirect).toHaveBeenCalledWith('/account?saved=contact-in');
  });

  test('opt out only changes marketing_opt_in', async () => {
    const query = jest.fn().mockResolvedValueOnce(lookup).mockResolvedValueOnce({ rowCount: 1 });
    const { action } = await contactAction(false, query);
    await action(null, post('off'));
    expect(query).toHaveBeenLastCalledWith('update users set marketing_opt_in = false where id = $1', ['member-1']);
    expect(redirect).toHaveBeenCalledWith('/account?saved=contact-out');
  });

  test('returns save for no row, a thrown error or an unknown value', async () => {
    const none = jest.fn().mockResolvedValueOnce(lookup).mockResolvedValueOnce({ rowCount: 0 });
    expect(await (await contactAction(false, none)).action(null, post('on'))).toBe('save');
    const boom = jest.fn().mockResolvedValueOnce(lookup).mockRejectedValueOnce(new Error('x'));
    expect(await (await contactAction(false, boom)).action(null, post('off'))).toBe('save');
    const ok = jest.fn().mockResolvedValueOnce(lookup);
    expect(await (await contactAction(false, ok)).action(null, post('toggle'))).toBe('save');
    expect(redirect).not.toHaveBeenCalled();
  });
});
