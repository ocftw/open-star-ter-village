/**
 * #508 join-project hints on /dev?seed=e2e-2: after three projects are started,
 * 加入專案 lights matching rows, fades the rest, and keeps the selected job tile
 * a single orange ring that does not move (JOIN-A1 to A3, A6, A7).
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

const JOB = '工程師';
const OTHER_JOB = '社群行銷';
const HINT = '點選亮起的專案。';

const card = (page: Page, name: string) => page.locator('[data-testid^="project-slot-"], [data-testid^="projectSlot-"]').filter({ hasText: name });
const jobCard = (page: Page, name: string) => page.locator(`[data-testid^="job-card-"][data-job-name="${name}"]`).first();

for (const [width, height] of [[1280, 900], [390, 844]] as const) {
  test(`join hints at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const mobile = width < 500;
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await prepare(page);

    await openActionPanel(page);
    await page.getByTestId('action-recruit').click();
    // BoardGame closes the mobile sheet by itself when 加入專案 is selected.
    const dock = page.getByTestId('dock-action');
    if (mobile) await expect(dock).toHaveAttribute('aria-expanded', 'false');

    const lit = page.locator('.project-card__progress-row--hinted');
    const faded = page.locator('[data-join-unavailable]');
    const glowing = page.locator('.project-card--generalHint');
    const litRows = (name: string) => card(page, name).locator('.project-card__progress-row--hinted');
    const litNames = async (name: string) =>
      card(page, name).locator('.project-card__progress-row--hinted [title]').evaluateAll((els) => els.map((el) => el.getAttribute('title')));
    const hintText = async () => {
      if (mobile) await openActionPanel(page);
      const text = (await panel(page).textContent()) ?? '';
      if (mobile) {
        await dock.click();
        await expect(dock).toHaveAttribute('aria-expanded', 'false');
      }
      return text;
    };

    // JOIN-A3: nothing picked, joinable projects glow and no rows are lit.
    expect(await glowing.count()).toBeGreaterThan(0);
    await expect(lit).toHaveCount(0);
    await expect(faded).toHaveCount(0);
    expect(await hintText()).not.toContain(HINT);
    await page.screenshot({ path: testInfo.outputPath(`unselected-${width}.png`) });
    if (!mobile) {
      // The halo of the leftmost card is not cut by the scrolling .project-area.
      const area = page.locator('.project-area');
      const areaBox = (await area.boundingBox())!;
      const firstBox = (await card(page, '國民法官').boundingBox())!;
      expect(firstBox.x - areaBox.x).toBeGreaterThanOrEqual(7);
      expect(areaBox.x + areaBox.width - (firstBox.x + firstBox.width)).toBeGreaterThanOrEqual(7);
      expect(await area.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      // Nor is the halo of the last row, once scrolled to the end.
      await area.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      const lastBox = (await page.locator('.project-area .project-card').last().boundingBox())!;
      expect(areaBox.y + areaBox.height - (lastBox.y + lastBox.height)).toBeGreaterThanOrEqual(7);
      await area.evaluate((el) => { el.scrollTop = 0; });
    }

    // Pick the 工程師 card: glow gone, only the 工程師 row lit, the rest faded.
    const job = jobCard(page, JOB);
    await job.scrollIntoViewIfNeeded();
    // Measured against the market, not the page: a click can scroll the page to clear the mobile dock.
    const market = page.locator('.job-market').first();
    const placeInMarket = async () => {
      const [tile, frame] = [(await job.boundingBox())!, (await market.boundingBox())!];
      return [tile.x - frame.x, tile.y - frame.y, tile.width, tile.height].map(Math.round);
    };
    const before = await placeInMarket();
    await job.click();
    await expect(job).toHaveAttribute('data-selected', 'true');
    await expect(glowing).toHaveCount(0);
    for (const name of ['國民法官', 'Panoramax']) {
      await expect(litRows(name)).toHaveCount(1);
      expect(await litNames(name)).toEqual([JOB]);
      await expect(card(page, name)).not.toHaveAttribute('data-join-unavailable', /.*/);
    }
    const blocked = card(page, '公共政策網路參與平臺');
    await expect(blocked).toHaveAttribute('data-join-unavailable', 'true');
    await expect(blocked.locator('.project-card__control')).toHaveCount(0);
    await expect(blocked.locator('.project-card__progress-row--hinted')).toHaveCount(0);
    await blocked.click({ force: true }); // pointer
    await blocked.focus();
    await page.keyboard.press('Enter'); // keyboard
    await page.keyboard.press('Space');
    await expect(page.locator('.project-card--focused')).toHaveCount(0);
    await expect(blocked).toHaveAttribute('data-join-unavailable', 'true');
    expect(await hintText()).toContain(HINT);

    // JOIN-A6: single ring, no movement, ring not clipped by the market.
    expect(await placeInMarket()).toEqual(before);
    await expect(job).toHaveCSS('outline-style', 'none');
    const clipper = page.locator('.market-carousel__row, .job-market').first();
    const box = (await job.boundingBox())!;
    const clip = (await clipper.boundingBox())!;
    expect(box.x - 2).toBeGreaterThanOrEqual(clip.x);
    expect(box.y - 2).toBeGreaterThanOrEqual(clip.y);
    expect(box.x + box.width + 2).toBeLessThanOrEqual(clip.x + clip.width);
    expect(box.y + box.height + 2).toBeLessThanOrEqual(clip.y + clip.height);
    await page.screenshot({ path: testInfo.outputPath(`job-selected-${width}.png`) });

    // Select 國民法官: keeps the ring and its lit row.
    const judge = card(page, '國民法官');
    await judge.locator('.project-card__control').click();
    await expect(judge).toHaveClass(/project-card--focused/);
    expect(await litNames('國民法官')).toEqual([JOB]);
    await page.screenshot({ path: testInfo.outputPath(`both-selected-${width}.png`) });

    // Change to 社群行銷: 國民法官 no longer fits but stays ringed, unfaded and deselectable.
    await jobCard(page, OTHER_JOB).scrollIntoViewIfNeeded();
    await jobCard(page, OTHER_JOB).click();
    await expect(judge).toHaveClass(/project-card--focused/);
    await expect(judge).not.toHaveAttribute('data-join-unavailable', /.*/);
    await judge.locator('.project-card__control').click();
    await expect(judge).not.toHaveClass(/project-card--focused/);
    await expect(judge).toHaveAttribute('data-join-unavailable', 'true');
    await expect(judge.locator('.project-card__control')).toHaveCount(0);

    // Keyboard focus: the black :focus-visible outline shows on the job card.
    const key = jobCard(page, OTHER_JOB);
    await page.keyboard.press('Shift');
    await key.focus();
    await expect(key).toHaveCSS('outline-style', 'solid');
    await expect(key).toHaveCSS('outline-width', '3px');

    // Cancel clears every hint (JOIN-A7).
    await openActionPanel(page);
    await page.getByTestId('ca-cancel').click();
    await expect(lit).toHaveCount(0);
    await expect(faded).toHaveCount(0);
    await expect(glowing).toHaveCount(0);
  });
}
