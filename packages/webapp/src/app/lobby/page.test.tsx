import { renderToStaticMarkup } from 'react-dom/server';
import { currentMember } from '@/server/members/auth';
import { listOngoingSeats } from '@/server/members/memberMatches';
import LobbyPage from './page';

jest.mock('next/navigation', () => ({ useRouter: jest.fn(), redirect: jest.fn() }));
jest.mock('@/server/members/auth', () => ({ currentMember: jest.fn(), leaveMemberSession: jest.fn() }));
jest.mock('@/server/members/memberMatches', () => ({ listOngoingSeats: jest.fn() }));
jest.mock('next-auth/providers/google', () => ({ __esModule: true, default: () => ({ id: 'google' }) }));
jest.mock('next-auth/providers/github', () => ({ __esModule: true, default: () => ({ id: 'github' }) }));

beforeEach(() => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', DATABASE_URL: 'configured' });
  jest.mocked(currentMember).mockReset().mockResolvedValue(undefined);
});

afterEach(() => jest.restoreAllMocks());

test.each([
  { env: { AUTH_TEST_LOGIN: '1' }, notice: 'Member features are temporarily unavailable' },
  { env: { AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured' }, notice: 'Member sign-in is coming soon' },
  { env: { NODE_ENV: 'production', AUTH_SECRET: 'configured', AUTH_TEST_LOGIN: '1' }, notice: 'Member sign-in is coming soon' },
])('hides guest sign-in and persistence prompts without a usable sign-in method (%j)', async ({ env, notice }) => {
  Object.assign(process.env, env);
  const lobby = renderToStaticMarkup(await LobbyPage({}));

  // Same copy as /sign-in for the same configuration.
  expect(lobby).toContain(notice);
  expect(lobby).not.toContain('href="/sign-in"');
  expect(lobby).not.toContain('Sign in to keep this game safe');
});

test('offers guest sign-in with a fully configured OAuth provider', async () => {
  Object.assign(process.env, { AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured', AUTH_GOOGLE_SECRET: 'configured' });
  const lobby = renderToStaticMarkup(await LobbyPage({}));

  expect(lobby).toContain('href="/sign-in"');
  expect(lobby).toContain('Sign in to keep this game safe');
});

test('a failed session lookup shows the unavailable notice and holds creation, never a guest lobby', async () => {
  Object.assign(process.env, { AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured', AUTH_GOOGLE_SECRET: 'configured' });
  jest.mocked(currentMember).mockRejectedValue(new Error('The member database is waking up.'));
  const lobby = renderToStaticMarkup(await LobbyPage({}));

  expect(lobby).toContain('Member features are temporarily unavailable');
  expect(lobby).toContain('We could not check your sign-in');
  expect(lobby).not.toContain('Sign in to keep this game safe');
  expect(lobby).toMatch(/<button[^>]*disabled=""[^>]*>建立房間 · Create/);
});

describe('your ongoing games on the lobby page', () => {
  beforeEach(() => {
    Object.assign(process.env, { AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured', AUTH_GOOGLE_SECRET: 'configured' });
    jest.mocked(currentMember).mockResolvedValue({ id: 'member-secret-id', nickname: 'Dana' });
    jest.mocked(listOngoingSeats).mockReset();
  });

  it('lists the signed-in member\'s seats without their member ID', async () => {
    jest.mocked(listOngoingSeats).mockResolvedValue([{ matchID: 'm1', createdAt: '2027-01-01T01:02:03.000Z', playerName: 'Dana', otherPlayers: [], playerID: '0' }]);
    const html = renderToStaticMarkup(await LobbyPage({}));
    expect(listOngoingSeats).toHaveBeenCalledWith('member-secret-id');
    expect(html).toContain('href="/game/m1"');
    expect(html).not.toContain('member-secret-id');
  });

  it('still renders the lobby with one line when the lookup fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(listOngoingSeats).mockRejectedValue(new Error('waking'));
    const html = renderToStaticMarkup(await LobbyPage({}));
    expect(html).toContain('Could not load your games. Reload to try again.');
    expect(html).toContain('建立房間 · Create');
  });

  it('does not look anything up for a visitor', async () => {
    jest.mocked(currentMember).mockResolvedValue(undefined);
    const html = renderToStaticMarkup(await LobbyPage({}));
    expect(listOngoingSeats).not.toHaveBeenCalled();
    expect(html).not.toContain('你進行中的對局');
  });
});
