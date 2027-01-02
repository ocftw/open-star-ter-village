import { renderToStaticMarkup } from 'react-dom/server';
import { redirect } from 'next/navigation';
import { currentMember } from '@/server/members/auth';
import { listMemberMatches, type MatchHistoryEntry } from '@/server/members/memberMatches';
import MyMatchesPage from './page';

jest.mock('next/navigation', () => ({ useRouter: jest.fn(), redirect: jest.fn() }));
jest.mock('@/server/members/auth', () => ({ currentMember: jest.fn(), leaveMemberSession: jest.fn() }));
jest.mock('@/server/members/memberMatches', () => ({ listMemberMatches: jest.fn() }));
jest.mock('next-auth/providers/google', () => ({ __esModule: true, default: () => ({ id: 'google' }) }));
jest.mock('next-auth/providers/github', () => ({ __esModule: true, default: () => ({ id: 'github' }) }));

const SECRET_ID = 'member-secret-id';
const entry = (over: Partial<MatchHistoryEntry> = {}): MatchHistoryEntry => ({
  matchID: 'm1', createdAt: '2027-01-01T01:02:03.000Z', status: 'finished', hasResult: true, myRank: 1, myScore: 30,
  players: [{ nickname: 'Dana', score: 30, rank: 1, isMe: true }, { nickname: 'Kai', score: 20, rank: 2, isMe: false }],
  ...over,
});
const render = async (searchParams?: { page?: string }) => renderToStaticMarkup(await MyMatchesPage({ searchParams }));

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test', DATABASE_URL: 'configured', AUTH_SECRET: 'configured', AUTH_GOOGLE_ID: 'configured', AUTH_GOOGLE_SECRET: 'configured',
  });
  jest.mocked(redirect).mockReset();
  jest.mocked(currentMember).mockReset().mockResolvedValue({ id: SECRET_ID, nickname: 'Dana' });
  jest.mocked(listMemberMatches).mockReset().mockResolvedValue({ entries: [entry()], page: 1, hasNext: false });
});
afterEach(() => jest.restoreAllMocks());

test('lists finished games with rank, scores, a bold own name and the guest note', async () => {
  const html = await render();
  expect(html).toContain('第 1 名 · 30 分');
  expect(html).toContain('查看結果 · Result');
  expect(html).toContain('href="/game/m1"');
  expect(html).toContain('<strong>Dana 30</strong>、Kai 20');
  expect(html).toContain('訪客開的房間不會保存');
  expect(html).not.toContain(SECRET_ID);
  expect(listMemberMatches).toHaveBeenCalledWith(SECRET_ID, 1);
});

test('an ongoing game has Continue and an unfinished one has no button', async () => {
  jest.mocked(listMemberMatches).mockResolvedValue({
    entries: [entry({ status: 'ongoing', hasResult: false, myRank: undefined, myScore: undefined }), entry({ matchID: 'm2', status: 'unfinished', hasResult: false })],
    page: 1, hasNext: false,
  });
  const html = await render();
  expect(html).toContain('繼續 · Continue');
  expect(html).toContain('未完成 · Not finished');
  expect(html).not.toContain('href="/game/m2"');
});

test('an old finished game without a result has no score, rank or Result button', async () => {
  jest.mocked(listMemberMatches).mockResolvedValue({
    entries: [entry({ hasResult: false, myRank: undefined, myScore: undefined, players: [{ nickname: 'Dana', isMe: true }] })],
    page: 1, hasNext: false,
  });
  const html = await render();
  expect(html).toContain('已結束 · Finished');
  expect(html).not.toContain('查看結果');
  expect(html).not.toMatch(/第 \d+ 名|\d 分/);
  expect(html).not.toContain('href="/game/m1"');
});

test('an empty list offers Play and repeats the guest note', async () => {
  jest.mocked(listMemberMatches).mockResolvedValue({ entries: [], page: 1, hasNext: false });
  const html = await render();
  expect(html).toContain('還沒有對戰紀錄。登入後開房或加入會員開的房間，就會出現在這裡。');
  expect(html).toContain('No saved games yet.');
  expect(html).toContain('開始遊戲 · Play');
  expect(html).toContain('訪客開的房間不會保存');
});

test.each([
  [{ page: '2' }, 2], [{ page: 'abc' }, 1], [{ page: '0' }, 1], [{ page: '-3' }, 1], [{ page: '1.5' }, 1], [undefined, 1],
])('page %j reads page %d', async (searchParams, expected) => {
  await render(searchParams);
  expect(listMemberMatches).toHaveBeenCalledWith(SECRET_ID, expected);
});

test('page 2 links to newer and older; past the end shows the empty state with Newer', async () => {
  jest.mocked(listMemberMatches).mockResolvedValue({ entries: [entry()], page: 2, hasNext: true });
  let html = await render({ page: '2' });
  expect(html).toContain('href="/me/matches"');
  expect(html).toContain('href="/me/matches?page=3"');
  expect(html).not.toContain('aria-disabled');
  jest.mocked(listMemberMatches).mockResolvedValue({ entries: [], page: 9, hasNext: false });
  html = await render({ page: '9' });
  expect(html).toContain('match-history-empty');
  expect(html).toContain('較新');
  expect(html).not.toContain('開始遊戲');
});

test('page 1 greys out Newer, and a single page has no paging', async () => {
  jest.mocked(listMemberMatches).mockResolvedValue({ entries: [entry()], page: 1, hasNext: true });
  let html = await render();
  expect(html).toContain('<span class="btn-sticker ghost sm" aria-disabled="true">較新 · Newer</span>');
  expect(html).toContain('href="/me/matches?page=2"');
  jest.mocked(listMemberMatches).mockResolvedValue({ entries: [entry()], page: 1, hasNext: false });
  html = await render();
  expect(html).not.toContain('較新');
});

test('the member ID in the URL is ignored', async () => {
  await render({ page: '1', ...{ userId: 'someone-else', memberId: 'someone-else' } });
  expect(listMemberMatches).toHaveBeenCalledWith(SECRET_ID, 1);
});

test('signed out goes to sign-in and comes back here', async () => {
  jest.mocked(currentMember).mockResolvedValue(undefined);
  await render();
  expect(redirect).toHaveBeenCalledWith('/sign-in?callbackUrl=%2Fme%2Fmatches');
});

test('no nickname goes to onboarding', async () => {
  jest.mocked(currentMember).mockResolvedValue({ id: SECRET_ID, nickname: null } as never);
  await render();
  expect(redirect).toHaveBeenCalledWith('/onboarding?callbackUrl=%2Fme%2Fmatches');
});

test.each([
  ['member features off', { AUTH_SECRET: undefined, AUTH_GOOGLE_ID: undefined, AUTH_GOOGLE_SECRET: undefined, DATABASE_URL: undefined }, 'Member features are temporarily unavailable'],
  ['sign-in not open yet', { AUTH_GOOGLE_ID: undefined, AUTH_GOOGLE_SECRET: undefined }, 'Member sign-in is coming soon'],
])('%s shows the notice, not an empty list', async (_name, env, copy) => {
  jest.mocked(currentMember).mockResolvedValue(undefined);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
  }
  const html = await render();
  expect(redirect).not.toHaveBeenCalled();
  expect(html).toContain(copy);
  expect(html).not.toContain('還沒有對戰紀錄');
  expect(listMemberMatches).not.toHaveBeenCalled();
});

test('an unreadable session shows the notice', async () => {
  jest.mocked(currentMember).mockRejectedValue(new Error('down'));
  const html = await render();
  expect(html).toContain('Member features are temporarily unavailable');
  expect(html).not.toContain('還沒有對戰紀錄');
});

test('a failed lookup shows the notice, not an empty list', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(listMemberMatches).mockRejectedValue(new Error('down'));
  const html = await render();
  expect(html).toContain('Member features are temporarily unavailable');
  expect(html).not.toContain('還沒有對戰紀錄');
});
