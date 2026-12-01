import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;

// Scoped to the error element: other lobby/sign-in text has its own pre-existing contrast, out of scope here.
async function contrastViolations(page: Page, selector: string) {
  const { violations } = await new AxeBuilder({ page }).include(selector).withRules(['color-contrast']).analyze();
  return violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) }));
}

test('member error text meets WCAG AA contrast', async ({ page }) => {
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run the member contrast flow');
    return;
  }
  const db = new Pool({ connectionString: databaseUrl });
  let memberId: string | undefined;
  const counts: Record<string, number> = {};
  const check = async (name: string, selector: string) => {
    const violations = await contrastViolations(page, selector);
    counts[name] = violations.length;
    expect(violations, name).toEqual([]);
  };
  try {
    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto('/lobby');
    await page.getByRole('button', { name: /建立房間/ }).click();
    await expect(page.getByText(/enter a player name/i)).toBeVisible();
    await check('lobby_name_error', '#lobby-player-name-help');

    await page.goto('/sign-in?error=AccessDenied');
    await expect(page.getByRole('alert').filter({ hasText: /did not complete/i })).toBeVisible();
    await check('sign_in_error', '.member-error');

    await page.goto('/sign-in');
    await page.getByRole('button', { name: /test sign in/i }).click();
    await expect(page).toHaveURL(/\/onboarding$/);
    memberId = (await (await page.request.get('/api/auth/session')).json()).user.id;
    await page.getByRole('textbox', { name: /nickname/i }).fill('   ');
    await page.getByRole('button', { name: /save and continue/i }).click();
    await expect(page.locator('#nickname-error')).toBeVisible();
    await check('onboarding_blank', '#nickname-error');

    await page.getByRole('textbox', { name: /nickname/i }).fill('對比旅人');
    await page.getByRole('button', { name: /save and continue/i }).click();
    await expect(page).toHaveURL(/\/lobby/);
    await page.goto('/account');
    const edit = page.getByRole('textbox', { name: /nickname/i });
    await edit.fill('x'.repeat(21));
    await expect(edit).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#nickname-error')).toBeVisible();
    await check('account_error', '#nickname-error');
  } finally {
    console.log('AXE_COUNTS ' + JSON.stringify(counts));
    try {
      if (memberId) await db.query('delete from users where id = $1', [memberId]);
    } finally {
      await db.end();
    }
  }
});
