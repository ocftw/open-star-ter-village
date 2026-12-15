import { renderToStaticMarkup } from 'react-dom/server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import NicknameForm from '@/components/members/NicknameForm';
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
  expect(markup).toContain('Opted in');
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
