import { expect, test } from '@playwright/test';
import { dismissRoundStartOverlay } from './devTools';

const TAIL = '玩家頭像是出手順序。';

test('desktop 規則 opens the read-only rules dialog, shows the exact tail, and restores focus', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/dev?user=player1&mode=offline&seed=e2e-2');
  await dismissRoundStartOverlay(page);

  const trigger = page.getByTestId('header-rules');
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '新手教學' });
  await expect(dialog).toBeVisible();
  const body = page.getByTestId('tutorial-body');
  await expect(body).toContainText('遊戲目標');
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(body).toContainText(TAIL);
  expect((await body.textContent())?.trimEnd().endsWith(TAIL)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.getByTestId('tutorial-close').click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page).toHaveURL(/\/dev/);
});

test('observer can read the rules', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/dev?user=observer&mode=offline&seed=e2e-2');
  await dismissRoundStartOverlay(page);
  await page.getByTestId('header-rules').click();
  await expect(page.getByTestId('tutorial-body')).toContainText('遊戲目標');
});

for (const width of [390, 420]) {
  test(`mobile dev-only test entry reads full rules at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/dev?user=player1&mode=offline&seed=e2e-2');
    await dismissRoundStartOverlay(page);
    await expect(page.getByRole('link', { name: /規則|RULES/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /規則|RULES/ })).toHaveCount(0);
    await expect(page.getByTestId('header-rules')).toHaveCount(0);

    await page.getByTestId('dev-tools-open').click();
    await page.getByTestId('dev-open-tutorial').click();
    const body = page.getByTestId('tutorial-body');
    await expect(body).toContainText('以橫向滑動查看');
    await expect(body).not.toContainText('‹');

    const cost = body.locator('.tutorial-cost');
    const box = await cost.boundingBox();
    const lineHeight = await cost.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
    expect(box!.height).toBeLessThanOrEqual(lineHeight * 1.5);

    await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(body).toContainText(TAIL);
    const lastParagraph = body.locator('p').last();
    await expect(lastParagraph).toContainText(TAIL);
    const bodyBox = (await body.boundingBox())!;
    const tailBox = (await lastParagraph.boundingBox())!;
    expect(tailBox.y).toBeGreaterThanOrEqual(bodyBox.y - 1);
    expect(tailBox.y + tailBox.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height + 1);
    const close = page.getByTestId('tutorial-close');
    await expect(close).toBeInViewport();
    await close.click();
    await expect(page.getByTestId('tutorial-dialog')).toHaveCount(0);
  });
}
