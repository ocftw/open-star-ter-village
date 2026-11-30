import { renderToStaticMarkup } from 'react-dom/server';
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
  default: ({ initialNickname }: { initialNickname: string }) => <input aria-label="Nickname" defaultValue={initialNickname} />,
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
