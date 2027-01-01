import { currentMember } from './auth';
import { resolveHeaderMember, resolveHeaderMemberWithId } from './headerMember';

jest.mock('./auth', () => ({ currentMember: jest.fn() }));
jest.mock('next-auth/providers/google', () => ({ __esModule: true, default: () => ({ id: 'google' }) }));
jest.mock('next-auth/providers/github', () => ({ __esModule: true, default: () => ({ id: 'github' }) }));

const oauth = { NODE_ENV: 'test', DATABASE_URL: 'configured', AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured', AUTH_GOOGLE_SECRET: 'configured' };

beforeEach(() => {
  jest.replaceProperty(process, 'env', oauth as never);
  jest.mocked(currentMember).mockReset().mockResolvedValue(undefined);
});

test('signed out: a sign-in link back to the page', async () => {
  expect(await resolveHeaderMember('/rules')).toMatchObject({
    available: true, nickname: undefined, signInHref: '/sign-in?callbackUrl=%2Frules', sessionUnavailable: false, needsNickname: false,
  });
});

test('signed in: the nickname', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'm1', nickname: 'Dana' });
  expect(await resolveHeaderMember('/')).toMatchObject({ available: true, nickname: 'Dana', needsNickname: false });
});

test('no nickname: onboarding link that returns to the page', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'm1', nickname: null });
  expect(await resolveHeaderMember('/rules')).toMatchObject({
    available: true, nickname: undefined, needsNickname: true, signInHref: '/onboarding?callbackUrl=%2Frules',
  });
});

test('session failure is unavailable, never signed out', async () => {
  jest.mocked(currentMember).mockRejectedValue(new Error('waking'));
  expect(await resolveHeaderMember('/')).toMatchObject({ available: false, notice: 'unavailable', sessionUnavailable: true });
});

test('member features off', async () => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test' } as never);
  expect(await resolveHeaderMember('/')).toMatchObject({ available: false, notice: 'unavailable' });
});

test('persistence on without a provider is coming soon', async () => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', DATABASE_URL: 'configured', AUTH_SECRET: 'configured' } as never);
  expect(await resolveHeaderMember('/')).toMatchObject({ available: false, notice: 'coming-soon' });
});

test('the member ID stays out of the props-ready header object', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'm1', nickname: 'Dana' });
  expect(JSON.stringify(await resolveHeaderMember('/'))).not.toContain('m1');
  expect(await resolveHeaderMemberWithId('/')).toMatchObject({ userId: 'm1', header: { nickname: 'Dana' } });
});
