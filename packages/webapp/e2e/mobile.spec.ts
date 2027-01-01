/**
 * Mobile smoke tests (390×844 viewport): the bottom-sheet board layout
 * (design: MobileVariantA, Webapp Visual Redesign RFC (#399), PR 4) plus responsive lobby screens.
 */
import { test, expect } from '@playwright/test';
import { dismissRoundStartOverlay, closeDevTools, openActionPanel, openDevTools } from './devTools';

test.use({ viewport: { width: 390, height: 844 } });

test.describe('Mobile layout', () => {
  test('round intro has a 44px Chinese title, respects reduced motion and closes on the mask', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/dev?seed=e2e-2');
    const overlay = page.getByTestId('round-start-overlay');
    const title = overlay.getByRole('heading', { name: '回合一', exact: true });
    await expect(title).toBeVisible({ timeout: 20000 });
    await expect(title).toHaveCSS('font-size', '44px');
    await expect(title).toHaveCSS('animation-name', 'none');
    await expect(overlay).toHaveCSS('animation-name', 'none');
    const box = await overlay.getByTestId('event-card-banner').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    // The native dialog routes backdrop clicks to its dialog element.
    await page.getByTestId('event-card-dialog').click({ position: { x: -10, y: -10 } });
    await expect(overlay).toHaveCount(0);
    await dismissRoundStartOverlay(page);
  });

  test('event button closes the strip (after AP) and opens a dismissible card at 390px', async ({ page }) => {
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    const button = page.getByTestId('event-button');
    const card = page.getByTestId('event-card-banner');
    await expect(button).toBeVisible({ timeout: 20000 });
    await expect(button).toHaveCSS('width', '44px');
    await expect(button).toHaveCSS('height', '44px');
    // #522: chips left; AP then EVENT on the right.
    expect(await button.evaluate((element) => element.parentElement?.lastElementChild === element)).toBe(true);
    expect(await button.evaluate((element) => element.previousElementSibling?.getAttribute('data-testid'))).toBe('turn-ap');
    await expect(card).toHaveCount(0);
    await button.click();
    await expect(card).toBeVisible();
    await expect(card).toContainText('事件 EVENT');
    const art = card.locator('.event-art');
    await expect(art).toHaveCSS('width', '70px');
    await expect(art).toHaveCSS('height', '70px');
    const box = await card.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    const artBox = await art.boundingBox();
    const titleBox = await card.getByRole('heading').boundingBox();
    expect(titleBox!.y).toBeGreaterThanOrEqual(artBox!.y + artBox!.height);

    await page.getByRole('button', { name: '知道了' }).click();
    await expect(card).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    await page.getByRole('dialog').click({ position: { x: -10, y: -10 } });
    await expect(card).toHaveCount(0);
    await expect(button).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });

  test('turn queue is horizontal directly under the header at 390px', async ({ page }) => {
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    const strip = page.getByTestId('turn-strip');
    const queue = page.getByTestId('turn-queue');
    const current = page.getByTestId('turn-queue-current');
    await expect(current).toBeVisible({ timeout: 20000 });
    await expect(current).toHaveAttribute('data-player-id', '0');
    await expect(queue).toHaveAttribute('aria-label', /^玩家順序：目前 Alice，接著 Bob、Charlie、Alice、Bob、Charlie、Alice$/);
    await expect(current).toHaveCSS('width', '34px');
    const upcoming = page.getByTestId('turn-queue-next');
    await expect(upcoming).toHaveCount(6);
    await expect(upcoming.first()).toHaveCSS('width', '24px');
    await expect(strip).toHaveCSS('flex-direction', 'row');
    expect(await strip.evaluate((element) => element.previousElementSibling?.getAttribute('data-testid'))).toBe('app-header');
    // Entry animations scale dots around their centres; measure settled boxes.
    await queue.evaluate(async (element) => {
      await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished));
    });
    const currentBox = await current.boundingBox();
    const nextBox = await upcoming.first().boundingBox();
    expect(Math.abs((currentBox!.y + currentBox!.height / 2) - (nextBox!.y + nextBox!.height / 2))).toBeLessThan(1);
    expect(nextBox!.x).toBeGreaterThan(currentBox!.x + currentBox!.width);
    await expect(page.getByRole('button', { name: /專案區往下捲|專案區回到頂端/ })).toHaveCount(0);
    const yours = page.getByTestId('projects-yours');
    const others = page.getByTestId('projects-others');
    await expect(yours).toBeVisible();
    await expect(others).toBeVisible();
    const yoursBox = (await yours.boundingBox())!;
    const othersBox = (await others.boundingBox())!;
    expect(othersBox.y).toBeGreaterThanOrEqual(yoursBox.y + yoursBox.height);
    expect(await page.getByTestId('projects-section').evaluate((el) => getComputedStyle(el).overflowY)).toBe('visible');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });

  test('homepage stacks and keeps the Play CTA reachable', async ({ page }) => {
    await page.goto('/');
    const cta = page.getByRole('link', { name: /play online/i });
    await expect(cta).toBeVisible();
    await expect(cta).toHaveAttribute('href', '/lobby');
    // No horizontal overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test('lobby stacks create form above open lobbies', async ({ page }) => {
    await page.goto('/lobby');
    await expect(page.getByRole('heading', { name: /create room/i })).toBeVisible();
    await expect(page.getByLabel(/player name/i)).toBeVisible();
  });

  test('board uses the dock; action-first create works from the 行動 container', async ({ page }) => {
    await page.goto('/dev?user=player1&mode=offline');
    await dismissRoundStartOverlay(page);
    const dock = page.getByTestId('mobile-dock');
    await dock.waitFor({ state: 'visible', timeout: 20000 });
    const launcher = page.getByTestId('dev-tools-open');
    await expect(launcher).toBeVisible();
    await openDevTools(page);
    await expect(page.getByTestId('dev-tools-drawer')).toHaveAttribute('data-anchor', 'bottom');
    await closeDevTools(page);

    // The hand is a real section of the page now (no collapsed sheet).
    await expect(page.getByTestId('mobile-sheet')).toHaveCount(0);
    const handCards = page.locator('[data-testid="hand-panel"] [data-testid^="hand-card-"]');
    await handCards.first().scrollIntoViewIfNeeded();
    await expect(handCards.first()).toBeVisible();
    await expect(handCards.first().locator('.project-card__stars')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

    // 行動 toggles the existing ContextAction container.
    const sheet = page.getByTestId('mobile-action-sheet');
    await expect(sheet).toBeHidden();
    await openActionPanel(page);
    await expect(sheet).toBeVisible();
    const panel = sheet.getByTestId('context-action');
    await expect(panel).toHaveAttribute('data-mode', 'idle');
    await panel.getByTestId('action-createProject').click();
    await expect(panel).toHaveAttribute('data-mode', 'createProject');
    await panel.getByTestId('ca-cancel').click();
    await expect(panel).toHaveAttribute('data-mode', 'idle');
    await page.getByTestId('dock-action').click();
    await expect(sheet).toBeHidden();
  });

  test('observer sees the waiting note, no hand and a disabled dock (#478, #522)', async ({ page }) => {
    await page.goto('/dev?user=observer&mode=offline');
    await dismissRoundStartOverlay(page);
    await page.getByTestId('mobile-dock').waitFor({ state: 'visible', timeout: 20000 });
    await expect(page.getByTestId('observer-mode-banner')).toBeVisible();
    const waitingAlert = page.getByTestId('waiting-for-player-alert');
    await expect(waitingAlert).toContainText(/Waiting for Alice/i);
    await expect(waitingAlert).toHaveAttribute('data-pending-discard', 'false');
    await expect(page.getByTestId('context-action')).toHaveCount(0);
    await expect(page.getByTestId('hand-panel')).toHaveCount(0);
    await expect(page.getByTestId('dock-action')).toBeDisabled();
    await expect(page.getByTestId('dock-end-turn')).toBeDisabled();
  });

  test('default page has no ranking, history, menu or completed area', async ({ page }) => {
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
    const header = page.getByTestId('app-header');
    await expect(header).toContainText('開源星手村');
    // #547: rules and leave are the only controls in the in-game header.
    await expect(header.locator('a, button, summary')).toHaveCount(2);
    await expect(header.getByRole('button', { name: '規則 RULES' })).toBeVisible();
    await expect(header.getByRole('button', { name: '離開 LEAVE' })).toBeVisible();
    for (const id of ['influence-ranking', 'game-history', 'header-menu', 'header-round', 'completed-projects-button']) {
      await expect(page.getByTestId(id)).toHaveCount(0);
    }
    await expect(page.getByRole('link', { name: /RULES|規則/ })).toHaveCount(0);
    await expect(page.locator('.game-history')).toHaveCount(0);
    expect((await header.boundingBox())!.width).toBeLessThanOrEqual(390);
    // #553: the round lives in a compact header chip, not the old pill.
    await expect(header.getByTestId('round-progress')).toHaveText('回合 1 / 6');
  });
});

/**
 * #522: touch-enabled layout checks. Real seeded game (`/dev?seed=e2e-2`, Alice/Bob/Charlie);
 * swipes are CDP touch events so the browser's own pan-x handling runs.
 */
async function swipe(page: import('@playwright/test').Page, locator: import('@playwright/test').Locator, dx: number) {
  const box = (await locator.boundingBox())!;
  const y = box.y + box.height / 2;
  const x0 = box.x + box.width * 0.75;
  const cdp = await page.context().newCDPSession(page);
  // Real touch events through the browser's own pan-x handling, paced like a finger.
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
  for (let step = 1; step <= 12; step++) {
    await page.waitForTimeout(16);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + (dx * step) / 12, y }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
const noPageOverflow = (page: import('@playwright/test').Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const [width, height] of [[390, 844], [420, 1170]] as const) {
  test.describe(`touch layout at ${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test('sections stack in order with paper colours, a cut next card and no « » buttons (ML-A1, ML-A2)', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
      const tops = await Promise.all(['turn-strip', 'projects-yours', 'projects-others', 'job-market', 'hand-panel']
        .map(async (id) => (await page.getByTestId(id).boundingBox())!.y));
      expect([...tops].sort((a, b) => a - b)).toEqual(tops);
      const colors = await page.evaluate(() => {
        const bg = (selector: string) => getComputedStyle(document.querySelector(selector)!).backgroundColor;
        return { screen: bg('.m-board'), dock: bg('.m-dock'), market: bg('.job-market'), hand: bg('.hand-panel') };
      });
      expect(colors).toEqual({
        screen: 'rgb(255, 249, 240)', dock: 'rgb(255, 249, 240)', market: 'rgb(255, 240, 226)', hand: 'rgb(255, 240, 226)',
      });
      await expect(page.getByTestId('job-market-prev')).toHaveCount(0);
      await expect(page.getByTestId('job-market-next')).toHaveCount(0);
      await expect(page.getByRole('button', { name: /往左|往右/ })).toHaveCount(0);
      // Market and hand overflow sideways with the next card visibly cut by the viewport edge.
      for (const [row, item] of [['job-market-row', '.job-tile-wrap'], ['hand-panel .hand-row', '.hand-row__item']] as const) {
        const scroller = row.includes(' ') ? page.locator(`[data-testid="${row.split(' ')[0]}"] ${row.split(' ')[1]}`) : page.getByTestId(row);
        expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
        const cut = await scroller.evaluate((el, sel) => {
          const edge = el.getBoundingClientRect().right;
          return Array.from(el.querySelectorAll(sel)).some((c) => { const r = c.getBoundingClientRect(); return r.left < edge - 8 && r.right > edge + 4; });
        }, item);
        expect(cut).toBe(true);
      }
      const tile = (await page.locator('.market-carousel__row > .job-tile-wrap').first().boundingBox())!;
      expect(Math.round(tile.width)).toBe(width === 420 ? 97 : 88);
      expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
    });

    test('market and hand rows pan by touch swipe without selecting a card (ML-A2)', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
      for (const locator of [page.getByTestId('job-market-row'), page.locator('[data-testid="hand-panel"] .hand-row')]) {
        await locator.scrollIntoViewIfNeeded();
        const before = await locator.evaluate((el) => el.scrollLeft);
        await swipe(page, locator, -140);
        await expect.poll(() => locator.evaluate((el) => el.scrollLeft)).toBeGreaterThan(before + 20);
      }
      await expect(page.locator('[aria-pressed="true"], .job-tile[data-selected], [data-testid^="hand-card-"][aria-pressed="true"]')).toHaveCount(0);
      await expect(page.getByTestId('context-action')).toHaveAttribute('data-mode', /idle/);
      expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
    });

    test('keyboard focus scrolls the market row sideways (ML-A2)', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      const row = page.getByTestId('job-market-row');
      await row.scrollIntoViewIfNeeded();
      const before = await row.evaluate((el) => el.scrollLeft);
      await row.focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight');
      await expect.poll(() => row.evaluate((el) => el.scrollLeft)).toBeGreaterThan(before);
    });

    test('last hand card scrolls clear of the dock, which keeps safe-area padding (ML-A4)', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect.poll(() => page.evaluate(() => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1)).toBe(true);
      const hand = (await page.getByTestId('hand-panel').boundingBox())!;
      const dock = (await page.getByTestId('mobile-dock').boundingBox())!;
      expect(hand.y + hand.height).toBeLessThanOrEqual(dock.y);
      expect(dock.y + dock.height).toBeCloseTo(height, 0);
      const pad = await page.locator('.m-scroll').evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
      expect(pad).toBeGreaterThanOrEqual(90);
      expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
    });

    test('EVENT opens above the dock and stays operable (ML-A3)', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      const button = page.getByTestId('event-button');
      await button.tap();
      const card = page.getByTestId('event-card-banner');
      await expect(card).toBeVisible();
      const box = (await card.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await page.getByRole('button', { name: '知道了' }).tap();
      await expect(card).toHaveCount(0);
      await expect(button).toBeFocused();
    });

    test('AP label, dots and EVENT sit in one row without overlap (ML-A1, ML-A3)', async ({ page }) => {
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      const meter = page.getByTestId('turn-ap');
      await expect(meter.getByRole('img')).toHaveAttribute('aria-label', 'Alice 剩餘 4 AP');
      const boxes = {
        queue: (await page.getByTestId('turn-queue').boundingBox())!,
        ap: (await meter.boundingBox())!,
        event: (await page.getByTestId('event-button').boundingBox())!,
      };
      expect(boxes.queue.x + boxes.queue.width).toBeLessThanOrEqual(boxes.ap.x);
      expect(boxes.ap.x + boxes.ap.width).toBeLessThanOrEqual(boxes.event.x);
      expect(boxes.event.x + boxes.event.width).toBeLessThanOrEqual(width);
      const dot = (await page.locator('.turn-ap__dot').first().boundingBox())!;
      expect(Math.round(dot.width)).toBe(width === 420 ? 25 : 23);
      await expect(page.locator('.turn-ap__dot[data-remaining="true"]')).toHaveCount(4);
    });
  });
}

test.describe('short and landscape viewports', () => {
  for (const [name, size] of [['390x560', { width: 390, height: 560 }], ['landscape 844x390', { width: 844, height: 390 }]] as const) {
    test(`hand stays reachable above the dock at ${name} (ML-A4)`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto('/dev?seed=e2e-2');
      await dismissRoundStartOverlay(page);
      await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect.poll(() => page.evaluate(() => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1)).toBe(true);
      const hand = (await page.getByTestId('hand-panel').boundingBox())!;
      const dock = (await page.getByTestId('mobile-dock').boundingBox())!;
      expect(hand.y + hand.height).toBeLessThanOrEqual(dock.y);
      const pad = await page.locator('.m-scroll').evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
      expect(pad).toBeGreaterThanOrEqual(90);
      const strip = (await page.getByTestId('turn-strip').boundingBox())!;
      expect(strip.y).toBeGreaterThanOrEqual(0);
      expect(await noPageOverflow(page)).toBeLessThanOrEqual(0);
    });
  }
});

test('899 → 900 resize swaps layouts without duplicating stateful controls (ML-A5)', async ({ page }) => {
  await page.setViewportSize({ width: 899, height: 844 });
  await page.goto('/dev?seed=e2e-2');
  await dismissRoundStartOverlay(page);
  await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('context-action')).toHaveCount(1);
  await expect(page.getByTestId('job-market')).toHaveCount(1);
  await expect(page.getByTestId('hand-panel')).toHaveCount(1);
  await expect(page.getByTestId('completed-projects-button')).toHaveCount(0);
  await page.setViewportSize({ width: 900, height: 844 });
  await expect(page.getByTestId('mobile-dock')).toHaveCount(0);
  await expect(page.getByTestId('context-action')).toHaveCount(1);
  await expect(page.getByTestId('job-market')).toHaveCount(1);
  await expect(page.getByTestId('hand-panel')).toHaveCount(1);
  await expect(page.getByTestId('turn-ap')).toHaveCount(0);
  await page.setViewportSize({ width: 899, height: 844 });
  await expect(page.getByTestId('mobile-dock')).toBeVisible();
  await expect(page.getByTestId('context-action')).toHaveCount(1);
});
