/**
 * The page header and the turn strip are `position: sticky`. A scroll
 * container on html/body (e.g. `overflow-x: hidden` on both) silently disables
 * that, so this test really scrolls the page and measures.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissRoundStartOverlay } from './devTools';

async function settle(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    let previous = window.scrollY;
    let stableSince = performance.now();
    const sample = (now: number) => {
      if (window.scrollY !== previous) {
        previous = window.scrollY;
        stableSince = now;
      }
      if (now - stableSince >= 150) resolve();
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }));
}

for (const width of [1024, 1280, 1440]) {
  test(`header and turn strip stay stuck after scrolling at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    const header = page.getByTestId('app-header');
    const strip = page.getByTestId('turn-strip');
    await expect(page.getByTestId('turn-queue-current')).toBeVisible({ timeout: 20000 });

    // Guarantee the page is scrollable regardless of how short the board is.
    await page.evaluate(() => {
      const filler = document.createElement('div');
      filler.setAttribute('data-testid', 'scroll-filler');
      filler.style.height = '2000px';
      // The upper track is viewport-bound and its columns scroll locally, so grow the
      // grid's single row directly (placed in the first cell) to make the page scroll.
      filler.style.gridArea = '1 / 1';
      document.querySelector('[data-game-board]')?.children[1]?.appendChild(filler);
    });

    await page.mouse.move(width / 2, 400);
    await page.mouse.wheel(0, 600);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
    await settle(page);

    const headerBox = (await header.boundingBox())!;
    const stripBox = (await strip.boundingBox())!;
    expect(Math.abs(headerBox.y)).toBeLessThanOrEqual(1);
    // TurnStrip's sticky offset is the header height plus a 16px gap.
    expect(Math.abs(stripBox.y - (headerBox.height + 16))).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('turn-queue')).toBeInViewport();
    await expect(page.getByTestId('turn-queue-current')).toBeInViewport();
    await expect(page.getByTestId('context-action')).toBeInViewport();
  });
}

for (const width of [320, 390]) {
  test(`board has no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('turn-queue-current')).toBeVisible({ timeout: 20000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}

// `overflow-x: clip` replaced `hidden` on html/body, so confirm nothing leaks sideways.
for (const width of [320, 390]) {
  for (const path of ['/', '/lobby', '/rules']) {
    test(`${path} has no horizontal overflow at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(path);
      await page.waitForLoadState('load');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    });
  }
}

// #522: on mobile the brand header and the chips/AP/EVENT strip stick together and the dock stays fixed.
for (const [width, height] of [[390, 844], [420, 1170]] as const) {
  test(`mobile header, strip and dock stay put while the page scrolls at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 480 }); // short enough that the page scrolls
    await page.goto('/dev?seed=e2e-2');
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('mobile-dock')).toBeVisible({ timeout: 20000 });
    await page.mouse.move(width / 2, 300);
    await page.mouse.wheel(0, 700);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(30);
    await settle(page);
    const header = (await page.getByTestId('app-header').boundingBox())!;
    const strip = (await page.getByTestId('turn-strip').boundingBox())!;
    const dock = (await page.getByTestId('mobile-dock').boundingBox())!;
    expect(Math.abs(header.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(strip.y - (header.y + header.height))).toBeLessThanOrEqual(1.5);
    expect(Math.abs(dock.y + dock.height - 480)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('turn-ap')).toBeInViewport();
    await expect(page.getByTestId('event-button')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}
