/**
 * #521 mobile action sheet + two-button dock, through real accepted moves on /dev?seed=e2e-2
 * (local offline dev game, no injected state). 0 AP ends a turn on its own, so the AP=0
 * blocked-action rule is covered in Jest (MobileActionSheet.test.tsx).
 * Set ISSUE521_SHOTS=<dir> to also write the evidence screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { confirmButton, dismissRoundStartOverlay } from './devTools';

const shotsDir = process.env.ISSUE521_SHOTS;
const shot = async (page: Page, name: string) => {
  if (shotsDir) await page.screenshot({ path: `${shotsDir}/${name}.png` });
};
const ap = (page: Page) => page.getByTestId('turn-ap');
const toggle = (page: Page) => page.getByTestId('dock-action');

async function boot(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/dev?seed=e2e-2');
  await dismissRoundStartOverlay(page);
  await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20_000 });
}

for (const [width, height] of [[390, 844], [420, 1170], [390, 480]] as const) {
  test(`dock + sheet flow at ${width}x${height}`, async ({ page }) => {
    test.setTimeout(120_000);
    await boot(page, width, height);
    const sheet = page.getByTestId('mobile-action-sheet');
    const endTurn = page.getByTestId('dock-end-turn');
    const startAp = await ap(page).getAttribute('data-ap');

    // MA-A1: closed dock.
    await expect(toggle(page)).toHaveText('行動');
    await expect(endTurn).toHaveText('結束我的回合');
    await expect(sheet).toBeHidden();
    await shot(page, `mobile-${width}x${height}-closed-dock`);

    // MA-A1/A2: open idle sheet.
    await toggle(page).click();
    await expect(toggle(page)).toHaveText('收起行動');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(endTurn).toHaveText('結束我的回合');
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId('mobile-action-sheet-heading')).toBeFocused();
    await expect(sheet.locator('[data-testid^="action-"]')).toHaveCount(4);
    await expect(sheet.getByTestId('ca-cancel')).toBeDisabled();
    await expect(sheet.getByRole('button', { name: '結束我的回合' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '結束我的回合' })).toHaveCount(1);
    await expect(sheet.getByTestId('action-contributeOwnedProjects')).toContainText(/\+[45]/); // live rule value, never the prototype sample
    // Sheet sits above the dock, inside the viewport, and scrolls to the cancel button.
    const sheetBox = (await sheet.boundingBox())!;
    const dockBox = (await endTurn.boundingBox())!;
    const apBox = (await ap(page).boundingBox())!;
    const eventBox = (await page.getByTestId('event-button').boundingBox())!;
    const topStackBottom = Math.max(apBox.y + apBox.height, eventBox.y + eventBox.height);
    expect(sheetBox.y).toBeGreaterThanOrEqual(topStackBottom - 0.5);
    expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(dockBox.y + 1);
    await expect(ap(page)).toBeInViewport();
    await expect(page.getByTestId('event-button')).toBeInViewport();
    await sheet.getByTestId('ca-cancel').scrollIntoViewIfNeeded();
    await expect(sheet.getByTestId('ca-cancel')).toBeInViewport();
    await shot(page, `mobile-${width}x${height}-open-idle`);

    // Escape folds presentation only and returns focus to the toggle.
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(toggle(page)).toBeFocused();
    await expect(toggle(page)).toHaveText('行動');
    await expect(ap(page)).toHaveAttribute('data-ap', startAp!);
    await toggle(page).click();
    await expect(sheet).toBeVisible();

    // MA-A3: during START the left toggle only folds; selections survive, cancel resets.
    await sheet.getByTestId('action-createProject').click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'createProject');
    const picked = page.locator('[data-testid^="hand-card-"]:not([aria-disabled="true"])').first();
    const pickedId = (await picked.getAttribute('data-testid'))!;
    await picked.click();
    await expect(toggle(page)).toBeEnabled();
    await expect(toggle(page)).toHaveText('收起行動');
    await expect(ap(page)).toHaveAttribute('data-ap', startAp!);
    for (const how of ['click', 'Escape'] as const) {
      if (how === 'click') await toggle(page).click();
      else await page.keyboard.press('Escape');
      await expect(sheet).toBeHidden();
      await expect(toggle(page)).toHaveText('行動');
      await expect(toggle(page)).toBeEnabled();
      if (how === 'Escape') await expect(toggle(page)).toBeFocused();
      await expect(ap(page)).toHaveAttribute('data-ap', startAp!);
      await toggle(page).click();
      await expect(sheet).toBeVisible();
      await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'createProject');
      await expect(page.getByTestId(pickedId)).toBeVisible();
      await expect(sheet.getByTestId('start-clear-project')).toBeVisible();
    }
    await sheet.getByTestId('ca-cancel').click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'idle');
    await expect(ap(page)).toHaveAttribute('data-ap', startAp!);
    await expect(toggle(page)).toBeEnabled();

    // Start a real project so 貢獻自己的專案 is legal, then stage a contribution.
    if (!(await sheet.isVisible())) await toggle(page).click();
    await sheet.getByTestId('action-createProject').click();
    await page.getByTestId('hand-card-37hg6q').click();
    await page.getByTestId('job-card-6tgd3p').click();
    await confirmButton(page).click();
    await expect(page.getByTestId('project-slot-0')).toBeVisible();
    const afterStartAp = await ap(page).getAttribute('data-ap');
    if (!(await sheet.isVisible())) await toggle(page).click();
    await expect(toggle(page)).toBeEnabled();
    await sheet.getByTestId('action-contributeOwnedProjects').click();
    await expect(page.getByTestId('context-action')).toHaveAttribute('data-mode', 'contributeOwnedProjects');
    const plus = page.getByTestId('projects-yours').getByTestId('contribution-increment').first();
    await plus.scrollIntoViewIfNeeded();
    await plus.click();
    await expect(page.getByTestId('contribution-confirm-bar')).toBeVisible();

    // #522 auto-folds non-START actions; if the sheet is still open, fold it explicitly.
    if (await sheet.isVisible()) await toggle(page).click();
    await expect(sheet).toBeHidden();
    await toggle(page).click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'contributeOwnedProjects');
    await expect(page.getByTestId('contribution-confirm-bar')).toBeVisible();
    await page.getByTestId('event-button').focus();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(toggle(page)).toBeFocused();
    await toggle(page).click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'contributeOwnedProjects');
    await expect(page.getByTestId('contribution-confirm-bar')).toBeVisible();
    await expect(ap(page)).toHaveAttribute('data-ap', afterStartAp!);
    await sheet.getByTestId('ca-cancel').click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'idle');
    await expect(page.getByTestId('mobile-action-sheet-heading')).toBeFocused();
    await expect(page.getByTestId('contribution-confirm-bar')).toHaveCount(0);
    await expect(ap(page)).toHaveAttribute('data-ap', afterStartAp!);

    // EVENT stays above the dock (top layer): the dialog opens and the dock does not cover it.
    if (await sheet.isVisible()) await toggle(page).click(); // at short heights the open sheet covers the strip
    await page.getByTestId('event-button').click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => {
      const d = document.querySelector('dialog[open]')!.getBoundingClientRect();
      const hit = document.elementFromPoint(d.x + d.width / 2, Math.min(d.y + d.height - 4, innerHeight - 4));
      return !!hit?.closest('dialog');
    })).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Right dock button: existing end-turn confirmation; the turn advances only once accepted.
    const player = await ap(page).getAttribute('data-ap-player');
    await endTurn.click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'endActionTurn');
    await expect(confirmButton(page)).toBeFocused();
    await expect(ap(page)).toHaveAttribute('data-ap-player', player!);
    await sheet.getByTestId('ca-cancel').click();
    await expect(ap(page)).toHaveAttribute('data-ap-player', player!);
    await endTurn.click();
    await confirmButton(page).click();
    await expect(ap(page)).not.toHaveAttribute('data-ap-player', player!);
  });
}

for (const [width, height] of [[360, 640], [320, 568], [844, 390], [390, 664]] as const) {
  test(`open non-START sheet leaves AP and EVENT visible at ${width}x${height}`, async ({ page }) => {
    await boot(page, width, height);
    await toggle(page).click();
    const sheet = page.getByTestId('mobile-action-sheet');
    await expect(sheet).toBeVisible();
    const sheetBox = (await sheet.boundingBox())!;
    const apBox = (await ap(page).boundingBox())!;
    const eventBox = (await page.getByTestId('event-button').boundingBox())!;
    const topStackBottom = Math.max(apBox.y + apBox.height, eventBox.y + eventBox.height);
    expect(sheetBox.y).toBeGreaterThanOrEqual(topStackBottom - 0.5);
    await expect(ap(page)).toBeInViewport();
    await expect(page.getByTestId('event-button')).toBeInViewport();
  });
}

test('waiting viewer keeps both dock slots, disabled, with the waiting note in the page', async ({ page }) => {
  await boot(page, 390, 844);
  await page.getByTestId('dock-end-turn').click();
  await confirmButton(page).click();
  await dismissRoundStartOverlay(page);
  await expect(toggle(page)).toHaveText('行動');
  await expect(toggle(page)).toBeDisabled();
  await expect(page.getByTestId('dock-end-turn')).toBeDisabled();
  await shot(page, 'mobile-390-waiting-dock');
});

for (const [width, height] of [[320, 568], [844, 390]] as const) {
  test(`end-turn confirm is readable inside the capped sheet at ${width}x${height}`, async ({ page }) => {
    await boot(page, width, height);
    const sheet = page.getByTestId('mobile-action-sheet');
    await page.getByTestId('dock-end-turn').click();
    await expect(sheet.getByTestId('context-action')).toHaveAttribute('data-mode', 'endActionTurn');
    await expect(confirmButton(page)).toBeFocused();
    // Measure immediately, before any Playwright click auto-scroll.
    const inside = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="mobile-action-sheet"]')!.getBoundingClientRect();
      const c = document.querySelector('[data-testid="ca-confirm"]')!.getBoundingClientRect();
      return c.top >= box.top - 0.5 && c.bottom <= box.bottom + 0.5;
    });
    expect(inside).toBe(true);
    await expect(ap(page)).toBeInViewport();
    await expect(page.getByTestId('event-button')).toBeInViewport();
  });
}

test('desktop 1280 keeps the parallel 取消行動 / 結束我的回合 footer and has no dock', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/dev?seed=e2e-2');
  await dismissRoundStartOverlay(page);
  const panel = page.getByTestId('context-action');
  await expect(panel.getByTestId('ca-cancel')).toBeVisible();
  await expect(panel.getByTestId('end-turn')).toBeVisible();
  await expect(panel.getByTestId('ap-dots')).toBeVisible();
  await expect(page.getByTestId('mobile-dock')).toHaveCount(0);
  await shot(page, 'desktop-1280-footer-unchanged');
});
