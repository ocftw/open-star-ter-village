import { expect, test, type Page } from '@playwright/test';
import { startThreeProjects } from './devTools';

const progress = (page: Page) => page.getByTestId('round-progress');

test('round progress reads 回合 2 / 6 on desktop and mobile after three projects (#553)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await startThreeProjects(page);

  // Desktop: above 影響力排行, header has no round pill.
  await expect(progress(page)).toHaveText('回合 2 / 6');
  await expect(progress(page)).toHaveAccessibleName('第 2 輪，共 6 輪 · Round 2 of 6');
  await expect(page.getByTestId('header-round')).toHaveCount(0);
  const desktopBox = (await progress(page).boundingBox())!;
  const rankingBox = (await page.getByTestId('influence-ranking').boundingBox())!;
  expect(desktopBox.y + desktopBox.height).toBeLessThanOrEqual(rankingBox.y + 1);
  await expect(page.getByTestId('event-button')).toBeVisible();

  // Mobile: compact chip on the right of the header, at least 44px tall, clear of the logo.
  for (const width of [390, 420]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByTestId('mobile-dock')).toBeVisible();
    await expect(page.getByTestId('influence-ranking')).toHaveCount(0);
    await expect(page.getByTestId('header-round')).toHaveCount(0);
    await expect(progress(page)).toHaveCount(1);
    await expect(progress(page)).toHaveText('回合 2 / 6');
    await expect(progress(page)).toHaveAccessibleName('第 2 輪，共 6 輪 · Round 2 of 6');
    const chip = (await progress(page).boundingBox())!;
    const header = (await page.getByTestId('app-header').boundingBox())!;
    const logo = (await page.getByTestId('header-brand').boundingBox())!;
    expect(chip.height).toBeGreaterThanOrEqual(44);
    expect(chip.y).toBeGreaterThanOrEqual(header.y);
    expect(chip.y + chip.height).toBeLessThanOrEqual(header.y + header.height);
    expect(chip.x).toBeGreaterThanOrEqual(logo.x + logo.width);
    expect(chip.x + chip.width).toBeLessThanOrEqual(header.x + header.width);
    expect(chip.x + chip.width / 2).toBeGreaterThan(header.x + header.width / 2);
    await expect(progress(page).locator('button, a')).toHaveCount(0);
  }
});
