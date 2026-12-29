import { NextRequest } from 'next/server';
import { currentMember, handlers } from '@/server/members/auth';
import { MemberDatabaseWakingError } from '@/server/members/database';
import { GET } from './route';

jest.mock('@/server/members/auth', () => ({
  currentMember: jest.fn(),
  handlers: { GET: jest.fn(), POST: jest.fn() },
  memberErrorType: (error: Error) => error.name,
}));

const callback = () => new NextRequest('http://0.0.0.0:3000/api/auth/callback/google?code=private-code&state=private-state');

beforeEach(() => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', DATABASE_URL: 'configured', AUTH_SECRET: 'configured' });
  jest.mocked(currentMember).mockReset().mockResolvedValue(undefined);
  jest.mocked(handlers.GET).mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

test('a callback for a signed-in member returns to sign-in without reaching Auth.js, which would link the account', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: '村民' });
  const response = await GET(callback());

  expect(response.status).toBe(303);
  // Relative, so the internal host never reaches the browser.
  expect(response.headers.get('location')).toBe('/sign-in?error=signed-in');
  expect(handlers.GET).not.toHaveBeenCalled();
  expect(jest.mocked(console.warn).mock.calls).toEqual([
    ['Member sign-in callback refused', { type: 'AlreadySignedIn' }],
  ]);
});

test('a callback for a signed-out visitor is left to Auth.js', async () => {
  const handled = new Response(null, { status: 302 });
  jest.mocked(handlers.GET).mockResolvedValue(handled);
  await expect(GET(callback())).resolves.toBe(handled);
});

test.each([
  [new MemberDatabaseWakingError(), 'waking', 'MemberDatabaseWakingError'],
  [new Error('private detail'), 'retry', 'Error'],
])('a callback whose session lookup fails (%s) asks for a retry and never reaches Auth.js', async (error, code, type) => {
  jest.mocked(currentMember).mockRejectedValue(error);
  const response = await GET(callback());

  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(`/sign-in?error=${code}`);
  expect(handlers.GET).not.toHaveBeenCalled();
  expect(jest.mocked(console.error).mock.calls).toEqual([['Member authentication request failed', { type }]]);
});

test('a failure on any other auth route is still a 503', async () => {
  jest.mocked(handlers.GET).mockRejectedValue(new Error('private detail'));
  const response = await GET(new NextRequest('http://localhost:3000/api/auth/providers'));
  expect(response.status).toBe(503);
});
