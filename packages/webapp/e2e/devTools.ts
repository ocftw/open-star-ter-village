import { expect, type Page } from '@playwright/test';

const PERSPECTIVE_LABELS = {
  player1: /Alice · Player 1/i,
  player2: /Bob · Player 2/i,
  player3: /Charlie · Player 3/i,
  observer: /^Observer$/i,
} as const;

export type DevPerspective = keyof typeof PERSPECTIVE_LABELS;

/** START, refill, and contribution can mount confirmation outside the action panel. */
export const confirmButton = (page: Page) => page.getByTestId('ca-confirm');

/** Wait for the show-once decision, including seen rounds and finished games. */
export async function dismissRoundStartOverlay(page: Page): Promise<void> {
  await expect(page.locator('[data-game-board]')).toHaveAttribute('data-round-start-ready', 'true', { timeout: 20_000 });
  const overlay = page.getByTestId('round-start-overlay');
  if (await overlay.isVisible()) {
    await overlay.getByRole('button', { name: '知道了', exact: true }).click();
    await expect(overlay).toHaveCount(0);
  }
}

/** Choose the lobby's player count. A click before hydration is dropped, so click until it is chosen. */
export async function choosePlayerCount(page: Page, count: string): Promise<void> {
  const button = page.getByRole('group', { name: /players/i }).getByRole('button', { name: count, exact: true });
  await expect(async () => {
    await button.click({ timeout: 1000 });
    await expect(button).toHaveAttribute('aria-pressed', 'true', { timeout: 500 });
  }).toPass({ timeout: 20_000 });
}

export async function openDevTools(page: Page): Promise<void> {
  const drawer = page.getByTestId('dev-tools-drawer');
  await page.getByTestId('dev-tools-open').click();
  await expect(drawer).toBeVisible();
}

export async function closeDevTools(page: Page): Promise<void> {
  const drawer = page.getByTestId('dev-tools-drawer');
  await page.getByTestId('dev-tools-close').click();
  await expect(drawer).not.toBeVisible();
}

export async function selectDevPerspective(
  page: Page,
  perspective: DevPerspective,
): Promise<void> {
  await openDevTools(page);
  await page.getByRole('radio', { name: PERSPECTIVE_LABELS[perspective] }).check();
  await expect(page.getByRole('radio', { name: PERSPECTIVE_LABELS[perspective] })).toBeChecked();
  await closeDevTools(page);
}

export async function selectDevTransport(
  page: Page,
  transport: 'offline' | 'online',
): Promise<void> {
  await openDevTools(page);
  const label = transport === 'offline' ? /Offline · Local/i : /Online · SocketIO/i;
  await page.getByRole('radio', { name: label }).check();
  await expect(page.getByRole('radio', { name: label })).toBeChecked();
  // A transport change mounts a new match while the drawer is still open.
  await dismissRoundStartOverlay(page);
  await closeDevTools(page);
}

/**
 * Mobile (#522): the action panel lives in the dock's 行動 container, which starts
 * closed. Opens it when the dock is present; a no-op on desktop.
 */
export async function openActionPanel(page: Page): Promise<void> {
  const dock = page.getByTestId('dock-action');
  if (!(await dock.count()) || !(await dock.isVisible())) return;
  if ((await dock.getAttribute('aria-expanded')) !== 'true') await dock.click();
  await expect(dock).toHaveAttribute('aria-expanded', 'true');
}

/** 結束我的回合: the dock button on mobile (#521, exactly one), the panel footer button on desktop. */
export const endTurnButton = (page: Page) => page.locator('[data-testid="dock-end-turn"], [data-testid="end-turn"]');

// Round 1 of /dev?seed=e2e-2: three players start a project each (as contribute-flow.spec.ts does),
// which rolls the table into round 2 of 6 (three players → 5 events + the end-game round).
const setups = [
  ['player1', '37hg6q', '6tgd3p'],
  ['player2', 'edfu208', 'qm86c4o'],
  ['player3', 'i2n71f', '1ts8gf8'],
] as const satisfies readonly (readonly [DevPerspective, string, string])[];

export async function startThreeProjects(page: Page) {
  await page.goto('/dev?seed=e2e-2');
  await dismissRoundStartOverlay(page);
  await expect(page.getByTestId('round-progress')).toHaveAccessibleName('第 1 輪，共 6 輪 · Round 1 of 6');
  for (let index = 0; index < setups.length; index++) {
    const [perspective, handId, jobId] = setups[index];
    await dismissRoundStartOverlay(page);
    await selectDevPerspective(page, perspective);
    await dismissRoundStartOverlay(page);
    await expect(page.getByTestId('context-action')).toHaveAttribute('data-mode', 'idle');
    await openActionPanel(page);
    await page.getByTestId('action-createProject').click();
    await page.getByTestId(`hand-card-${handId}`).click();
    await page.getByTestId(`job-card-${jobId}`).click();
    await confirmButton(page).click();
    await expect(page.getByTestId(`project-slot-${index}`)).toBeVisible();
    await openActionPanel(page);
    await endTurnButton(page).click();
    await confirmButton(page).click();
    await expect(page.getByTestId('context-action')).toHaveCount(0);
  }
  await dismissRoundStartOverlay(page);
  await selectDevPerspective(page, 'player1');
  await dismissRoundStartOverlay(page);
  await expect(page.getByTestId('context-action')).toHaveAttribute('data-mode', 'idle');
}
