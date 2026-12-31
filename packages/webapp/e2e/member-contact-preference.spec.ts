import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { Pool } from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function evidence(page: Page, name: string) {
  const directory = process.env.MEMBER_EVIDENCE_DIR;
  for (const [label, viewport] of [
    ['desktop-1280', { width: 1280, height: 900 }], ['mobile-390', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    if (directory) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(directory, `${name}-${label}.png`), animations: 'disabled' });
    }
  }
}

async function exportedContacts() {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/export-contacts.mjs'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
  return stdout;
}

test('a member changes the newsletter choice on /account', async ({ page }) => {
  if (!databaseUrl) {
    expect(process.env.E2E_REQUIRE_DB, 'TEST_DATABASE_URL is required when E2E_REQUIRE_DB=1').not.toBe('1');
    test.skip(true, 'Set TEST_DATABASE_URL to run the newsletter choice flow');
    return;
  }
  const db = new Pool({ connectionString: databaseUrl });
  const status = page.getByRole('status').filter({ hasText: 'Preference saved' });
  const alert = page.getByRole('alert').filter({ hasText: 'Could not save your preference' });
  const optIn = page.getByRole('button', { name: /opt in/i });
  const optOut = page.getByRole('button', { name: /opt out/i });
  let memberId: string | undefined;
  const stored = async () => (await db.query(
    'select marketing_opt_in, consent_version, opt_in_at from users where id = $1', [memberId],
  )).rows[0];
  let session: { sessionToken: string; expires: Date };
  const endSession = async () => {
    [session] = (await db.query(
      'delete from sessions where "userId" = $1 returning "sessionToken", expires', [memberId],
    )).rows;
  };
  const restoreSession = () => db.query(
    'insert into sessions ("userId", "sessionToken", expires) values ($1, $2, $3)',
    [memberId, session.sessionToken, session.expires],
  );
  try {
    await page.goto('/sign-in');
    await page.getByRole('button', { name: /test sign in/i }).click();
    await expect(page).toHaveURL(/\/onboarding$/);
    memberId = (await (await page.request.get('/api/auth/session')).json()).user.id;
    const email = `newsletter-${memberId}@example.test`;
    await db.query('update users set contact_email = $1 where id = $2', [email, memberId]);
    await page.getByRole('textbox', { name: /nickname/i }).fill('訂閱旅人');
    await page.getByRole('button', { name: /save and continue/i }).click();
    await expect(page).toHaveURL(/\/lobby/);

    await page.goto('/account');
    await expect(page.getByText('未訂閱 · Opted out', { exact: true })).toBeVisible();
    await expect(optOut).toHaveCount(0);
    expect(await exportedContacts()).not.toContain(email);
    await evidence(page, 'opted-out');

    await optIn.click();
    await expect(status).toContainText('Preference saved: opted in');
    await expect(page.getByText('已訂閱 · Opted in', { exact: true })).toBeVisible();
    const afterOptIn = await stored();
    expect(afterOptIn).toEqual({
      marketing_opt_in: true, consent_version: '2026-11-ocf-contact-v1', opt_in_at: expect.any(Date),
    });
    expect(await exportedContacts()).toContain(email);
    await evidence(page, 'saved-opted-in');
    await page.goto('/account');
    await expect(optOut).toBeVisible();
    await expect(status).toHaveCount(0);

    await optOut.click();
    await expect(status).toContainText('Preference saved: opted out');
    // The last opt-in stays on record; only the switch changes.
    expect(await stored()).toEqual({ ...afterOptIn, marketing_opt_in: false });
    expect(await exportedContacts()).not.toContain(email);
    await evidence(page, 'saved-opted-out');
    await page.reload();
    await expect(optIn).toBeVisible();

    // An old link names the other choice: it must not claim the member is opted in.
    await page.goto('/account?saved=contact-in');
    await expect(page.getByText('未訂閱 · Opted out', { exact: true })).toBeVisible();
    await expect(status).toHaveCount(0);

    // The session ends while the last save's status is on screen: only the error may remain.
    await page.goto('/account?saved=contact-out');
    await expect(status).toBeVisible();
    await endSession();
    await optIn.click();
    await expect(alert).toBeVisible();
    await expect(status).toHaveCount(0);
    expect((await stored()).marketing_opt_in).toBe(false);
    await evidence(page, 'save-failed');

    // Retry on the same page: the success replaces the error, and a second failure replaces the success.
    await restoreSession();
    await optIn.click();
    await expect(status).toContainText('Preference saved: opted in');
    await expect(alert).toHaveCount(0);
    await endSession();
    await optOut.click();
    await expect(alert).toBeVisible();
    await expect(status).toHaveCount(0);
    expect((await stored()).marketing_opt_in).toBe(true);
  } finally {
    try {
      if (memberId) await db.query('delete from users where id = $1', [memberId]);
    } finally {
      await db.end();
    }
  }
});
