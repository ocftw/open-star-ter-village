/**
 * #522 AP meter in the mobile strip, through real accepted moves (no injected state).
 * Seed e2e-3: round 1 event 番茄醬工作法, round 2 event 青年補助. Alice and Bob create projects in
 * round 1 (so Charlie is the only lowest scorer), then Charlie really receives a fifth AP in round 2.
 * Rules are untouched; local offline dev game with all three seats on one page.
 */
import { expect, test, type Page } from '@playwright/test';
import { confirmButton, dismissRoundStartOverlay, openActionPanel, selectDevPerspective, type DevPerspective } from './devTools';

const NAMES = { player1: 'Alice', player2: 'Bob', player3: 'Charlie' } as const;

async function expectAp(page: Page, name: string, ap: number, width: number) {
  const meter = page.getByTestId('turn-ap');
  await expect(meter.getByRole('img')).toHaveAttribute('aria-label', `${name} 剩餘 ${ap} AP`);
  await expect(meter).toHaveAttribute('data-ap', String(ap));
  await expect(page.locator('.turn-ap__dot')).toHaveCount(Math.max(ap, 4));
  await expect(page.locator('.turn-ap__dot[data-remaining="true"]')).toHaveCount(ap);
  const [queue, box, event] = await Promise.all([
    page.getByTestId('turn-queue').boundingBox(),
    meter.boundingBox(),
    page.getByTestId('event-button').boundingBox(),
  ]);
  expect(queue!.x + queue!.width).toBeLessThanOrEqual(box!.x + 0.5);
  expect(box!.x + box!.width).toBeLessThanOrEqual(event!.x + 0.5);
  expect(event!.x + event!.width).toBeLessThanOrEqual(width);
  for (const dot of await page.locator('.turn-ap__dot').all()) {
    const b = (await dot.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(box!.x - 0.5);
    expect(b.x + b.width).toBeLessThanOrEqual(event!.x + 0.5);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}

async function swipeLeft(page: Page, selector: string) {
  const row = page.locator(selector);
  await row.scrollIntoViewIfNeeded();
  const box = (await row.boundingBox())!;
  const y = box.y + box.height / 2;
  const x0 = box.x + box.width * 0.75;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
  for (let step = 1; step <= 12; step++) {
    await page.waitForTimeout(16);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 - (140 * step) / 12, y }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

async function as(page: Page, who: DevPerspective) {
  await dismissRoundStartOverlay(page);
  await selectDevPerspective(page, who);
  await dismissRoundStartOverlay(page);
}

async function createProject(page: Page) {
  await openActionPanel(page);
  await page.getByTestId('action-createProject').click();
  await page.locator('[data-testid^="hand-card-"]:not([aria-disabled="true"])').first().click();
  await page.locator('[data-testid^="job-card-"]:not([aria-disabled="true"]):not([data-visual-state="disabled"])').first().click();
  await confirmButton(page).click();
}

async function closeActionPanel(page: Page) {
  const dock = page.getByTestId('dock-action');
  if ((await dock.getAttribute('aria-expanded')) === 'true') await dock.click();
  await expect(dock).toHaveAttribute('aria-expanded', 'false');
}

async function refill(page: Page) {
  await closeActionPanel(page); // REFILL lives in the market, not the container
  await page.getByTestId('refill-jobs').click();
  await page.locator('.job-remove').first().click();
  await confirmButton(page).click();
}

async function contributeOwned(page: Page) {
  await openActionPanel(page);
  await page.getByTestId('action-contributeOwnedProjects').click();
  await page.getByTestId('projects-yours').getByTestId('contribution-increment').first().click();
  await confirmButton(page).click();
}

async function endTurn(page: Page) {
  await page.getByTestId('dock-end-turn').click();
  await confirmButton(page).click();
}

for (const [width, height] of [[390, 844], [420, 1170]] as const) {
  test(`AP 4→3→1→0, 青年補助 5→4, handoff and perspectives at ${width}px`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/dev?seed=e2e-3');
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('turn-ap')).toBeVisible({ timeout: 20_000 });

    // Round 1 · Alice (4 → 3 → 1 → 0).
    await expectAp(page, 'Alice', 4, width);
    await refill(page);
    await expectAp(page, 'Alice', 3, width);
    await createProject(page);
    await expectAp(page, 'Alice', 1, width);
    await contributeOwned(page);
    // 0 AP ends the turn on its own (game.ts endIf), so the strip hands off to Bob at once.
    await as(page, 'player2');
    await expectAp(page, 'Bob', 4, width);
    await createProject(page);
    await expectAp(page, 'Bob', 2, width);
    await as(page, 'player1'); // seated waiting viewer sees Bob's 2, not her own
    await expectAp(page, 'Bob', 2, width);
    await expect(page.getByTestId('dock-action')).toBeDisabled();
    await as(page, 'observer');
    await expectAp(page, 'Bob', 2, width);
    await expect(page.getByTestId('hand-panel')).toHaveCount(0);
    await as(page, 'player2');
    await endTurn(page);

    // Round 1 · Charlie ends straight away so he is the only lowest scorer.
    await as(page, 'player3');
    await expectAp(page, 'Charlie', 4, width);
    await endTurn(page);

    // Round 2 · Alice and Bob end; Charlie then holds the real 青年補助 fifth AP.
    await as(page, 'player1');
    await expectAp(page, 'Alice', 4, width); // reset after her round-1 turn
    await endTurn(page);
    await as(page, 'player2');
    await expectAp(page, 'Bob', 4, width);
    await endTurn(page);

    for (const who of ['player3', 'player1', 'observer'] as const) {
      await as(page, who);
      await expectAp(page, 'Charlie', 5, width);
    }
    await as(page, 'player3');
    await refill(page); // accepted one-AP move: 5 → 4
    await expectAp(page, 'Charlie', 4, width);
    // Projects row (two others' projects overflow sideways): swipe pans it and selects nothing.
    await as(page, 'observer');
    const grid = page.locator('[data-testid="projects-others"] .project-area-grid');
    expect(await grid.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await swipeLeft(page, '[data-testid="projects-others"] .project-area-grid');
    await expect.poll(() => grid.evaluate((el) => el.scrollLeft)).toBeGreaterThan(20);
    await expect(page.locator('[data-testid="projects-others"] [aria-pressed="true"]')).toHaveCount(0);
    for (const who of ['player1', 'observer'] as const) {
      await as(page, who);
      await expectAp(page, NAMES.player3, 4, width);
    }
  });
}
