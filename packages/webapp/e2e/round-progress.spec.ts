import { expect, test, type Page } from '@playwright/test';
import { confirmButton, endTurnButton, dismissRoundStartOverlay, selectDevPerspective, type DevPerspective, openActionPanel } from './devTools';

// Round 1 of /dev?seed=e2e-2: three players start a project each (as contribute-flow.spec.ts does),
// which rolls the table into round 2 of 6 (three players → 5 events + the end-game round).
const setups = [
  ['player1', '37hg6q', '6tgd3p'],
  ['player2', 'edfu208', 'qm86c4o'],
  ['player3', 'i2n71f', '1ts8gf8'],
] as const satisfies readonly (readonly [DevPerspective, string, string])[];

const panel = (page: Page) => page.getByTestId('context-action');
const progress = (page: Page) => page.getByTestId('round-progress');

async function startThreeProjects(page: Page) {
  await page.goto('/dev?seed=e2e-2');
  await dismissRoundStartOverlay(page);
  await expect(progress(page)).toHaveAccessibleName('第 1 輪，共 6 輪 · Round 1 of 6');
  for (let index = 0; index < setups.length; index++) {
    const [perspective, handId, jobId] = setups[index];
    await dismissRoundStartOverlay(page);
    await selectDevPerspective(page, perspective);
    await dismissRoundStartOverlay(page);
    await expect(panel(page)).toHaveAttribute('data-mode', 'idle');
    await openActionPanel(page);
    await page.getByTestId('action-createProject').click();
    await page.getByTestId(`hand-card-${handId}`).click();
    await page.getByTestId(`job-card-${jobId}`).click();
    await confirmButton(page).click();
    await expect(page.getByTestId(`project-slot-${index}`)).toBeVisible();
    await openActionPanel(page);
    await endTurnButton(page).click();
    await confirmButton(page).click();
    await expect(panel(page)).toHaveCount(0);
  }
  await dismissRoundStartOverlay(page);
  await selectDevPerspective(page, 'player1');
  await dismissRoundStartOverlay(page);
  await expect(panel(page)).toHaveAttribute('data-mode', 'idle');
}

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
    const logo = (await page.getByRole('link', { name: '回首頁 Home' }).boundingBox())!;
    expect(chip.height).toBeGreaterThanOrEqual(44);
    expect(chip.y).toBeGreaterThanOrEqual(header.y);
    expect(chip.y + chip.height).toBeLessThanOrEqual(header.y + header.height);
    expect(chip.x).toBeGreaterThanOrEqual(logo.x + logo.width);
    expect(chip.x + chip.width).toBeLessThanOrEqual(header.x + header.width);
    expect(chip.x + chip.width / 2).toBeGreaterThan(header.x + header.width / 2);
    await expect(progress(page).locator('button, a')).toHaveCount(0);
  }
});
