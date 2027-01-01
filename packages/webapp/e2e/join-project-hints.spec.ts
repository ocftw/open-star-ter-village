/**
 * #508 join-project hints on /dev?seed=e2e-2: after three projects are started,
 * 加入專案 lights matching rows, fades the rest, and keeps the selected job tile
 * a single orange ring that does not move.
 */
import { expect, test, type Page } from '@playwright/test';
import { confirmButton, endTurnButton, dismissRoundStartOverlay, selectDevPerspective, openActionPanel, type DevPerspective } from './devTools';

const setups = [
  ['player1', '37hg6q', '6tgd3p'],
  ['player2', 'edfu208', 'qm86c4o'],
  ['player3', 'i2n71f', '1ts8gf8'],
] as const satisfies readonly (readonly [DevPerspective, string, string])[];

const panel = (page: Page) => page.getByTestId('context-action');
const project = (page: Page, index: number) => page.getByTestId(`project-slot-${index}`);

async function prepare(page: Page) {
  await page.goto('/dev?seed=e2e-2');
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
    await expect(project(page, index)).toBeVisible();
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

for (const [width, height] of [[1280, 900], [390, 844]] as const) {
  test(`join hints at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await prepare(page);

    await openActionPanel(page);
    await page.getByTestId('action-recruit').click();
    if (width < 500) await page.getByTestId('dock-action').click(); // close the sheet to see the board

    const lit = page.locator('.project-card__progress-row--hinted');
    const faded = page.locator('[data-join-unavailable]');
    const glowing = page.locator('.project-card--generalHint');

    // JOIN-A3: nothing picked, joinable projects glow and no rows are lit.
    expect(await glowing.count()).toBeGreaterThan(0);
    await expect(lit).toHaveCount(0);
    await expect(faded).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`unselected-${width}.png`) });

    // Pick a job card: glow gone, rows lit, unavailable projects faded.
    const job = page.locator('[data-testid^="job-card-"]').first();
    const before = await job.boundingBox();
    await job.scrollIntoViewIfNeeded();
    await job.click();
    await expect(glowing).toHaveCount(0);
    expect(await lit.count() + await faded.count()).toBeGreaterThan(0);
    for (const card of await faded.all()) {
      await expect(card.locator('.project-card__control')).toHaveCount(0);
    }
    // JOIN-A6: single ring, no movement.
    const after = await job.boundingBox();
    expect(after).toEqual(before);
    await expect(job).toHaveCSS('outline-style', 'none');
    await page.screenshot({ path: testInfo.outputPath(`selected-${width}.png`) });

    // Cancel clears every hint (JOIN-A7).
    await openActionPanel(page);
    await page.getByTestId('ca-cancel').click();
    await expect(lit).toHaveCount(0);
    await expect(faded).toHaveCount(0);
    await expect(glowing).toHaveCount(0);
  });
}
