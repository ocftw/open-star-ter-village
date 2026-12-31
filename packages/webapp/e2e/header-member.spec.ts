/**
 * E2E: the member entry in the Home, Rules and game-room headers (#547, HDR-A1 to HDR-A4).
 * The signed-out part runs in every config. The signed-in part needs a throwaway PostgreSQL and the test login.
 */
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';
import { dismissRoundStartOverlay, endTurnButton, openActionPanel } from './devTools';

const databaseUrl = process.env.TEST_DATABASE_URL;
const gameServer = `http://localhost:${process.env.PLAYWRIGHT_GAME_SERVER_PORT ?? '3001'}`;
const DESKTOP = { width: 1280, height: 900 };
const PHONES = [390, 360, 320].map((width) => ({ width, height: 844 }));

const entry = (page: Page) => page.getByTestId('header-member');
const nicknameMenu = (page: Page) => page.locator('.lobby-member');

async function evidence(page: Page, name: string) {
  const directory = process.env.MEMBER_EVIDENCE_DIR;
  if (!directory) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(directory, `${name}-${page.viewportSize()!.width}.png`), animations: 'disabled' });
}

/** Logo, round, the header buttons and the member entry sit side by side inside the header. */
async function expectNoHeaderOverlap(page: Page) {
  const { width } = page.viewportSize()!;
  const boxes = await page.getByTestId('app-header').evaluate((header) =>
    Array.from(header.querySelectorAll('a[aria-label="回首頁 Home"] > div, [data-testid="round-progress"], [data-testid="header-rules"], [data-testid="header-leave"], [data-testid="header-member"]'))
      .map((e) => { const { left, right } = e.getBoundingClientRect(); return { left, right }; })
      .filter((b) => b.right > b.left)
      .sort((a, b) => a.left - b.left));
  expect(boxes.length).toBeGreaterThanOrEqual(2);
  boxes.slice(1).forEach((box, i) => expect(box.left).toBeGreaterThanOrEqual(boxes[i].right - 0.5));
  expect(boxes[boxes.length - 1].right).toBeLessThanOrEqual(width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

for (const viewport of [DESKTOP, ...PHONES]) {
  test.describe(`signed out at ${viewport.width}`, () => {
    test.use({ viewport });

    test('Home and Rules show the sign-in link or the notice', async ({ page }) => {
      for (const path of ['/', '/rules']) {
        await page.goto(path);
        const header = page.getByTestId('app-header');
        await expect(header.getByRole('link', { name: /登入/ }).or(header.locator('.lobby-member-notice'))).toBeVisible();
      }
    });

    test('the game room shows the entry beside its controls, and a turn can end', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      await expect(entry(page)).toBeVisible();
      await expectNoHeaderOverlap(page);
      await openActionPanel(page);
      await endTurnButton(page).click();
      await page.getByTestId('ca-confirm').click();
      await expect(page.getByTestId('context-action')).toHaveCount(0);
    });
  });
}

test('a member signs in from Home, plays with the menu open and signs out in the room', async ({ page }) => {
  test.setTimeout(100_000);
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run the signed-in header flow');
    return;
  }
  const db = new Pool({ connectionString: databaseUrl });
  const nickname = '開源星手村的長名字旅人';
  let memberId: string | undefined;
  try {
    await page.setViewportSize(DESKTOP);
    await page.goto('/');
    await page.getByTestId('app-header').getByRole('link', { name: /登入/ }).click();
    await page.getByRole('button', { name: /test sign in/i }).click();
    await expect(page).toHaveURL(/\/onboarding/);
    memberId = (await (await page.request.get('/api/auth/session')).json()).user.id;
    // HDR-A2: back on Home, not in the lobby. Text typed before hydration is dropped, so retry the form.
    await expect(async () => {
      if (new URL(page.url()).pathname === '/onboarding') {
        await page.getByRole('textbox', { name: /nickname/i }).fill(nickname, { timeout: 1000 });
        await page.getByRole('button', { name: /save and continue/i }).click({ timeout: 1000 });
      }
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 3000 }).toBe('/');
    }).toPass({ timeout: 20_000 });

    for (const path of ['/', '/rules']) {
      for (const viewport of [DESKTOP, PHONES[0]]) {
        await page.setViewportSize(viewport);
        await page.goto(path);
        await nicknameMenu(page).locator('summary').click();
        await expect(nicknameMenu(page).getByRole('link', { name: /帳號/ })).toBeVisible();
        await expect(nicknameMenu(page).getByRole('button', { name: /登出/ })).toBeVisible();
        await evidence(page, path === '/' ? 'member-home' : 'member-rules');
      }
    }

    await page.setViewportSize(DESKTOP);
    await page.goto('/lobby');
    await page.getByRole('group', { name: /players/i }).getByRole('button', { name: '2', exact: true }).click();
    await page.getByRole('button', { name: /建立房間/ }).click();
    await expect(page).toHaveURL(/\/game\/[^/]+$/, { timeout: 20_000 });
    const matchId = new URL(page.url()).pathname.split('/').at(-1)!;
    const joined = await page.request.post(`${gameServer}/games/OpenStarTerVillage/${matchId}/join`, {
      data: { playerID: '1', playerName: '同行旅人' },
    });
    expect(joined.status()).toBe(200);
    await page.getByRole('button', { name: /start game/i }).click();
    await dismissRoundStartOverlay(page);

    // HDR-A1, HDR-A3: the member's own menu in a real room, at every width.
    for (const viewport of [DESKTOP, ...PHONES]) {
      await page.setViewportSize(viewport);
      await expect(entry(page)).toContainText(nickname);
      await expectNoHeaderOverlap(page);
      await entry(page).locator('summary').click();
      const account = entry(page).getByRole('link', { name: /帳號/ });
      await expect(account).toBeInViewport({ ratio: 1 });
      await expect(account).toHaveAttribute('target', '_blank');
      await expect(entry(page).getByRole('button', { name: /登出/ })).toBeInViewport({ ratio: 1 });
      await evidence(page, 'member-room-menu');
      await entry(page).locator('summary').click();
      await expect(account).toBeHidden();
    }

    // HDR-A3: an accepted move while the menu is open.
    await page.setViewportSize(DESKTOP);
    await entry(page).locator('summary').click();
    const row = page.getByTestId(`ranking-row-${nickname}`);
    await expect(row).toHaveAttribute('data-score', '0');
    await page.getByTestId('refill-jobs').click();
    await page.locator('[data-testid^="job-remove-"]').first().click();
    await page.getByTestId('ca-confirm').click();
    await expect(row).toHaveAttribute('data-score', '1');
    await expect(entry(page).getByRole('button', { name: /登出/ })).toBeVisible();

    // HDR-A2: signing out returns to the same room and keeps the seat.
    await entry(page).getByRole('button', { name: /登出/ }).click();
    await expect(entry(page)).toHaveAttribute('href', `/sign-in?callbackUrl=${encodeURIComponent(`/game/${matchId}`)}`);
    expect(new URL(page.url()).pathname).toBe(`/game/${matchId}`);
    await dismissRoundStartOverlay(page);
    await expect(row).toHaveAttribute('data-you', 'true');
    await expect(row).toHaveAttribute('data-score', '1');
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
