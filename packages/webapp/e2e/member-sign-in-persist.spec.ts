import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { verifyHostToken, readHostTokenSecret } from '../src/server/persistence/hostToken';
import { dismissRoundStartOverlay } from './devTools';

const gameName = 'OpenStarTerVillage';
const sharedGameOrigin = `http://localhost:${process.env.PLAYWRIGHT_GAME_SERVER_PORT ?? '3001'}`;
const restartPort = '3592';
const gameOrigin = `http://localhost:${restartPort}`;
const games = `${gameOrigin}/games/${gameName}`;
const databaseUrl = process.env.TEST_DATABASE_URL;

function startGameServer(baseURL: string, databaseUrl: string) {
  const child = spawn(process.execPath, [
    '-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register', 'src/server.ts',
  ], {
    env: {
      ...process.env,
      TS_NODE_PROJECT: 'tsconfig.server.json',
      DATABASE_URL: databaseUrl,
      GAME_SERVER_ORIGINS: baseURL,
      NEXT_PUBLIC_GAME_SERVER_URL: gameOrigin,
      PORT: restartPort,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return {
    async ready() {
      await expect.poll(() => output.includes('Match persistence: on'), { timeout: 20_000 }).toBe(true);
      const health = await fetch(`${gameOrigin}/health`);
      expect(await health.json()).toMatchObject({ persistence: 'on' });
    },
    memberHostReported: () => output.includes('Match create verified a member host'),
    guestHostReported: () => output.includes('Match created without a verified member host'),
    async stop() {
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    },
  };
}

async function useRestartableServer(page: Page) {
  await page.route(`${sharedGameOrigin}/**`, (route) => route.continue({
    url: gameOrigin + route.request().url().slice(sharedGameOrigin.length),
  }));
  // HTTP polling already targets the isolated server. Block upgrades to the shared one.
  await page.routeWebSocket(`${sharedGameOrigin.replace('http:', 'ws:')}/**`, (socket) => socket.close());
}

async function evidence(page: Page, file: string) {
  const directory = process.env.MEMBER_EVIDENCE_DIR;
  if (directory) await page.screenshot({ path: join(directory, file), animations: 'disabled' });
}

async function createMatch(page: Page) {
  await page.getByRole('group', { name: /players/i }).getByRole('button', { name: '2', exact: true }).click();
  await page.getByRole('button', { name: /建立房間/ }).click();
  await expect(page).toHaveURL(/\/game\/[^/]+$/);
  return new URL(page.url()).pathname.split('/').at(-1)!;
}

test('member sign-in persists a played move across a game-server restart', async ({ page, browser, baseURL }) => {
  test.setTimeout(100_000);
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run the real PostgreSQL member flow');
    return;
  }
  const hostSecret = readHostTokenSecret(process.env.GAME_SERVER_AUTH_SECRET);
  if (!process.env.AUTH_SECRET || process.env.AUTH_TEST_LOGIN !== '1' || !hostSecret) {
    throw new Error('The PostgreSQL member flow requires AUTH_TEST_LOGIN=1 and throwaway AUTH_SECRET and GAME_SERVER_AUTH_SECRET values.');
  }
  const db = new Pool({ connectionString: databaseUrl });
  const guest = await browser.newContext({ baseURL });
  const guestPage = await guest.newPage();
  const nickname = '星村旅人';
  let memberId: string | undefined;
  let matchId: string | undefined;
  let server = startGameServer(baseURL!, databaseUrl);

  try {
    await server.ready();
    await useRestartableServer(page);
    await useRestartableServer(guestPage);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/lobby');
    await expect(page.getByText('Sign in to keep this game safe', { exact: false })).toBeVisible();
    expect((await page.request.get('/api/game-token')).status()).toBe(401);
    await evidence(page, 'guest-lobby.png');
    await page.getByTestId('app-header').getByRole('link', { name: /sign in/i }).click();
    await expect(page.getByRole('button', { name: /sign in with/i })).toHaveCount(0);
    await page.getByRole('button', { name: /test sign in/i }).click();
    await expect(page).toHaveURL(/\/onboarding$/);
    const session = await page.request.get('/api/auth/session');
    expect(session.status()).toBe(200);
    memberId = (await session.json()).user.id;
    expect((await page.request.get('/api/game-token')).status()).toBe(401);
    const optIn = page.getByRole('checkbox', { name: /send me ocf news and teaching materials/i });
    await expect(optIn).not.toBeChecked();
    const field = page.getByRole('textbox', { name: /nickname/i });
    // A blank (whitespace-only) nickname is rejected and shown as an error.
    await page.setViewportSize({ width: 390, height: 844 });
    await field.fill('   ');
    await page.getByRole('button', { name: /save and continue/i }).click();
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    const nicknameError = page.locator('#nickname-error');
    await expect(nicknameError).toBeVisible();
    await expect(nicknameError).toHaveClass(/member-error/);
    const optInRow = (await page.locator('label.member-opt-in').boundingBox())!;
    expect(optInRow.height).toBeGreaterThanOrEqual(44);
    await expect(optIn).not.toBeChecked();
    await evidence(page, 'onboarding-nickname-error.png');
    await page.setViewportSize({ width: 1280, height: 900 });
    await field.fill(nickname);
    await evidence(page, 'onboarding.png');
    await page.getByRole('button', { name: /save and continue/i }).click();
    await expect(page).toHaveURL(/\/lobby$/);
    await expect(page.getByTestId('app-header')).toContainText(nickname);
    await page.locator('.lobby-nickname').click();
    await expect(page.getByRole('button', { name: /sign out/i })).toBeVisible();
    await page.locator('.lobby-nickname').click();
    const { rows: members } = await db.query(
      'select nickname, marketing_opt_in, consent_version, opt_in_at from users where id = $1', [memberId],
    );
    expect(members).toEqual([{
      nickname, marketing_opt_in: false, consent_version: expect.any(String), opt_in_at: expect.any(Date),
    }]);
    await evidence(page, 'member-lobby.png');

    const tokenResponse = await page.request.get('/api/game-token');
    expect(tokenResponse.status()).toBe(200);
    const { token, expiresAt } = await tokenResponse.json();
    expect(expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(await verifyHostToken(token, hostSecret)).toEqual({ userId: memberId });
    const csrfRejected = await page.request.post('/api/auth/signout', {
      form: { callbackUrl: '/lobby' }, maxRedirects: 0,
    });
    expect(csrfRejected.status()).toBe(302);
    expect(csrfRejected.headers().location).toContain('error=MissingCSRF');
    expect((await (await page.request.get('/api/auth/session')).json()).user.id).toBe(memberId);

    matchId = await createMatch(page);
    const storedMatch = async () => (await db.query(
      'select host_user_id, state_id, state from matches where match_id = $1', [matchId],
    )).rows[0];
    expect((await storedMatch())?.host_user_id).toBe(memberId);
    await expect.poll(server.memberHostReported).toBe(true);
    const joined = await page.request.post(`${games}/${matchId}/join`, {
      data: { playerID: '1', playerName: '同行旅人' },
    });
    expect(joined.status()).toBe(200);
    await page.getByRole('button', { name: /start game/i }).click();
    await dismissRoundStartOverlay(page);
    const host = page.getByTestId(`ranking-row-${nickname}`);
    await expect(host).toBeVisible();
    const beforeActions = Number(await host.getAttribute('data-actions'));
    const beforeMove = await storedMatch();
    await page.getByTestId('refill-jobs').click();
    await page.locator('[data-testid^="job-remove-"]').first().click();
    await page.getByTestId('ca-confirm').click();
    const afterActions = String(beforeActions - 1);
    await expect(host).toHaveAttribute('data-actions', afterActions);
    const afterMove = await storedMatch();
    expect(afterMove.state_id).toBeGreaterThan(beforeMove.state_id);

    await guestPage.goto('/lobby');
    await guestPage.getByLabel(/player name/i).fill('訪客村長');
    const guestTokenCalls: string[] = [];
    guestPage.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/game-token') guestTokenCalls.push(request.url());
    });
    const guestMatch = await createMatch(guestPage);
    expect(guestTokenCalls).toEqual([]);
    expect((await guestPage.request.get(`${games}/${guestMatch}`)).status()).toBe(200);
    const guestRows = await db.query('select 1 from matches where match_id = $1', [guestMatch]);
    expect(guestRows.rowCount).toBe(0);
    await expect.poll(server.guestHostReported).toBe(true);

    // What a page refresh shows for the game history before the restart.
    await page.reload();
    await dismissRoundStartOverlay(page);
    const history = page.getByTestId('game-history-list');
    await expect(history).not.toBeEmpty();
    const historyBeforeRestart = await history.innerText();
    expect(historyBeforeRestart.trim()).not.toBe('');

    // A navigation releases the playing client's socket. Reload from the same browser seat after restart.
    await page.goto('/lobby');
    await server.stop();
    server = startGameServer(baseURL!, databaseUrl);
    await server.ready();
    expect((await guestPage.request.get(`${games}/${guestMatch}`)).status()).toBe(404);
    await page.goto(`/game/${matchId}`);
    await dismissRoundStartOverlay(page);
    await expect(host).toHaveAttribute('data-actions', afterActions);
    await expect(page.getByTestId('game-history-list')).toHaveText(historyBeforeRestart);
    expect(await storedMatch()).toEqual(afterMove);
    await evidence(page, 'restored-match.png');

    await page.goto('/lobby');
    await page.locator('.lobby-nickname').click();
    await page.getByRole('button', { name: /sign out/i }).click();
    await expect(page.getByTestId('app-header').getByRole('link', { name: /sign in/i })).toBeVisible();
    expect((await page.request.get('/api/game-token')).status()).toBe(401);
  } finally {
    try {
      await guest.close();
      await page.close();
      await server.stop();
    } finally {
      try {
        if (matchId) await db.query('delete from matches where match_id = $1', [matchId]);
        if (memberId) await db.query('delete from users where id = $1', [memberId]);
      } finally {
        await db.end();
      }
    }
  }
});

async function noHorizontalOverflow(page: Page, width: number) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

test('member intents, account edits, seat linking and guest fallback', async ({ page, browser, baseURL }) => {
  test.setTimeout(100_000);
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run these member flows');
    return;
  }
  const db = new Pool({ connectionString: databaseUrl });
  const joiningContext = await browser.newContext({ baseURL });
  const guestContext = await browser.newContext({ baseURL });
  const joining = await joiningContext.newPage();
  const guest = await guestContext.newPage();
  const server = startGameServer(baseURL!, databaseUrl);
  const memberIds: string[] = [];
  const matchIds: string[] = [];
  const sharedGames = `${sharedGameOrigin}/games/${gameName}`;
  const nickname = '樹下旅人';
  const updated = '星光村長';
  const guestName = '月光旅人';
  const recordSession = async (p: Page) => {
    const session = await (await p.request.get('/api/auth/session')).json();
    memberIds.push(session.user.id);
    return session.user.id as string;
  };
  const finishOnboarding = async (p: Page, name: string) => {
    await expect(p.getByRole('heading', { name: /choose a nickname/i })).toBeVisible();
    await p.getByRole('textbox', { name: /nickname/i }).fill(name);
    await p.getByRole('button', { name: /save and continue/i }).click();
  };
  const savedSeats = async (matchID: string) => (await db.query(
    'select player_id, user_id from match_seats where match_id = $1 order by player_id', [matchID],
  )).rows;
  const choosePlayers = (p: Page, count: string) =>
    p.getByRole('group', { name: /players/i }).getByRole('button', { name: count, exact: true });
  const loseJoinResponse = (p: Page) => p.route(`${sharedGames}/*/join`, async (route) => {
    const response = await route.fetch({
      url: gameOrigin + route.request().url().slice(sharedGameOrigin.length),
    });
    expect(response.status()).toBe(200);
    await route.abort();
  }, { times: 1 });
  try {
    await server.ready();
    await Promise.all([page, joining, guest].map(useRestartableServer));
    await page.goto('/lobby');
    await page.getByLabel(/player name/i).fill('預備村長');
    await choosePlayers(page, '3').click();
    await page.getByRole('link', { name: /sign in to create/i }).click();
    const returnPath = '/lobby?intent=create';
    await expect(page.getByRole('link', { name: /continue as guest/i })).toHaveAttribute('href', returnPath);
    await noHorizontalOverflow(page, 1280);
    await noHorizontalOverflow(page, 390);
    await page.getByRole('button', { name: /test sign in/i }).click();
    const hostId = await recordSession(page);
    await expect(page.getByText(/privacy notice pending/i)).toBeVisible();
    await noHorizontalOverflow(page, 390);
    await noHorizontalOverflow(page, 1280);
    await finishOnboarding(page, nickname);
    await expect(page).toHaveURL(/\/lobby\?intent=create$/);
    await expect(choosePlayers(page, '3')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByLabel(/player name/i)).toHaveValue('預備村長');

    await page.locator('.lobby-nickname').click();
    await expect(page.getByRole('link', { name: /my matches/i })).toHaveCount(0);
    await page.getByRole('link', { name: /account/i }).click();
    const edit = page.getByRole('textbox', { name: /nickname/i });
    await expect(edit).toHaveValue(nickname);
    await expect(page.getByText(/opted out/i)).toBeVisible();
    await edit.fill('x'.repeat(21));
    await expect(edit).toHaveAttribute('aria-invalid', 'true');
    await edit.fill(updated);
    await page.getByRole('button', { name: /save nickname/i }).click();
    await expect(page.getByRole('status')).toContainText('Nickname saved');
    await expect(page.getByTestId('app-header')).toContainText(updated);
    await noHorizontalOverflow(page, 1280);
    await noHorizontalOverflow(page, 390);
    await evidence(page, 'v3/account-mobile.png');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('link', { name: /back to lobby/i }).click();
    await expect(page.getByLabel(/player name/i)).toHaveValue(updated);

    const otherMatchID = await createMatch(page);
    matchIds.push(otherMatchID);
    await guest.goto('/lobby');
    await guest.getByLabel(/player name/i).fill(guestName);
    await guest.getByTestId(`match-row-${otherMatchID}`).getByTestId('match-join').click();
    await expect(guest).toHaveURL(`/game/${otherMatchID}`);

    await page.goto('/lobby');
    await choosePlayers(page, '3').click();
    const create = page.getByRole('button', { name: /建立房間/ });
    await page.route(`${sharedGames}/create`, async (route) => {
      await expect(page.getByRole('button', { name: /creating/i })).toBeDisabled();
      await route.fallback();
    }, { times: 1 });
    await loseJoinResponse(page);
    const created = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().endsWith('/create') && response.ok());
    await create.click();
    const { matchID } = await (await created).json();
    matchIds.push(matchID);
    const retry = page.getByRole('button', { name: /retry create/i });
    await expect(retry).toBeEnabled();
    await expect(page.getByLabel(/player name/i)).toHaveValue(updated);
    expect(await savedSeats(matchID)).toEqual([{ player_id: '0', user_id: hostId }]);
    await page.getByLabel(/player name/i).fill('改過的村長名');
    await retry.click();
    await expect(page).toHaveURL(`/game/${matchID}`);
    await expect.poll(() => savedSeats(matchID)).toEqual([{ player_id: '0', user_id: hostId }]);
    await expect(page.getByTestId('seat-grid').getByText(updated, { exact: true })).toBeVisible();

    await guest.goto('/lobby');
    await guest.getByLabel(/player name/i).fill(guestName);
    await guest.getByTestId(`match-row-${matchID}`).getByTestId('match-join').click();
    await expect(guest).toHaveURL(`/game/${matchID}`);
    const linkPrompt = guest.getByRole('link', { name: /sign in to link this seat to your account/i });
    await expect(linkPrompt).toBeVisible();
    await noHorizontalOverflow(guest, 1280);
    await noHorizontalOverflow(guest, 390);
    await evidence(guest, 'v3/guest-seat-link-mobile.png');

    await joining.goto('/lobby');
    await joining.getByTestId(`match-row-${matchID}`).getByRole('link', { name: /sign in to join/i }).click();
    await joining.getByRole('button', { name: /test sign in/i }).click();
    const joiningId = await recordSession(joining);
    await finishOnboarding(joining, '同行村民');
    await expect(joining).toHaveURL(new RegExp(`/lobby\\?intent=join&room=${matchID}$`));
    await expect(joining.getByLabel(/player name/i)).toHaveValue('同行村民');
    const join = joining.getByTestId(`match-row-${matchID}`).getByTestId('match-join');
    await expect(join).toBeFocused();
    await loseJoinResponse(joining);
    await join.click();
    const fullRoom = joining.getByTestId(`match-row-${matchID}`);
    await expect(fullRoom).toContainText('Full');
    expect(await savedSeats(matchID)).toEqual([
      { player_id: '0', user_id: hostId }, { player_id: '2', user_id: joiningId },
    ]);
    await joining.reload();
    await expect(fullRoom).toContainText('Full');
    await expect(join).toHaveText(/retry join/i);
    await join.click();
    await expect(joining).toHaveURL(`/game/${matchID}`);
    await expect.poll(() => savedSeats(matchID)).toEqual([
      { player_id: '0', user_id: hostId }, { player_id: '2', user_id: joiningId },
    ]);

    await page.getByRole('button', { name: /start game/i }).click();
    // The ranking panel is desktop-only since the mobile board redesign.
    await guest.setViewportSize({ width: 1280, height: 900 });
    await expect(guest.getByTestId(`ranking-row-${guestName}`)).toBeVisible({ timeout: 20_000 });
    await dismissRoundStartOverlay(guest);
    await noHorizontalOverflow(guest, 1280);
    const originalSeat = await guest.evaluate((id) => localStorage.getItem(`open-star-ter-village.match-credentials.${id}`), matchID);
    expect(Boolean(originalSeat)).toBe(true);
    await linkPrompt.click();
    await expect(guest.getByRole('link', { name: /continue as guest/i })).toHaveAttribute('href', `/game/${matchID}`);
    await guest.getByRole('button', { name: /test sign in/i }).click();
    const guestId = await recordSession(guest);
    await finishOnboarding(guest, '新會員');
    await expect(guest).toHaveURL(`/game/${matchID}`);
    await expect.poll(() => savedSeats(matchID)).toEqual([
      { player_id: '0', user_id: hostId }, { player_id: '1', user_id: guestId }, { player_id: '2', user_id: joiningId },
    ]);
    const returnedSeat = await guest.evaluate((id) => localStorage.getItem(`open-star-ter-village.match-credentials.${id}`), matchID);
    expect(returnedSeat === originalSeat, 'returning from sign-in keeps the same seat credential').toBe(true);
    const otherSeats = guest.getByRole('region', { name: /link other seats/i });
    await expect(otherSeats).toContainText(otherMatchID);
    expect(await savedSeats(otherMatchID)).toEqual([{ player_id: '0', user_id: hostId }]);
    await otherSeats.getByRole('button', { name: /link seat/i }).click();
    await expect.poll(() => savedSeats(otherMatchID)).toEqual([
      { player_id: '0', user_id: hostId }, { player_id: '1', user_id: guestId },
    ]);

    await Promise.all([page, guest].map(dismissRoundStartOverlay));
    await page.getByTestId('end-turn').click();
    await page.getByTestId('ca-confirm').click();
    await expect(guest.getByTestId('refill-jobs')).toBeVisible();
    const before = Number(await guest.getByTestId(`ranking-row-${guestName}`).getAttribute('data-actions'));
    await guest.getByTestId('refill-jobs').click();
    await guest.locator('[data-testid^="job-remove-"]').first().click();
    await guest.getByTestId('ca-confirm').click();
    await expect(guest.getByTestId(`ranking-row-${guestName}`)).toHaveAttribute('data-actions', String(before - 1));

    await page.goto('/lobby');
    await page.route('**/api/game-token', (route) => route.fulfill({ status: 503 }));
    const fallback = await createMatch(page);
    matchIds.push(fallback);
    await expect(page.getByText(/this room is memory-only/i)).toBeVisible();
    await expect(page.getByRole('link', { name: /retry sign-in/i })).toBeVisible();
    expect((await db.query('select 1 from matches where match_id = $1', [fallback])).rowCount).toBe(0);
    await noHorizontalOverflow(page, 1280);
    await noHorizontalOverflow(page, 390);
    await evidence(page, 'v3/memory-only-mobile.png');

    await joining.goto('/lobby');
    await joining.route('**/api/game-token', (route) => route.fulfill({ status: 503 }));
    await joining.getByTestId(`match-row-${fallback}`).getByTestId('match-join').click();
    await expect(joining).toHaveURL(`/game/${fallback}`);
    expect(await savedSeats(fallback)).toEqual([]);
  } finally {
    try {
      await Promise.all([joiningContext.close(), guestContext.close(), page.close()]);
      await server.stop();
    } finally {
      try {
        await db.query('delete from matches where match_id = any($1::text[])', [matchIds]);
        await db.query('delete from users where id = any($1::text[])', [memberIds]);
      } finally {
        await db.end();
      }
    }
  }
});

test('sign-in failure shows retry and keeps the original guest task', async ({ page, baseURL }) => {
  test.skip(process.env.AUTH_TEST_LOGIN !== '1' || !databaseUrl, 'Requires enabled test sign-in');
  await page.context().addCookies([{
    name: 'osv.sign-in-return', value: '%2Flobby%3Fintent%3Dcreate', url: `${baseURL}/sign-in`,
  }]);
  await page.goto('/sign-in?error=AccessDenied');
  await expect(page.getByRole('alert').filter({ hasText: 'Sign-in did not complete' })).toBeVisible();
  await expect(page.getByRole('button', { name: /retry test sign in/i })).toBeVisible();
  await noHorizontalOverflow(page, 1280);
  await noHorizontalOverflow(page, 390);
  await evidence(page, 'v3/sign-in-error-mobile.png');
  await page.getByRole('link', { name: /continue as guest/i }).click();
  await expect(page).toHaveURL(/\/lobby\?intent=create$/);
});

test('guest seat prompt with a member-hosted status fixture', async ({ page }) => {
  test.skip(process.env.AUTH_TEST_LOGIN !== '1' || !databaseUrl, 'Requires enabled test sign-in');
  await page.goto('/lobby');
  await page.getByLabel(/player name/i).fill('山谷旅人');
  await page.route('**/member-status', (route) => route.fulfill({
    json: { memberHosted: true, ongoing: true }, headers: { 'Access-Control-Allow-Origin': '*' },
  }));
  const matchID = await createMatch(page);
  try {
    const link = page.getByRole('link', { name: /sign in to link this seat to your account/i });
    await expect(link).toBeVisible();
    const href = new URL((await link.getAttribute('href'))!, page.url());
    expect(href.searchParams.get('callbackUrl')).toBe(`/game/${matchID}`);
    await noHorizontalOverflow(page, 1280);
    await noHorizontalOverflow(page, 390);
  } finally {
    await page.getByRole('button', { name: /leave match/i }).click();
    await expect(page).toHaveURL('/lobby');
  }
});
