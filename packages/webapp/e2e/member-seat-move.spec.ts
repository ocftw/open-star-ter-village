import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { readHostTokenSecret } from '../src/server/persistence/hostToken';
import { dismissRoundStartOverlay } from './devTools';

// Like member-sign-in-persist: needs a throwaway PostgreSQL (TEST_DATABASE_URL),
// AUTH_TEST_LOGIN=1 and throwaway AUTH_SECRET / GAME_SERVER_AUTH_SECRET values.
const gameName = 'OpenStarTerVillage';
const gameOrigin = `http://localhost:${process.env.PLAYWRIGHT_GAME_SERVER_PORT ?? '3001'}`;
const databaseUrl = process.env.TEST_DATABASE_URL;

async function evidence(page: Page, file: string) {
  const directory = process.env.MEMBER_EVIDENCE_DIR;
  if (directory) await page.screenshot({ path: join(directory, file), animations: 'disabled' });
}

async function signIn(page: Page, nickname: string) {
  await page.goto('/lobby');
  await page.getByTestId('app-header').getByRole('link', { name: /sign in/i }).click();
  await page.getByRole('button', { name: /test sign in/i }).click();
  await expect(page).toHaveURL(/\/onboarding$/);
  await page.getByRole('textbox', { name: /nickname/i }).fill(nickname);
  await page.getByRole('button', { name: /save and continue/i }).click();
  await expect(page).toHaveURL(/\/lobby$/);
}

async function createRoom(page: Page) {
  // A click before the page has loaded its scripts is lost, so check it took effect.
  const twoPlayers = page.getByRole('group', { name: /players/i }).getByRole('button', { name: '2', exact: true });
  await expect(async () => {
    await twoPlayers.click();
    await expect(twoPlayers).toHaveAttribute('aria-pressed', 'true', { timeout: 500 });
  }).toPass({ timeout: 20_000 });
  await page.getByRole('button', { name: /建立房間/ }).click();
  await expect(page).toHaveURL(/\/game\/[^/]+$/);
  return new URL(page.url()).pathname.split('/').at(-1)!;
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`a member moves a seat to a second device at ${viewport.width}px`, async ({ browser, baseURL }) => {
    test.setTimeout(120_000);
    if (!databaseUrl) {
      expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
      test.skip(true, 'Set TEST_DATABASE_URL to run the real PostgreSQL seat move flow');
      return;
    }
    if (!process.env.AUTH_SECRET || process.env.AUTH_TEST_LOGIN !== '1' || !readHostTokenSecret(process.env.GAME_SERVER_AUTH_SECRET)) {
      throw new Error('The seat move flow requires AUTH_TEST_LOGIN=1 and throwaway AUTH_SECRET and GAME_SERVER_AUTH_SECRET values.');
    }
    const db = new Pool({ connectionString: databaseUrl });
    const oldDevice = await browser.newContext({ baseURL, viewport });
    const oldPage = await oldDevice.newPage();
    const nickname = `旅人${viewport.width}`;
    let memberId: string | undefined;
    let matchId: string | undefined;
    let waitingId: string | undefined;
    try {
      await signIn(oldPage, nickname);
      memberId = (await (await oldPage.request.get('/api/auth/session')).json()).user.id;
      // A waiting room first, so the lobby lists two games and the page opens the right one.
      waitingId = await createRoom(oldPage);
      await oldPage.goto('/lobby');
      matchId = await createRoom(oldPage);
      expect((await oldPage.request.post(`${gameOrigin}/games/${gameName}/${matchId}/join`, {
        data: { playerID: '1', playerName: '同行旅人' },
      })).status()).toBe(200);
      await oldPage.getByRole('button', { name: /start game/i }).click();
      await dismissRoundStartOverlay(oldPage);

      // The second device: the same member, no saved seat (storageState would copy localStorage too).
      const newDevice = await browser.newContext({ baseURL, viewport });
      await newDevice.addCookies(await oldDevice.cookies());
      const newPage = await newDevice.newPage();
      const pageErrors: string[] = [];
      newPage.on('pageerror', (error) => pageErrors.push(error.message));
      await newPage.goto('/lobby');
      const list = newPage.getByTestId('ongoing-games');
      const games = list.getByTestId('ongoing-game');
      await expect(games).toHaveCount(2);
      await expect(games.nth(0)).toContainText(`${nickname}、同行旅人`);
      await expect(games.nth(1)).not.toContainText('同行旅人');
      await evidence(newPage, `lobby-ongoing-${viewport.width}.png`);

      // Connected elsewhere: ask first, and cancelling changes nothing.
      await games.nth(0).getByRole('link', { name: /回到座位/ }).click();
      await expect(newPage.getByTestId('seat-move-confirm')).toBeVisible();
      await expect(newPage.getByTestId('seat-move-confirm')).toContainText(`座位 Seat 0 · ${nickname}`);
      await evidence(newPage, `move-confirm-${viewport.width}.png`);
      await newPage.getByTestId('seat-move-cancel').click();
      await expect(newPage.getByTestId('seat-return')).toBeVisible();
      await dismissRoundStartOverlay(newPage);
      const version = async () => (await db.query(
        "select metadata -> 'players' -> '0' ->> 'seatVersion' as v from matches where match_id = $1", [matchId],
      )).rows[0].v;
      expect(await version()).toBeNull();

      // Confirm: the new device plays, the old one is told within five seconds.
      await newPage.getByTestId('seat-return').click();
      await newPage.getByTestId('seat-move-confirm-button').click();
      await expect(newPage.getByText('已回到你的座位 · You are back in your seat')).toBeVisible();
      await expect(newPage.getByText('觀戰模式', { exact: false })).toHaveCount(0);
      await dismissRoundStartOverlay(newPage);
      await evidence(newPage, `after-move-new-${viewport.width}.png`);
      expect(pageErrors).toEqual([]);
      expect(await version()).toBe('1');
      await expect(oldPage.getByTestId('seat-moved-notice')).toBeVisible({ timeout: 5_000 });
      await evidence(oldPage, `after-move-old-${viewport.width}.png`);

      // The new device really plays: one refill is stored.
      const stateId = async () => Number((await db.query('select state_id from matches where match_id = $1', [matchId])).rows[0].state_id);
      const before = await stateId();
      await newPage.getByTestId('refill-jobs').click();
      await newPage.locator('[data-testid^="job-remove-"]').first().click();
      await newPage.getByTestId('ca-confirm').click();
      await expect.poll(stateId).toBeGreaterThan(before);

      // Reloading the old device never takes the seat back.
      const moveCalls: string[] = [];
      oldPage.on('request', (request) => {
        if (request.url().endsWith('/move')) moveCalls.push(request.url());
      });
      await oldPage.reload();
      await expect(oldPage.getByTestId('seat-return')).toBeVisible();
      expect(moveCalls).toEqual([]);
      expect(await version()).toBe('1');
      await newDevice.close();
    } finally {
      try {
        await oldDevice.close();
      } finally {
        try {
          await db.query('delete from matches where match_id = any($1)', [[matchId, waitingId].filter(Boolean)]);
          if (memberId) await db.query('delete from users where id = $1', [memberId]);
        } finally {
          await db.end();
        }
      }
    }
  });
}
