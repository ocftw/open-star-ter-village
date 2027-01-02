import { expect, test, type Page } from '@playwright/test';
import { Client, LobbyClient } from 'boardgame.io/client';
import { SocketIO } from 'boardgame.io/multiplayer';
import { join } from 'node:path';
import { Pool } from 'pg';
import { OpenStarTerVillage } from '../src/game/game';
import { dismissRoundStartOverlay } from './devTools';

/** #574: a member's own saved matches. Needs a throwaway PostgreSQL and the test login. */
const gameName = 'OpenStarTerVillage';
const server = `http://localhost:${process.env.PLAYWRIGHT_GAME_SERVER_PORT ?? '3001'}`;
const lobby = new LobbyClient({ server });
const databaseUrl = process.env.TEST_DATABASE_URL;
const viewports = [{ width: 1280, height: 900 }, { width: 390, height: 844 }];
const nickname = '星村旅人';

async function evidence(page: Page, name: string) {
  const directory = process.env.MEMBER_EVIDENCE_DIR;
  if (!directory) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(directory, `${name}-${page.viewportSize()!.width}.png`), animations: 'disabled' });
}

async function openFromMenu(page: Page) {
  await page.locator('.lobby-member summary').click();
  const link = page.locator('.lobby-member-menu').getByRole('link').first();
  await expect(link).toHaveText('對戰紀錄 · My matches');
  expect((await link.boundingBox())!.height).toBeLessThan(40); // one line
  await evidence(page, 'menu');
  await link.click();
  await expect(page).toHaveURL(/\/me\/matches$/);
}

/** A member-hosted match with a guest in the other seat, started. */
async function startedMatch(token: string) {
  const member = { headers: { Authorization: `Bearer ${token}` } };
  const { matchID } = await lobby.createMatch(gameName, { numPlayers: 2 }, member);
  const credentials: string[] = [];
  for (const [playerID, playerName, init] of [['0', nickname, member], ['1', '小美', undefined]] as const) {
    credentials.push((await lobby.joinMatch(gameName, matchID, { playerID, playerName, data: { displayName: playerName } }, init)).playerCredentials);
  }
  await lobby.updatePlayer(gameName, matchID, { playerID: '0', credentials: credentials[0], data: { started: true, displayName: nickname } });
  return { matchID, credentials };
}

async function finish(matchID: string, credentials: string) {
  const client = Client({ game: OpenStarTerVillage, matchID, playerID: '0', credentials, multiplayer: SocketIO({ server }) });
  try {
    client.start();
    await expect.poll(() => client.getState()?.isConnected).toBe(true);
    client.events.endGame!({ winners: ['0'] });
    await expect.poll(() => client.getState()?.ctx.gameover).toBeTruthy();
  } finally {
    client.stop();
  }
}

test('a member finds their games, opens a result and returns to the seat', async ({ page }) => {
  test.setTimeout(120_000);
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run the match history flow');
    return;
  }
  const db = new Pool({ connectionString: databaseUrl });
  let memberId: string | undefined;
  const hydrationErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && /hydrat|did not match/i.test(message.text())) hydrationErrors.push(message.text());
  });
  try {
    // HIST-A7: signed out, the URL asks for sign-in and comes back here.
    await page.setViewportSize(viewports[0]);
    await page.goto('/me/matches');
    await expect(page).toHaveURL(/\/sign-in\?callbackUrl=%2Fme%2Fmatches$/);
    await page.getByRole('button', { name: /test sign in/i }).click();
    await expect(page).toHaveURL(/\/onboarding/);
    memberId = (await (await page.request.get('/api/auth/session')).json()).user.id;
    // Text typed before hydration is dropped, so retry the form.
    await expect(async () => {
      if (new URL(page.url()).pathname === '/onboarding') {
        await page.getByRole('textbox', { name: /nickname/i }).fill(nickname, { timeout: 1000 });
        await page.getByRole('button', { name: /save and continue/i }).click({ timeout: 1000 });
      }
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 3000 }).toBe('/me/matches');
    }).toPass({ timeout: 20_000 });
    await expect(page.getByTestId('match-history-empty')).toBeVisible();

    const { token } = await (await page.request.get('/api/game-token')).json();
    const unfinished = await startedMatch(token);
    await db.query('update matches set abandoned_at = now() where match_id = $1', [unfinished.matchID]);

    // HIST-A3: everyone leaves after the end, and the game stays listed.
    const finished = await startedMatch(token);
    await finish(finished.matchID, finished.credentials[0]);
    for (const playerID of ['0', '1']) {
      await lobby.leaveMatch(gameName, finished.matchID, { playerID, credentials: finished.credentials[Number(playerID)] });
    }

    // The ongoing game is played in this browser, so its seat can really be resumed.
    await page.goto('/lobby');
    await page.getByRole('group', { name: /players/i }).getByRole('button', { name: '2', exact: true }).click();
    await page.getByRole('button', { name: /建立房間/ }).click();
    await expect(page).toHaveURL(/\/game\/[^/]+$/, { timeout: 20_000 });
    const ongoing = new URL(page.url()).pathname.split('/').at(-1)!;
    await lobby.joinMatch(gameName, ongoing, { playerID: '1', playerName: '阿明', data: { displayName: '阿明' } });
    await page.getByRole('button', { name: /start game/i }).click();
    await dismissRoundStartOverlay(page);
    await expect(page.locator('.lobby-member')).toHaveCount(0);

    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await openFromMenu(page);
      const rows = page.getByTestId('match-history-row');
      await expect(page.getByTestId('match-history-status')).toHaveText(['進行中 · Ongoing', '已結束 · Finished', '未完成 · Not finished']);
      await expect(rows.nth(0)).toContainText(`${nickname}、阿明`);
      await expect(rows.nth(1).getByTestId('match-history-rank')).toHaveText(/^第 1 名 · \d+ 分$/);
      await expect(rows.nth(1).getByTestId('match-history-players')).toHaveText(/星村旅人 \d+/);
      await expect(rows.nth(2).getByRole('link')).toHaveCount(0);
      await expect(page.getByText('訪客開的房間不會保存')).toBeVisible();
      const html = await page.content();
      for (const secret of [memberId!, ...finished.credentials, ...unfinished.credentials]) expect(html).not.toContain(secret);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      await evidence(page, 'matches');

      await rows.nth(1).getByRole('link', { name: '查看結果 · Result' }).click();
      await expect(page).toHaveURL(`/game/${finished.matchID}`);
      await expect(page.getByLabel('遊戲結束')).toBeVisible({ timeout: 20_000 });

      await page.goto('/me/matches');
      await rows.nth(0).getByRole('link', { name: '繼續 · Continue' }).click();
      await expect(page).toHaveURL(`/game/${ongoing}`);
      await dismissRoundStartOverlay(page);
      // The leave dialog offers to keep the seat only to a seated player.
      await page.getByTestId('header-leave').click();
      await page.getByTestId('exit-keep-seat').click();
      await expect(page).toHaveURL(/\/lobby$/);
    }
    expect(hydrationErrors).toEqual([]);
  } finally {
    try {
      await page.close();
      if (memberId) {
        await db.query('delete from matches where host_user_id = $1', [memberId]);
        await db.query('delete from users where id = $1', [memberId]);
      }
    } finally {
      await db.end();
    }
  }
});
