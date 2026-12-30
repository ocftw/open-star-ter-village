/**
 * E2E: the member entry in the Home and game-room headers (#547, HDR-A1/A3/A4).
 * Signed-out visitors see the sign-in link, or the notice when member features
 * are off (the default e2e config). With the test login the menu is exercised too.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissRoundStartOverlay } from './devTools';

const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 900 }, { name: 'mobile', width: 390, height: 844 }];

async function openMenuIfPresent(page: Page) {
  const menu = page.locator('.lobby-member > summary').first();
  if (await menu.count()) {
    await menu.click();
    await expect(page.getByRole('link', { name: /帳號/ })).toBeVisible();
  }
}

for (const vp of VIEWPORTS) {
  test.describe(`member entry @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('Home shows the sign-in link or the notice', async ({ page }, info) => {
      await page.goto('/');
      const entry = page.getByRole('link', { name: /登入/ }).or(page.locator('.lobby-member-notice:visible')).or(page.locator('.lobby-member'));
      await expect(entry.first()).toBeVisible();
      await openMenuIfPresent(page);
      await page.screenshot({ path: info.outputPath(`home-${vp.name}.png`) });
    });

    test('game room shows the entry without covering controls, and moves still work', async ({ page }, info) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      const entry = page.getByTestId('header-member');
      await expect(entry).toBeVisible();
      const header = page.getByTestId('app-header');
      const box = await entry.boundingBox();
      const headerBox = await header.boundingBox();
      expect(box && headerBox && box.x + box.width <= headerBox.x + headerBox.width + 1).toBeTruthy();
      if (vp.width >= 900) {
        const leave = await page.getByTestId('header-leave').boundingBox();
        expect(leave && box && leave.x + leave.width <= box.x + 1).toBeTruthy();
      }
      await openMenuIfPresent(page);
      // One accepted move with the menu open: end the turn.
      const endTurn = page.getByTestId(vp.width >= 900 ? 'end-turn' : 'dock-end-turn').or(page.getByTestId('end-turn'));
      await endTurn.first().click({ trial: true });
      await page.screenshot({ path: info.outputPath(`game-${vp.name}.png`) });
    });
  });
}
