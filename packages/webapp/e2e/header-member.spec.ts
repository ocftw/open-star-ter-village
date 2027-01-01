/**
 * E2E: the member entry in the Home and Rules headers, and the in-game header whose only controls are rules and leave (#547).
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

const nicknameMenu = (page: Page) => page.locator('.lobby-member');

async function evidence(page: Page, name: string) {
  const directory = process.env.MEMBER_EVIDENCE_DIR;
  if (!directory) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(directory, `${name}-${page.viewportSize()!.width}.png`), animations: 'disabled' });
}

/** Rules and leave are the only controls; the brand, round and both buttons sit side by side inside the header. */
async function expectOnlyRulesAndLeave(page: Page) {
  const { width } = page.viewportSize()!;
  const header = page.getByTestId('app-header');
  await expect(header.locator('a, button, summary, input')).toHaveCount(2);
  await expect(header.getByRole('button', { name: '規則 RULES' })).toBeInViewport({ ratio: 1 });
  await expect(header.getByRole('button', { name: '離開 LEAVE' })).toBeInViewport({ ratio: 1 });
  const boxes = await header.evaluate((element) =>
    Array.from(element.querySelectorAll('[data-testid="header-brand"], [data-testid="round-progress"], [data-testid="header-rules"], [data-testid="header-leave"]'))
      .map((e) => { const { left, right } = e.getBoundingClientRect(); return { left, right }; })
      .filter((b) => b.right > b.left)
      .sort((a, b) => a.left - b.left));
  // Brand, both buttons and, on phones, the round counter.
  expect(boxes).toHaveLength(width < 900 ? 4 : 3);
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

    test('the game header opens the rules in place, and leaves only after asking', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      await expectOnlyRulesAndLeave(page);
      const url = page.url();
      await page.getByTestId('header-brand').click();
      await expect(page.getByTestId('exit-dialog')).toHaveCount(0);
      await evidence(page, 'game-header');

      await page.getByTestId('header-rules').click();
      await expect(page.getByTestId('tutorial-body')).toContainText('遊戲目標');
      await expect(page.getByTestId('tutorial-dialog').locator('a')).toHaveCount(0);
      await expect(page.getByTestId('tutorial-close')).toBeInViewport({ ratio: 1 });
      await evidence(page, 'game-rules-dialog');
      await page.getByTestId('tutorial-close').click();
      await expect(page.getByTestId('tutorial-dialog')).toHaveCount(0);
      expect(page.url()).toBe(url);

      await page.getByTestId('header-leave').click();
      for (const id of ['exit-keep-seat', 'exit-leave-seat', 'exit-cancel']) {
        await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
      }
      await evidence(page, 'game-leave-dialog');
      await page.getByTestId('exit-cancel').click();
      await expect(page.getByTestId('exit-dialog')).toHaveCount(0);
      await expect(page.getByTestId('header-leave')).toBeFocused();
      await page.getByTestId('header-leave').click();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('exit-dialog')).toHaveCount(0);
      await expect(page.getByTestId('header-leave')).toBeFocused();
      expect(page.url()).toBe(url);

      await openActionPanel(page);
      await endTurnButton(page).click();
      await page.getByTestId('ca-confirm').click();
      await expect(page.getByTestId('context-action')).toHaveCount(0);

      await page.getByTestId('header-leave').click();
      await page.getByTestId('exit-keep-seat').click();
      await expect(page).toHaveURL(/\/lobby$/);
    });
  });
}

test('the in-game wordmark shows from 375px and the header still fits', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/dev?seed=e2e-2');
  await dismissRoundStartOverlay(page);
  const wordmark = page.getByTestId('header-brand').getByText('開源星手村');
  await expect(wordmark).toBeVisible();
  await expectOnlyRulesAndLeave(page);
  await page.setViewportSize({ width: 374, height: 844 });
  await expect(wordmark).toBeHidden();
  await expectOnlyRulesAndLeave(page);
});

for (const [button, dialog] of [['header-rules', 'tutorial-dialog'], ['header-leave', 'exit-dialog']]) {
  test(`${dialog} stays open when the layout swaps at 900px`, async ({ page }) => {
    await page.setViewportSize({ width: 899, height: 844 });
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    for (const [width, docks] of [[900, 0], [899, 1]]) {
      await page.getByTestId(button).click();
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByTestId('mobile-dock')).toHaveCount(docks);
      await expect(page.getByTestId(dialog)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId(dialog)).toHaveCount(0);
      await expect(page.getByTestId(button)).toBeFocused();
    }
  });
}

test('a member signs in from Home, and the game room shows no member entry', async ({ page }) => {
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

    // No account or sign-out control in the match, at every width.
    for (const viewport of [DESKTOP, ...PHONES]) {
      await page.setViewportSize(viewport);
      await expectOnlyRulesAndLeave(page);
      await expect(page.getByTestId('app-header')).not.toContainText(nickname);
    }

    // HDR-A2: leaving with the seat kept, then signing out on Home returns to Home.
    await page.getByTestId('header-leave').click();
    await page.getByTestId('exit-keep-seat').click();
    await expect(page).toHaveURL(/\/lobby$/);
    await page.goto('/');
    await nicknameMenu(page).locator('summary').click();
    await nicknameMenu(page).getByRole('button', { name: /登出/ }).click();
    await expect(page.getByTestId('app-header').getByRole('link', { name: /登入/ })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/');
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
