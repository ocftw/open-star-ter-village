import { renderToStaticMarkup } from 'react-dom/server';
import { revalidatePath } from 'next/cache';
import { redirect, useSearchParams } from 'next/navigation';
import NicknameForm from '@/components/members/NicknameForm';
import ContactPreferenceForm from '@/components/members/ContactPreferenceForm';
import { CONSENT_VERSION } from '@/lib/memberConsent';
import { currentMember } from '@/server/members/auth';
import { memberDatabase } from '@/server/members/database';
import AccountPage from './page';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({ redirect: jest.fn(), useSearchParams: jest.fn() }));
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

afterEach(() => {
  jest.restoreAllMocks();
  jest.mocked(useSearchParams).mockReset();
});

test('shows the member nickname, account menu and saved contact choice', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  const query = jest.fn().mockResolvedValue({ rows: [{ marketing_opt_in: true }] });
  jest.mocked(memberDatabase).mockResolvedValue({ query } as never);
  jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams('saved=1') as never);
  const markup = renderToStaticMarkup(await AccountPage());

  expect(query).toHaveBeenCalledWith(expect.stringContaining('where id = $1'), ['member-1']);
  expect(markup).toContain('Nickname saved');
  expect(markup).toContain('value="村民"');
  expect(markup).toContain('Opt out');
  expect(markup).toContain('Sign out');
  expect(markup).toContain('對戰紀錄 · My matches');
});

test('shows the unavailable notice without looking up a session or touching SQL in off mode', async () => {
  process.env.MATCH_PERSISTENCE = 'off';
  const markup = renderToStaticMarkup(await AccountPage());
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
  renderToStaticMarkup(await AccountPage());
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
  const markup = renderToStaticMarkup(await AccountPage());
  expect(redirect).not.toHaveBeenCalled();
  expect(markup).toContain('Member features are temporarily unavailable');
});

const contactRow = (optedIn: boolean) => ({ rows: [{ marketing_opt_in: optedIn }] });

async function renderAccount(optedIn: boolean, saved?: string) {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  const query = jest.fn().mockResolvedValueOnce(contactRow(optedIn));
  jest.mocked(memberDatabase).mockResolvedValue({ query } as never);
  jest.mocked(useSearchParams).mockReturnValue(new URLSearchParams(saved ? { saved } : {}) as never);
  const markup = renderToStaticMarkup(await AccountPage());
  const { action, optedIn: shown } = jest.mocked(ContactPreferenceForm).mock.lastCall![0];
  return { markup, action, shown, query };
}

test.each([
  [true, '取消訂閱 · Opt out'],
  [false, '訂閱 · Opt in'],
])('passes the stored choice (opted in: %s) to the form', async (optedIn, button) => {
  const { markup, shown } = await renderAccount(optedIn);
  expect(shown).toBe(optedIn);
  expect(markup).toContain(`<button>${button}</button>`);
  expect(markup).not.toContain('role="status"');
});

test.each([
  [true, 'contact-in', 'Preference saved: opted in'],
  [false, 'contact-out', 'Preference saved: opted out'],
])('confirms a save that matches the stored choice (opted in: %s)', async (optedIn, saved, message) => {
  expect((await renderAccount(optedIn, saved)).markup).toContain(message);
});

test.each([
  [true, 'contact-out'],
  [false, 'contact-in'],
])('an old link cannot contradict the stored choice (opted in: %s)', async (optedIn, saved) => {
  expect((await renderAccount(optedIn, saved)).markup).not.toContain('Preference saved');
});

test('shows the unavailable notice and no form when the member query fails', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  jest.mocked(memberDatabase).mockResolvedValue({ query: jest.fn().mockRejectedValue(new Error('down')) } as never);
  const markup = renderToStaticMarkup(await AccountPage());
  expect(markup).toContain('Member features are temporarily unavailable');
  expect(ContactPreferenceForm).not.toHaveBeenCalled();
});

describe('saveContactPreference', () => {
  const post = (value: string) => { const f = new FormData(); f.set('contactOptIn', value); return f; };

  test('opt in writes the three columns with the shared version', async () => {
    const { action, query } = await renderAccount(false);
    query.mockResolvedValueOnce({ rowCount: 1 });
    await action(null, post('on'));
    expect(query).toHaveBeenLastCalledWith(
      'update users set marketing_opt_in = true, consent_version = $1, opt_in_at = now() where id = $2',
      [CONSENT_VERSION, 'member-1'],
    );
    expect(revalidatePath).toHaveBeenCalledWith('/account');
    expect(redirect).toHaveBeenCalledWith('/account?saved=contact-in');
  });

  test('opt out only changes marketing_opt_in', async () => {
    const { action, query } = await renderAccount(true);
    query.mockResolvedValueOnce({ rowCount: 1 });
    await action(null, post('off'));
    expect(query).toHaveBeenLastCalledWith('update users set marketing_opt_in = false where id = $1', ['member-1']);
    expect(redirect).toHaveBeenCalledWith('/account?saved=contact-out');
  });

  test('returns save when no row changes or the update throws', async () => {
    const none = await renderAccount(false);
    none.query.mockResolvedValueOnce({ rowCount: 0 });
    expect(await none.action(null, post('on'))).toBe('save');
    const boom = await renderAccount(true);
    boom.query.mockRejectedValueOnce(new Error('x'));
    expect(await boom.action(null, post('off'))).toBe('save');
    expect(redirect).not.toHaveBeenCalled();
  });

  test('returns save without an update for an unknown value', async () => {
    const { action, query } = await renderAccount(false);
    expect(await action(null, post('toggle'))).toBe('save');
    expect(query).toHaveBeenCalledTimes(1);
  });

  test('returns save without an update when the session has expired since the page loaded', async () => {
    const { action, query } = await renderAccount(true);
    jest.mocked(currentMember).mockResolvedValue(undefined);
    expect(await action(null, post('off'))).toBe('save');
    expect(query).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();
  });
});
