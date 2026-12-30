import { renderToStaticMarkup } from 'react-dom/server';
import { useGameMember } from '@/components/members/GameMemberContext';
import { currentMember } from '@/server/members/auth';
import GameLayout from './layout';

jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
jest.mock('@/server/members/auth', () => ({ currentMember: jest.fn(), leaveMemberSessionTo: jest.fn() }));
jest.mock('next-auth/providers/google', () => ({ __esModule: true, default: () => ({ id: 'google' }) }));
jest.mock('next-auth/providers/github', () => ({ __esModule: true, default: () => ({ id: 'github' }) }));

function Probe() {
  return <output>{JSON.stringify(useGameMember())}</output>;
}

const memberContext = async () => {
  const html = renderToStaticMarkup(await GameLayout({ children: <Probe />, params: { matchID: 'room-1' } }));
  return JSON.parse(html.replace(/^<output>|<\/output>$/g, '').replace(/&quot;/g, '"'));
};

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test', DATABASE_URL: 'configured',
    AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured', AUTH_GOOGLE_SECRET: 'configured',
  });
});

afterEach(() => jest.restoreAllMocks());

test('a failed session lookup reaches the page as unavailable, not as a guest', async () => {
  jest.mocked(currentMember).mockRejectedValue(new Error('The member database is waking up.'));
  await expect(memberContext()).resolves.toMatchObject({ available: false, sessionUnavailable: true, notice: 'unavailable' });
});

test('a signed-out visitor is an ordinary guest', async () => {
  jest.mocked(currentMember).mockResolvedValue(undefined);
  await expect(memberContext()).resolves.toMatchObject({ available: true, sessionUnavailable: false, signInHref: '/sign-in?callbackUrl=%2Fgame%2Froom-1' });
});

test('a signed-in member keeps the nickname', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: 'member-1', nickname: 'Dana' } as never);
  await expect(memberContext()).resolves.toMatchObject({ available: true, nickname: 'Dana', sessionUnavailable: false });
});
